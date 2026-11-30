---
tags: [component, backend]
---
# Code-Act Widgets

On command only ("show CPU usage"). The agent calls `code_act {query}` →
`POST /host/code_act` → `host-metrics.js` measures the machine (allowlisted collectors, no arbitrary shell) → writes HTML → `agent-widgets.js` saves it under `data/widgets/` → mounted top-left as the **Code · Act** widget.

The widget's visibility and HTML live in `ui.widget` ([[Site State Model]]); closing it sends `widget: {visible:false}` and `DELETE /host/widgets/active`.

Rule: the agent speaks the returned summary — never invents numbers.
