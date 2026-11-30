---
tags: [component, frontend, 3d]
---
# AR Scene

`app/frontend/src/components/ar-scene/ARScene.tsx` — Three.js + CSS3DRenderer over the camera feed. Exposed as `window.jarvisScene`.

- **ARWindow**: a floating HTML panel (`render_html_file`), raycast drag on a camera-facing plane recomputed at each drag start.
- Layouts: `free | arc | ring` (`ui.settings.layout_mode`).
- Reports `window_moved`, `window_anchored`, `surface_scan`, `scene_state` to the [[World Backend]].
- Spatial panel presets (weather, news, stats, help, calendar, clock, notes) come from `backend/spatial-widgets.js`; one live panel per kind.

Rendering stack: video (z0) → WebGL (z1) → CSS3D (z2) → React HUD (z20).
