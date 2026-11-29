/**
 * JARVIS backend — the world lives here.
 *
 * Users and agents are entities inside that world (not owners of it).
 *   Backend  — owns world state
 *   User     — entity (via frontend): senses / reports
 *   Agent    — entity: observes GET /world, actuates POST /tool
 *
 * Local: node server.js (AGENT_PORT / 3001)
 * Vercel: export default server
 */

const WebSocket = require("ws");
const http = require("http");
const ToolQueue = require("./queue");
const { WorldState } = require("./world-state");
const { attachOpenAIVoiceProxy } = require("./voice-openai-proxy");
const { collectMetrics, runCodeAct } = require("./host-metrics");
const {
  listWidgets,
  getWidget,
  getActiveWidget,
  clearActiveWidget,
} = require("./agent-widgets");
const { panelHtml, createSpatialWidget } = require("./spatial-widgets");

const PORT = process.env.AGENT_PORT || 3001;

const toolQueue = new ToolQueue();
const world = new WorldState();
const clients = new Set();

const availableTools = [
  {
    name: "render_html_file",
    description:
      "Render a spatial panel. Prefer panel= preset (OOP widgets: weather|news|stats|help|calendar|clock|notes). Same panel kind replaces itself — no duplicates/overlap. Default layout=arc.",
    parameters: {
      html_file: { type: "string" },
      title: { type: "string" },
      panel: {
        type: "string",
        description: "weather|news|stats|help|calendar|clock|notes",
      },
      widget_key: {
        type: "string",
        description: "Stable id for dedupe; defaults to panel kind or title",
      },
      layout: { type: "string", description: "free (default spawn)|arc|ring" },
      radius: { type: "number" },
      yaw: { type: "number" },
      arc_degrees: { type: "number" },
      x: { type: "number" },
      y: { type: "number" },
      z: { type: "number" },
      nx: { type: "number" },
      ny: { type: "number" },
      nz: { type: "number" },
    },
  },
  {
    name: "layout_windows",
    description: "Arrange panels: ring (full circle) or arc (frontal). Planes face the user.",
    parameters: {
      mode: { type: "string", description: "arc|ring|free" },
      radius: { type: "number" },
      y: { type: "number" },
      arc_degrees: { type: "number" },
      yaw: { type: "number" },
    },
  },
  {
    name: "spin_layout",
    description: "Rotate the ring/arc carousel (TV remote equivalent of swipe).",
    parameters: { degrees: { type: "number", description: "Signed degrees; + = right" } },
  },
  {
    name: "focus_panel",
    description: "Highlight a panel by index, id, or title (large for Browser/TV).",
    parameters: {
      index: { type: "number" },
      id: { type: "string" },
      title: { type: "string" },
    },
  },
  {
    name: "next_panel",
    description: "Focus the next panel in the carousel",
    parameters: {},
  },
  {
    name: "prev_panel",
    description: "Focus the previous panel in the carousel",
    parameters: {},
  },
  {
    name: "open_url",
    description: "Open a web page in a spatial browser panel (smart TV / desktop browser mode).",
    parameters: {
      url: { type: "string" },
      title: { type: "string" },
    },
  },
  {
    name: "set_view_mode",
    description: "Accessibility preset on the same camera shell (browser = larger text). Camera always on.",
    parameters: { mode: { type: "string", description: "ar|browser" } },
  },
  {
    name: "set_text_scale",
    description: "Accessibility: enlarge panel emphasis (1 = normal, 1.5–2 for TV/seniors).",
    parameters: { scale: { type: "number" } },
  },
  {
    name: "announce",
    description: "Large on-screen announcement (good for TV / older users).",
    parameters: {
      message: { type: "string" },
      duration_ms: { type: "number" },
    },
  },
  {
    name: "show_toast",
    description: "Short status toast on the HUD",
    parameters: { message: { type: "string" }, duration_ms: { type: "number" } },
  },
  {
    name: "spawn_card",
    description: "Push a simple readable card into the scene",
    parameters: {
      title: { type: "string" },
      body: { type: "string" },
      accent: { type: "string" },
    },
  },
  {
    name: "shake_windows",
    description: "Attention FX: shake panels",
    parameters: { intensity: { type: "number" }, duration_ms: { type: "number" } },
  },
  {
    name: "pulse_windows",
    description: "Attention FX: pulse panel scale",
    parameters: { times: { type: "number" } },
  },
  {
    name: "flash_screen",
    description: "Attention FX: brief screen flash",
    parameters: { color: { type: "string" }, duration_ms: { type: "number" } },
  },
  {
    name: "glitch",
    description: "Attention FX: brief glitch",
    parameters: { duration_ms: { type: "number" } },
  },
  {
    name: "spawn_sphere",
    description: "Draw a 3D sphere in the scene",
    parameters: {
      radius: { type: "number" },
      color: { type: "string" },
      x: { type: "number" },
      y: { type: "number" },
      z: { type: "number" },
    },
  },
  {
    name: "list_windows",
    description: "List current panel ids in the scene",
    parameters: {},
  },
  {
    name: "clear_windows",
    description: "Clear all spatial panels",
    parameters: {},
  },
  {
    name: "set_hud",
    description:
      "Toggle HUD chrome visibility. The agent alone decides what the operator sees. Pass clear:true to hide chrome. Keep sparse (usually ≤2 panels).",
    parameters: {
      clear: { type: "boolean" },
      reticle: { type: "boolean", description: "Deprecated — use boxes" },
      boxes: {
        type: "boolean",
        description: "Show YOLO / face detection boxes on ego cam",
      },
      minimap: { type: "boolean", description: "Ego camera PIP" },
      perception: { type: "boolean" },
      acquisition: { type: "boolean" },
      biometrics: { type: "boolean" },
      gauges: { type: "boolean" },
      sensor: { type: "boolean" },
      agent_log: { type: "boolean", description: "System / tool evidence" },
      voice_log: { type: "boolean", description: "Voice chat transcript window" },
      emotion_log: { type: "boolean", description: "Facial / emotion log" },
      tone_log: { type: "boolean", description: "Voice tone / affect log" },
      threat: { type: "boolean", description: "Red Terminator threat wash — rare" },
    },
  },
];

function broadcast(message) {
  const raw = JSON.stringify(message);
  for (const ws of clients) {
    if (ws.readyState === WebSocket.OPEN) ws.send(raw);
  }
}

function broadcastWorldState() {
  broadcast({ type: "world_state", state: world.toJSON() });
}

function sendToolCall(toolCall, { entityId } = {}) {
  if (entityId) world.touchEntity(entityId);
  console.log("[World] Tool call from entity:", entityId || "anonymous", toolCall.name);
  toolQueue.enqueue(toolCall);
  broadcast({
    type: "tool_call",
    id: toolCall.id,
    name: toolCall.name,
    args: toolCall.args || {},
    from_entity: entityId || null,
  });
}

function sendToClient(ws, message) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

function mockParagraphHtml() {
  return panelHtml("weather");
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) req.destroy();
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
  });
}

function json(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(body));
}

function handleWorldEvent(msg) {
  const type = msg.type;
  let changed = false;

  switch (type) {
    case "session_start":
      changed = world.applySessionStart(msg);
      break;
    case "session_end":
      changed = world.applySessionEnd(msg);
      break;
    case "scene_state":
      changed = world.applySceneState(msg);
      break;
    case "surface_scan":
      changed = world.applySurfaceScan(msg);
      break;
    case "window_anchored":
      changed = world.applyWindowAnchored(msg);
      break;
    case "window_moved":
      changed = world.applyWindowMoved(msg, { persist: true });
      break;
    case "window_dragging":
      changed = world.applyWindowMoved(msg, { persist: false });
      break;
    case "window_closed":
      changed = world.applyWindowClosed(msg);
      break;
    case "get_world_state":
      return { broadcast: true, force: true };
    default:
      return { broadcast: false };
  }

  return { broadcast: changed };
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end();
    return;
  }

  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && url.pathname === "/health") {
    json(res, 200, {
      ok: true,
      clients: clients.size,
      world: world.toJSON().summary,
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/host/metrics") {
    try {
      const metrics = await collectMetrics();
      json(res, 200, { ok: true, metrics });
    } catch (err) {
      json(res, 500, { ok: false, error: err.message || "metrics failed" });
    }
    return;
  }

  // Code-act: write widget as code, save under agent data/widgets/, return html
  if (req.method === "POST" && url.pathname === "/host/code_act") {
    const body = await readJsonBody(req);
    try {
      const result = await runCodeAct(
        body.query || body.intent || body.action || "system",
        { save: body.save !== false }
      );
      // Mirror active widget into world mutation trail
      if (result.widget?.id) {
        world.touch("code_act_widget", body.by_entity || "agent");
        world.save();
      }
      json(res, 200, result);
    } catch (err) {
      json(res, 500, { ok: false, error: err.message || "code_act failed" });
    }
    return;
  }

  // Agent-saved widgets (written as code)
  if (req.method === "GET" && url.pathname === "/host/widgets") {
    json(res, 200, { ok: true, ...listWidgets() });
    return;
  }

  if (req.method === "GET" && url.pathname === "/host/widgets/active") {
    const w = getActiveWidget();
    json(res, 200, { ok: true, widget: w });
    return;
  }

  const widgetMatch = url.pathname.match(/^\/host\/widgets\/([^/]+)$/);
  if (req.method === "GET" && widgetMatch) {
    const w = getWidget(decodeURIComponent(widgetMatch[1]));
    if (!w) {
      json(res, 404, { ok: false, error: "widget not found" });
      return;
    }
    json(res, 200, { ok: true, widget: w });
    return;
  }

  if (req.method === "DELETE" && url.pathname === "/host/widgets/active") {
    clearActiveWidget();
    world.touch("code_act_widget_clear", "agent");
    world.save();
    json(res, 200, { ok: true });
    return;
  }

  if (req.method === "GET" && url.pathname === "/world") {
    json(res, 200, world.toJSON());
    return;
  }

  // ElevenLabs signed conversation URL (keeps API key off the browser WS URL)
  if (req.method === "POST" && url.pathname === "/voice/elevenlabs/signed-url") {
    const body = await readJsonBody(req);
    const apiKey = (body.apiKey || "").trim();
    const agentId = (body.agentId || "").trim();
    if (!apiKey || !agentId) {
      json(res, 400, { error: "apiKey and agentId required" });
      return;
    }
    try {
      const elRes = await fetch(
        `https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id=${encodeURIComponent(agentId)}`,
        { headers: { "xi-api-key": apiKey } }
      );
      const data = await elRes.json().catch(() => ({}));
      if (!elRes.ok) {
        json(res, elRes.status, {
          error: data.detail?.message || data.detail || data.error || "ElevenLabs signed-url failed",
        });
        return;
      }
      json(res, 200, { signed_url: data.signed_url });
    } catch (err) {
      json(res, 502, { error: err.message || "ElevenLabs unreachable" });
    }
    return;
  }

  // Entity (agent) actuation — agent is a participant, not the state owner
  if (req.method === "POST" && url.pathname === "/tool") {
    const body = await readJsonBody(req);
    if (!body.name) {
      json(res, 400, {
        error: "name required",
        tools: availableTools.map((t) => t.name),
        example: {
          entity_id: "agent-1",
          name: "render_html_file",
          args: { html_file: "<h1>Hello</h1>", title: "Hello" },
        },
      });
      return;
    }
    const entityId = body.entity_id || body.agent_id || "agent-default";
    world.upsertEntity({
      id: entityId,
      kind: "agent",
      meta: { via: "http" },
    });
    const args = { ...(body.args || {}) };
    if (body.name === "render_html_file") {
      if (args.panel) {
        const html = panelHtml(String(args.panel));
        if (html) {
          const w = createSpatialWidget(String(args.panel));
          args.html_file = html;
          args.title = args.title || w?.title || String(args.panel).toUpperCase();
          args.widget_key = args.widget_key || w?.kind || String(args.panel);
        }
      } else if (!args.html_file) {
        args.html_file = mockParagraphHtml();
        args.title = args.title || "Weather";
      }
    }
    // Backend owns HUD chrome — persist before fan-out to the user entity
    if (body.name === "set_hud") {
      world.setHud(args, entityId);
    }
    sendToolCall(
      {
        id: body.id || `tool-${Date.now()}`,
        name: body.name,
        args,
      },
      { entityId }
    );
    broadcastWorldState();
    json(res, 200, {
      ok: true,
      entity_id: entityId,
      tool: body.name,
      hud: body.name === "set_hud" ? world.getHud() : undefined,
      world: world.toJSON().summary,
    });
    return;
  }

  json(res, 404, { error: "not found" });
});

const wss = new WebSocket.Server({ noServer: true });
const wssOpenAI = new WebSocket.Server({ noServer: true });
attachOpenAIVoiceProxy(wssOpenAI);

server.on("upgrade", (req, socket, head) => {
  const { pathname } = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  if (pathname === "/voice/openai") {
    wssOpenAI.handleUpgrade(req, socket, head, (ws) => {
      wssOpenAI.emit("connection", ws, req);
    });
    return;
  }
  // World socket: /ws or bare upgrade
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req);
  });
});

wss.on("connection", (ws) => {
  // Default: treat socket as a user entity until/unless they identify otherwise
  const defaultId = `user-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  ws.entityId = defaultId;
  ws.entityKind = "user";
  world.upsertEntity({ id: defaultId, kind: "user", meta: { via: "ws" } });
  clients.add(ws);
  console.log(`[World] Entity joined: ${defaultId} (user)`);

  sendToClient(ws, { type: "tools", tools: availableTools });
  sendToClient(ws, {
    type: "hello",
    entity_id: defaultId,
    kind: "user",
  });
  sendToClient(ws, { type: "world_state", state: world.toJSON() });
  broadcastWorldState();

  ws.on("message", (data) => {
    try {
      const message = JSON.parse(data.toString());

      // Entity announces itself: { type: "identify", kind: "user"|"agent", id?: string, meta?: {} }
      if (message.type === "identify") {
        const kind = message.kind === "agent" ? "agent" : "user";
        const id = message.id || ws.entityId;
        if (ws.entityId && ws.entityId !== id) {
          world.setEntityOffline(ws.entityId);
        }
        ws.entityId = id;
        ws.entityKind = kind;
        world.upsertEntity({ id, kind, meta: message.meta || { via: "ws" } });
        sendToClient(ws, { type: "hello", entity_id: id, kind });
        broadcastWorldState();
        return;
      }

      if (message.type === "tool_response") {
        if (ws.entityId) world.touchEntity(ws.entityId);
        toolQueue.completeToolCall(message.toolCallId, {
          success: message.success,
          result: message.result,
          error: message.error,
        });
        return;
      }

      if (message.type === "get_world_state") {
        sendToClient(ws, { type: "world_state", state: world.toJSON() });
        return;
      }

      if (ws.entityId) world.touchEntity(ws.entityId);
      // User/agent entity mutations are attributed on the world record
      const attributed = { ...message, by_entity: ws.entityId || null };
      const result = handleWorldEvent(attributed);
      if (result.broadcast || result.force) {
        broadcastWorldState();
      }
    } catch (error) {
      console.error("[World] Failed to parse message:", error);
    }
  });

  ws.on("close", () => {
    if (ws.entityId) {
      world.setEntityOffline(ws.entityId);
      console.log(`[World] Entity left: ${ws.entityId}`);
      broadcastWorldState();
    }
    clients.delete(ws);
  });

  ws.on("error", (error) => {
    console.error("[World] WebSocket error:", error);
  });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`[World] HTTP + WebSocket on http://localhost:${PORT}`);
    console.log(`[World] Agent API: GET /world  POST /tool  WS /ws`);
    console.log(`[World] Voice: POST /voice/elevenlabs/signed-url  WS /voice/openai`);
  });
}

module.exports = server;
