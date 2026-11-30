# @u/telemetry

Self-contained, pluggable visitor telemetry package extracted from `u`:

- **`src/probe.mjs`**: Browser SDK (`createProbe`, `attachEventBridge`, `collectVisitorProfile`). Communicates via a `CustomEvent` bridge (`telemetry:track`) so removing it causes zero coupling breakage in host apps.
- **`nginx/`**: Reference Nginx `log_format` (`telemetry.http.conf`) and sink `location` (`telemetry.location.conf`) writing structured JSON lines to `visitors.jsonl` without requiring an app database.
- **`cli/timeline.py`**: Standalone CLI analyzer reading rotated `.jsonl` / `.jsonl.gz` / `.jsonl.bz2` logs (`--timeline`, `--report`) with zero external dependencies.

## Host Integration

```js
import { createProbe, attachEventBridge } from "@u/telemetry";

const probe = createProbe({ endpoint: "/u/track" });
probe.startPageLifecycle();
attachEventBridge(probe);
```

Host modules only emit standard events:

```js
window.dispatchEvent(new CustomEvent("telemetry:track", {
  detail: { event: "tab_switch", detail: { tab: "recent" } },
}));
```
