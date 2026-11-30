---
tags: [overview, ops]
---
# Running Locally

```bash
# once
cd app/frontend && npm install
cd ../backend && npm install
cd ../vision-yolo && npm run setup          # python venv + requirements
cp app/agents/credentials.example.json app/agents/credentials.json   # add keys
cp app/agents/credentials.json app/frontend/public/agents/

# every time
cd app/frontend && npm run dev               # web :5173 + backend :3001 + vision :8010
```

Open `http://localhost:5173`, press **START** (needed once so the browser allows the mic), then say **"Hey Jarvis"** or tap the orb. See [[Flow - Wake to Conversation]].

## Model files (vision)
- `face_detection_yunet_2023mar.onnx` — committed
- `face_recognition_sface_2021dec.onnx` — 38 MB, from opencv_zoo; **must be present** or the vision service fails at start. See [[Face Identity]].
- `yolov8n.pt` — committed

## ElevenLabs agent changes
```bash
cd app/elevenlabs-agent
elevenlabs tools push
elevenlabs agents push --agent <agent_id>
```
See [[ElevenLabs Agent]].
