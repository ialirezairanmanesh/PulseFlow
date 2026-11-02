# pulseflow_bridge

Host-side tooling for Flutter performance work on Android. Nothing in this
package instruments your app: the watchdog and the CI checks read the process
over **ADB**, so they work on release builds and cannot change what they
measure.

[![GitHub stars](https://img.shields.io/github/stars/ialirezairanmanesh/PulseFlow?style=social)](https://github.com/ialirezairanmanesh/PulseFlow)

> ⭐ **If this saves you time, please [star the repository](https://github.com/ialirezairanmanesh/PulseFlow) — stars are what keep the project going.** Issues and PRs are welcome too.

## Watchdog — “the app slowly gets heavier and then crashes”

```bash
dart pub global activate pulseflow_bridge
pulseflow_watch --package com.example.app --launch
```

- **Every 2s:** RSS, peak RSS, threads (`/proc/<pid>/statm` + `status`)
- **Every 30s:** Java / Native / Graphics / Code / System buckets via `dumpsys meminfo`
- **Continuously:** crashes, ANRs, LMK kills and OOMs from `logcat`
- **Cold start** is excluded from the trend (warm-up), so app launch is not
  reported as a leak
- **Output:** live lines plus a JSONL report; on exit it prints the verdict
  (`growing` / `flat` / `crash` / `process-died` / `inconclusive`), the
  MB/min trend, which memory bucket grew, and the recorded events.

Useful flags:

| Flag | Default | Meaning |
| --- | --- | --- |
| `-p, --package` | foreground app | Android package to watch |
| `--launch` | off | Launch the app first (watch from cold start) |
| `--interval-ms` | `2000` | Light sample cadence |
| `--detail-every` | `15` | `dumpsys meminfo` every N samples (`0` disables) |
| `--warmup-ms` | `20000` | Window dropped from the trend |
| `-s, --serial` | only device | ADB serial |
| `--out` | `./.pulseflow-watch/…jsonl` | Report path |
| `--json` | off | Print the final summary as JSON |

Works with Android 8+ (`adb` and a device are the only requirements).

## Headless frame-budget checks (CI)

```bash
pulseflow_check --vm "$VM_SERVICE_URL" --max-p95-build 8 --max-jank-ratio 0.1
```

Connects to a running profile-mode app, runs scenarios and exits non-zero when
a budget is exceeded.

## VM Service bridge

```bash
pulseflow_bridge --port 3847
```

Proxies the PulseFlow dashboard to the Dart VM Service (WebSocket at `/bridge`).

## Support

- ⭐ Star: <https://github.com/ialirezairanmanesh/PulseFlow>
- Issues: <https://github.com/ialirezairanmanesh/PulseFlow/issues>
- Dashboard, MCP server and the Flutter app-side probes live in the same repo.

MIT licensed.
