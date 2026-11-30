# JARVIS Edge Vision Daemon

Python AI service designed for **Jetson Nano**, simulated on Mac.

```
HUD (browser)  ──WebSocket──►  vision-yolo (:8010)
   JPEG frames                   YOLOv8n person → focus
```

## Mac simulation

```bash
cd app/vision-yolo
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
# default platform = mac-sim
uvicorn main:app --host 127.0.0.1 --port 8010
```

Or via monorepo: `npm run dev` (starts web + agent + this daemon).

## Jetson Nano

```bash
export JARVIS_EDGE_PLATFORM=jetson
export JARVIS_YOLO_MODEL=yolov8n.pt   # or a TensorRT-exported engine later
uvicorn main:app --host 0.0.0.0 --port 8010
```

On the HUD machine, point at the Nano:

```bash
# app/frontend/.env.local
VITE_JETSON_VISION_WS=ws://192.168.x.x:8010/ws
```

## Protocol

| Direction | Payload |
|-----------|---------|
| C→S binary | JPEG frame |
| C→S text | `{"type":"hello"\|"ping"\|"config","conf":0.35}` |
| S→C text | `{"type":"ready","platform":"mac-sim"\|"jetson",...}` |
| S→C text | `{"type":"focus","focus":{label,score,cx,cy}, "latency_ms":n}` |

Normalized coords `cx/cy` are 0–1 in the frame. HUD maps through `object-fit: cover`.

## Endpoints

- `WS /ws` — realtime
- `GET /health` — readiness
- `POST /detect` — one-shot multipart debug
