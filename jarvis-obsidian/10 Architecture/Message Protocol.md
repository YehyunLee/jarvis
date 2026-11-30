---
tags: [architecture, reference, protocol]
---
# Message Protocol (WebSocket `/ws`)

## Backend → display
| type | payload | when |
|---|---|---|
| `hello` | `entity_id, kind` | on connect / identify |
| `tools` | tool list | on connect |
| `site_state` | `hud, ui` | on connect and **every** screen change |
| `world_state` | full world (windows, entities…) | world changes (heavy — see [[Known Issues]]) |
| `tool_call` | `id, name, args, from_entity` | tools the display must execute (render_html_file, layout_windows, announce…) |

## Display → backend
| type | payload | effect |
|---|---|---|
| `identify` | `kind, id, meta` | register as user/agent entity |
| `ui_patch` | `patch` (see [[Site State Model]]) | backend applies → broadcasts `site_state` |
| `telemetry` | `data` (slices + `logs[]`) | stored in memory, not broadcast |
| `get_site` / `get_world_state` | — | request a push |
| `tool_response` | `toolCallId, success, result, error` | completes a queued tool call |
| `scene_state`, `surface_scan`, `window_anchored`, `window_moved`, `window_dragging`, `window_closed` | AR scene data | world windows/surfaces |

## Vision WebSocket (`/vision/ws` → backend → :8010 `/ws`)
Display sends binary JPEG frames (or `{type:"frame", jpeg_b64}`) to the **backend**, which forwards them to Python. Python replies with boxes + `embedding` + `size_px`; the backend labels faces and sends `{type:"focus", focus, detections[], latency_ms, mode}` to the display. Each face carries `track_id, face_uid, identity, pending` — never embeddings. See [[Face Identity]].
