/**
 * Vision gateway — the display's camera socket ends here, in the backend.
 *
 *   display ──JPEG frames──▶ /vision/ws (Node) ──▶ Python models (private pipes)
 *   display ◀─labelled boxes── Node (face identity) ◀── detections + embeddings
 *
 * Python returns model output only. Node decides identity, saves new faces,
 * strips embeddings, and records who is in view in the world telemetry.
 */

const WebSocket = require("ws");

const { modelSocket } = require("./model-pipe");
const MAX_INFLIGHT = 8;

function attachVisionGateway({ identity, onFaces, enabled = () => true }) {
  const wss = new WebSocket.Server({ noServer: true });

  wss.on("connection", (client) => {
    const upstream = modelSocket("/ws");
    const pending = []; // client messages waiting for upstream to open
    const inflight = []; // frames sent upstream, in order — replies come back in order

    const toUpstream = (data, isBinary) => {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
      else if (pending.length < MAX_INFLIGHT) pending.push([data, isBinary]);
    };

    client.on("message", (data, isBinary) => {
      // Vision channel switched off: frames stop here — no models, no identity.
      // Answer each frame with "nothing seen" so the display keeps its rhythm.
      if (!enabled()) {
        inflight.length = 0;
        onFaces?.(identity.inView()); // tracks age out → cards and "who's here" clear
        if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: "focus", mode: "off", detections: [], focus: null, vision_off: true }));
        return;
      }
      if (isBinary) {
        inflight.push(Buffer.from(data));
      } else {
        try {
          const msg = JSON.parse(data.toString());
          if (msg.type === "frame") {
            const b64 = msg.jpeg_b64 || msg.data;
            if (b64) inflight.push(Buffer.from(b64, "base64"));
          }
        } catch {
          /* let Python report bad_json */
        }
      }
      while (inflight.length > MAX_INFLIGHT) inflight.shift();
      toUpstream(isBinary ? data : data.toString(), isBinary);
    });

    upstream.on("open", () => {
      for (const [data, isBinary] of pending.splice(0)) upstream.send(data, { binary: isBinary });
    });

    upstream.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === "focus") {
        const jpeg = inflight.shift() || null;
        const dets = Array.isArray(msg.detections) ? msg.detections : [];
        if (msg.mode === "face" && dets.length) {
          msg.detections = identity.update(dets, jpeg);
          msg.focus = msg.detections[0] || null;
          onFaces?.(identity.inView());
        } else {
          msg.detections = dets.map(({ embedding, ...d }) => d);
          if (msg.focus) {
            const { embedding, ...f } = msg.focus;
            msg.focus = f;
          }
          if (msg.mode !== "face") onFaces?.(identity.inView());
        }
      }
      if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(msg));
    });

    const closeBoth = () => {
      try {
        client.close();
      } catch {
        /* ignore */
      }
      try {
        upstream.close();
      } catch {
        /* ignore */
      }
    };
    upstream.on("close", closeBoth);
    upstream.on("error", (e) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify({ type: "error", error: `vision service unavailable: ${e.message}` }));
      }
      closeBoth();
    });
    client.on("close", closeBoth);
    client.on("error", closeBoth);
  });

  return {
    handleUpgrade(req, socket, head) {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    },
  };
}

module.exports = { attachVisionGateway };
