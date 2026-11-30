# JARVIS Agent Backend

WebSocket server that communicates with the JARVIS frontend via a **Tool Buffer**.

## Architecture

```
┌─────────────────────────────────────────────┐
│  Your Agent/LLM                             │
│  (Python, Node.js, etc.)                    │
└────────────┬────────────────────────────────┘
             │ Tool calls
             ▼
┌─────────────────────────────────────────────┐
│  Backend Agent WebSocket Server (3001)      │
│  - Listens to connections                   │
│  - Sends tool calls to frontend             │
│  - Receives tool responses                  │
└────────────┬────────────────────────────────┘
             │ WebSocket (ws://localhost:3001)
             ▼
┌─────────────────────────────────────────────┐
│  Frontend (localhost:3000)                  │
│  - Connects to agent                        │
│  - Receives tool calls                      │
│  - Executes tools (render HTML, etc)        │
│  - Sends responses back                     │
└─────────────────────────────────────────────┘
```

## Setup

### 1. Install Dependencies

```bash
cd backend
npm init -y
npm install ws
```

### 2. Run the Server

```bash
node server.js
```

The server will start on `ws://localhost:3001`

### 3. Test Connection

Open http://localhost:3000 in the browser:
- Frontend will auto-connect to the agent
- You'll see test HTML messages every 10 seconds

## How It Works

### Frontend Connects
```javascript
const agentWSClient = new AgentWSClient("ws://localhost:3001");
await agentWSClient.connect();
```

### Agent Sends Tool Call
```javascript
sendToolCall({
  id: "123",
  name: "render_html_file",
  args: { html_file: "<html>...</html>" }
});
```

### Frontend Receives & Executes
```typescript
// ToolExecutor listens for tool calls
toolBuffer.on("toolcall", (toolCall) => {
  // Execute the tool
  // Send response back
  agentWSClient.sendToolResponse({
    toolCallId: "123",
    success: true,
    result: "..."
  });
});
```

### Agent Receives Response
```javascript
// Server receives tool responses
ws.on("message", (data) => {
  const message = JSON.parse(data);
  if (message.type === "tool_response") {
    console.log("Tool executed:", message);
  }
});
```

## Available Tools

The agent can call these tools:

### 1. render_html_file
Render HTML content in AR windows

```json
{
  "id": "unique-id",
  "name": "render_html_file",
  "args": {
    "html_file": "<html><body>Content</body></html>"
  }
}
```

### 2. execute_task
Execute browser automation tasks

```json
{
  "id": "unique-id",
  "name": "execute_task",
  "args": {
    "task": "Click the button and fill the form"
  }
}
```

## Example: Custom Agent

Replace the `exampleAgentLoop()` in `server.js` with your own agent logic:

```javascript
// Your LLM agent
async function agentLoop() {
  while (true) {
    // Get user input from somewhere
    const userQuery = await getUserInput();
    
    // Call your LLM
    const decision = await yourLLM.decide(userQuery);
    
    // Send tool calls based on LLM decision
    if (decision.action === "render_html") {
      sendToolCall({
        id: Date.now().toString(),
        name: "render_html_file",
        args: { html_file: decision.html }
      });
    }
    
    // Wait for responses
    const response = await waitForToolResponse(toolCallId);
    console.log("Tool response:", response);
  }
}

agentLoop();
```

## Protocol

### Message Types

**Tool Call (Agent → Frontend)**
```json
{
  "type": "tool_call",
  "id": "unique-id",
  "name": "tool-name",
  "args": { "param": "value" }
}
```

**Tool Response (Frontend → Agent)**
```json
{
  "type": "tool_response",
  "toolCallId": "unique-id",
  "success": true,
  "result": { "data": "..." },
  "error": null
}
```

**Tools List (Agent → Frontend)**
```json
{
  "type": "tools",
  "tools": [
    {
      "name": "tool-name",
      "description": "...",
      "parameters": { ... }
    }
  ]
}
```

## Environment Variables

```bash
AGENT_PORT=3001  # Port to run the server on
```

## Debugging

Check browser console (http://localhost:3000):
```javascript
// View tool calls
console.log("[ToolExecutor] Received tool call:", toolCall);

// View responses
console.log("[Agent] Tool response:", response);
```

Check server console:
```bash
[Agent] New client connected
[Agent] Sending tool call: { id: '123', name: 'render_html_file', ... }
[Agent] Tool response: { toolCallId: '123', success: true, ... }
```

## Production Notes

- Add authentication to WebSocket
- Add error handling and timeouts
- Implement heartbeat/ping-pong
- Handle disconnections gracefully
- Rate limit tool calls
- Add logging/monitoring

## Next Steps

1. Implement your LLM agent
2. Replace `exampleAgentLoop()` with your agent logic
3. Start the backend: `node server.js`
4. Frontend will auto-connect and receive tool calls

## Screen API — the backend owns the site

The frontend is a thin display. Everything it shows (page, ribbon, HUD panels,
panel and orb positions, caption, code-act widget, layout settings) lives in the
backend (`world.hud` + `world.ui`, persisted in `data/world_state.json`) and is
pushed to every display as `site_state`. User clicks / drags / keys are sent up
as `ui_patch`; the backend decides and pushes the result back.

| Call | What it does |
|------|--------------|
| `GET /site` | Full screen picture: `hud`, `ui`, `telemetry` (faces, detections, perception, logs, viewport), floating `windows` |
| `PATCH /site` | Change the screen. Any subset of `page` (ar\|chat\|logs\|vision\|settings), `rail_open`, `hud` {flag: bool, clear}, `panels` {id: {x, y} in %}, `reset_panels`, `orb` {x, y}\|null, `caption`, `widget` {title, html, visible}, `settings` {layout_mode, text_scale} |
| `POST /tool` `name: "set_site"` | Same as PATCH /site, as a tool call |

```bash
curl localhost:3001/site
curl -X PATCH localhost:3001/site -H 'content-type: application/json' \
  -d '{"page":"vision","caption":"Have a look at this","hud":{"boxes":true}}'
```

WebSocket messages (display ↔ backend): `site_state` (down), `ui_patch` and
`telemetry` (up, telemetry is kept in memory only), `get_site` (request a push).

## Faces — identity lives here

The display's camera socket (`WS /vision/ws`) ends in this backend
(`vision-gateway.js`). Frames are forwarded to the Python model service
(`:8010/ws`, override with `JARVIS_VISION_WS` / `JARVIS_VISION_HTTP`), which
returns detections + SFace embeddings only. `face-identity.js` tracks faces,
matches them against the face DB, saves new people with a snapshot photo, and
sends labelled boxes (no embeddings) back to the display.

| Path | Content |
|------|---------|
| `data/faces.db` | SQLite (`faces`, `face_samples`) |
| `data/faces/<uid>/*.jpg` | snapshot photos |
| `data/gallery/<Name>.jpg` or `data/gallery/<Name>/*.jpg` | named reference photos (`POST /faces/reload-gallery`) |

API: `GET /faces`, `GET /faces/:uid/photo`, `PUT /faces/:uid {"name"}`,
`DELETE /faces/:uid`, tool `name_face {name, uid?}` (no uid = person in view).
