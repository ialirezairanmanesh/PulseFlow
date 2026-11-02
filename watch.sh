#!/usr/bin/env bash
#
# watch.sh — zero-overhead watchdog for an Android app (host-side, ADB only).
#
# Everything runs outside the app: no VM service, no in-app probes, no evaluate.
# Works on release builds. Samples RSS/threads every 2s and app memory buckets
# every 30s, records crashes/ANRs/LMK kills from logcat, and writes a JSONL
# timeline under .pulseflow-watch/.
#
# Usage:
#   ./watch.sh                        watch the app currently in the foreground
#   ./watch.sh <package>              attach to that package (waits if not running)
#   ./watch.sh <package> --launch     launch it first, then watch from cold start
#   ./watch.sh --list                 list installed third-party packages
#   ./watch.sh <package> --interval-ms 1000 --detail-every 5
#
# Env:
#   ADB     adb binary          (default: adb)
#   SERIAL  adb serial          (default: the only connected device)
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BRIDGE="$ROOT/pulseflow_bridge"
ADB="${ADB:-adb}"

usage() {
  sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

adb_cmd() {
  if [[ -n "${SERIAL:-}" ]]; then
    "$ADB" -s "$SERIAL" "$@"
  else
    "$ADB" "$@"
  fi
}

foreground_package() {
  adb_cmd shell dumpsys activity activities 2>/dev/null \
    | grep -m1 -E 'mResumedActivity|topResumedActivity' \
    | grep -oE '[A-Za-z0-9_]+\.[A-Za-z0-9_.]+/[A-Za-z0-9_.$]+' \
    | head -1 | cut -d/ -f1
}

list_packages() {
  echo "  foreground: $(foreground_package || true)"
  echo "  installed (third-party):"
  adb_cmd shell pm list packages -3 2>/dev/null | sed 's/^package://' | sort | sed 's/^/    /'
}

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  usage
  exit 0
fi

if [[ "${1:-}" == "--list" ]]; then
  list_packages
  exit 0
fi

if ! command -v "$ADB" >/dev/null 2>&1; then
  echo "watch.sh: '$ADB' not found. Install Android platform-tools or set ADB=/path/to/adb." >&2
  exit 69
fi

APP=""
if [[ $# -gt 0 && "${1:0:1}" != "-" ]]; then
  APP="$1"
  shift
fi

if [[ -z "$APP" ]]; then
  APP="$(foreground_package || true)"
  if [[ -z "$APP" ]]; then
    echo "watch.sh: could not detect the foreground app." >&2
    echo "Open the app on the device, or pass a package name:" >&2
    list_packages >&2
    exit 64
  fi
  echo "  watching the foreground app: $APP"
fi

STAMP="$(date +%Y%m%d-%H%M%S)"
OUT="$ROOT/.pulseflow-watch/${APP}-${STAMP}.jsonl"
mkdir -p "$(dirname "$OUT")"

echo "  report: $OUT"
echo

cd "$BRIDGE"
exec dart run bin/pulseflow_watch.dart --package "$APP" --out "$OUT" "$@"
