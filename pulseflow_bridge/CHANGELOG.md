## 0.1.0

- Initial pub.dev release.
- `pulseflow_watch`: zero-overhead host-side Android watchdog (ADB only, no VM
  Service, works on release builds). Samples RSS/threads every 2s, memory
  buckets every 30s, records crashes/ANRs/LMK kills from logcat, excludes the
  cold-start warm-up and prints a growing/flat/crash verdict plus a JSONL report.
- `pulseflow_check`: headless frame-budget checks for CI.
- `pulseflow_bridge`: Dart VM Service bridge for the PulseFlow dashboard.
