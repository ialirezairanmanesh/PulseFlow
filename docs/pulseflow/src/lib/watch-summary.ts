/**
 * Shapes for the host-side watchdog (`pulseflow_watch`) JSONL report.
 *
 * The CLI writes one JSON object per line; the last `{"type":"summary"}` line is
 * the session verdict. Parsing lives here (pure) so it can be unit-tested
 * without ADB or a running job.
 */

export type WatchEventKind =
  | "started"
  | "process-died"
  | "crash"
  | "native-crash"
  | "anr"
  | "lmk"
  | "oom"
  | "flutter-error"
  | "warning";

export interface WatchEventSummary {
  t: number;
  kind: string;
  message: string;
  context?: string[];
}

export interface WatchSummary {
  package: string;
  serial: string | null;
  pid: number | null;
  durationMs: number;
  windowMs: number;
  warmupMs: number;
  samples: number;
  startRssMb: number | null;
  endRssMb: number | null;
  peakRssMb: number | null;
  growthMbPerMin: number | null;
  bucketsDeltaMb: Record<string, number>;
  verdict: string;
  crashes: number;
  nativeCrashes: number;
  anrs: number;
  lmkKills: number;
  events: WatchEventSummary[];
  report: string;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function recordOfNumbers(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object") return {};
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === "number" && Number.isFinite(raw)) out[key] = raw;
  }
  return out;
}

function eventsOf(value: unknown): WatchEventSummary[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const event = raw as Record<string, unknown>;
    return [
      {
        t: numberOrNull(event.t) ?? 0,
        kind: typeof event.kind === "string" ? event.kind : "event",
        message: typeof event.message === "string" ? event.message : "",
        context: Array.isArray(event.context)
          ? event.context.filter((line): line is string => typeof line === "string")
          : undefined,
      },
    ];
  });
}

/** Returns the last `type: "summary"` line of a JSONL report. */
export function parseWatchSummary(jsonl: string): WatchSummary | null {
  const lines = jsonl.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.includes('"summary"')) continue;
    let raw: Record<string, unknown>;
    try {
      const decoded = JSON.parse(line) as unknown;
      if (!decoded || typeof decoded !== "object") continue;
      raw = decoded as Record<string, unknown>;
    } catch {
      continue;
    }
    if (raw.type !== "summary") continue;
    return {
      package: typeof raw.package === "string" ? raw.package : "",
      serial: typeof raw.serial === "string" ? raw.serial : null,
      pid: numberOrNull(raw.pid),
      durationMs: numberOrNull(raw.durationMs) ?? 0,
      windowMs: numberOrNull(raw.windowMs) ?? 0,
      warmupMs: numberOrNull(raw.warmupMs) ?? 0,
      samples: numberOrNull(raw.samples) ?? 0,
      startRssMb: numberOrNull(raw.startRssMb),
      endRssMb: numberOrNull(raw.endRssMb),
      peakRssMb: numberOrNull(raw.peakRssMb),
      growthMbPerMin: numberOrNull(raw.growthMbPerMin),
      bucketsDeltaMb: recordOfNumbers(raw.bucketsDeltaMb),
      verdict: typeof raw.verdict === "string" ? raw.verdict : "inconclusive",
      crashes: numberOrNull(raw.crashes) ?? 0,
      nativeCrashes: numberOrNull(raw.nativeCrashes) ?? 0,
      anrs: numberOrNull(raw.anrs) ?? 0,
      lmkKills: numberOrNull(raw.lmkKills) ?? 0,
      events: eventsOf(raw.events),
      report: typeof raw.report === "string" ? raw.report : "",
    };
  }
  return null;
}

/** Largest absolute bucket change, for the "what grew" chip. */
export function topBucketDelta(
  buckets: Record<string, number>,
): { name: string; delta: number } | null {
  let best: { name: string; delta: number } | null = null;
  for (const [name, delta] of Object.entries(buckets)) {
    if (!best || Math.abs(delta) > Math.abs(best.delta)) best = { name, delta };
  }
  return best;
}
