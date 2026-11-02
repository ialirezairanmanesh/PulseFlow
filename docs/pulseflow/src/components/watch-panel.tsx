"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  LoaderCircle,
  Play,
  RefreshCw,
  Square,
  Terminal,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { topBucketDelta, type WatchSummary } from "@/lib/watch-summary";
import { cn } from "@/lib/utils";

interface WatchState {
  running: boolean;
  package: string | null;
  cursor: number;
  lines: string[];
  summary: WatchSummary | null;
  exitCode: number | null;
  error: string | null;
  reportPath: string | null;
  startedAt: number | null;
}

const EMPTY: WatchState = {
  running: false,
  package: null,
  cursor: 0,
  lines: [],
  summary: null,
  exitCode: null,
  error: null,
  reportPath: null,
  startedAt: null,
};

type VerdictVariant = "live" | "mock" | "error" | "idle" | "default";

function verdictVariant(verdict: string): VerdictVariant {
  switch (verdict) {
    case "crash":
    case "process-died":
      return "error";
    case "growing":
      return "mock";
    case "flat":
    case "shrinking":
      return "live";
    default:
      return "idle";
  }
}

function fmtMb(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `${value.toFixed(1)} MB`
    : "—";
}

function signedMb(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : ""}${value.toFixed(1)} MB`;
}

function Stat({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone?: string;
}) {
  return (
    <div className="rounded-md border border-white/8 bg-white/5 px-3 py-2">
      <div className="text-[10px] uppercase tracking-[0.14em] text-[var(--ink-faint)]">
        {label}
      </div>
      <div
        className={cn(
          "font-[family-name:var(--font-display)] text-sm text-[var(--ink)]",
          tone,
        )}
      >
        {value}
      </div>
    </div>
  );
}

export function WatchPanel() {
  const [pkg, setPkg] = useState("");
  const [launch, setLaunch] = useState(true);
  const [apps, setApps] = useState<string[]>([]);
  const [foreground, setForeground] = useState<string | null>(null);
  const [state, setState] = useState<WatchState>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cursor = useRef(0);
  const logRef = useRef<HTMLPreElement | null>(null);

  const poll = useCallback(async () => {
    try {
      const res = await fetch(`/api/watch?cursor=${cursor.current}`, {
        cache: "no-store",
      });
      if (!res.ok) return;
      const data = (await res.json()) as WatchState;
      const restarted = data.cursor < cursor.current;
      cursor.current = data.cursor;
      setState((prev) => ({
        ...data,
        lines: restarted
          ? data.lines
          : [...prev.lines, ...data.lines].slice(-2000),
      }));
    } catch {
      /* bridge/route not ready yet */
    }
  }, []);

  const loadApps = useCallback(async () => {
    try {
      const res = await fetch("/api/watch/apps", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as {
        foreground: string | null;
        apps: string[];
      };
      setApps(data.apps);
      setForeground(data.foreground);
      if (data.foreground) setPkg((current) => current || data.foreground!);
    } catch {
      /* adb unavailable */
    }
  }, []);

  useEffect(() => {
    void poll();
    const loaded = window.setTimeout(() => void loadApps(), 0);
    const id = window.setInterval(() => void poll(), 1200);
    return () => {
      window.clearTimeout(loaded);
      window.clearInterval(id);
    };
  }, [poll, loadApps]);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.lines.length]);

  const start = useCallback(async () => {
    setError(null);
    setBusy(true);
    try {
      const res = await fetch("/api/watch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ package: pkg.trim(), launch }),
      });
      const data = (await res.json()) as WatchState & { error?: string };
      if (!res.ok) {
        setError(data.error ?? "Could not start the watchdog");
        return;
      }
      cursor.current = 0;
      setState({ ...data, lines: data.lines ?? [] });
      void poll();
    } finally {
      setBusy(false);
    }
  }, [pkg, launch, poll]);

  const stop = useCallback(async () => {
    setBusy(true);
    try {
      await fetch("/api/watch", { method: "DELETE" });
      void poll();
    } finally {
      setBusy(false);
    }
  }, [poll]);

  const summary = !state.running ? state.summary : null;
  const top = summary ? topBucketDelta(summary.bucketsDeltaMb) : null;

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="font-[family-name:var(--font-display)] text-3xl tracking-tight text-[var(--ink)]">
            Watch
          </h1>
          <p className="mt-1 max-w-2xl text-sm text-[var(--ink-muted)]">
            Zero-overhead watchdog for “the app slowly gets heavier and then
            crashes”. Everything runs on the host over ADB — no VM service, no
            in-app probes — so it also works on release builds without changing
            what it measures.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={state.running ? "live" : "idle"}>
            {state.running ? "watching" : "idle"}
          </Badge>
          {state.package && (
            <span className="font-mono text-xs text-[var(--ink-faint)]">
              {state.package}
            </span>
          )}
        </div>
      </div>

      <div className="grid gap-4 rounded-xl border border-white/10 bg-white/[0.02] p-4 lg:grid-cols-[1.2fr_0.8fr]">
        <div className="space-y-3">
          <div>
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="watch-pkg">Android package</Label>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void loadApps()}
                  title="Refresh installed apps"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Refresh
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!foreground}
                  onClick={() => foreground && setPkg(foreground)}
                  title="Use the app currently on screen"
                >
                  <Activity className="h-3.5 w-3.5" />
                  Foreground
                </Button>
              </div>
            </div>
            <Input
              id="watch-pkg"
              list="watch-apps"
              className="mt-2 font-mono text-xs"
              placeholder="com.example.myapp"
              value={pkg}
              onChange={(event) => setPkg(event.target.value)}
              disabled={state.running}
            />
            <datalist id="watch-apps">
              {apps.map((app) => (
                <option key={app} value={app} />
              ))}
            </datalist>
            <p className="mt-1.5 text-xs text-[var(--ink-faint)]">
              {apps.length
                ? `${apps.length} installed · foreground ${
                    foreground ?? "unknown"
                  }`
                : "No packages listed — is a device connected?"}
            </p>
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-sm text-[var(--ink-muted)]">
            <input
              type="checkbox"
              className="h-4 w-4 accent-teal-400"
              checked={launch}
              onChange={(event) => setLaunch(event.target.checked)}
              disabled={state.running}
            />
            Launch the app first (watch from cold start)
          </label>

          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() => void start()}
              disabled={busy || state.running || !pkg.trim()}
            >
              {busy && !state.running ? (
                <LoaderCircle className="h-4 w-4 animate-spin" />
              ) : (
                <Play className="h-4 w-4" />
              )}
              {state.running ? "Watching…" : "Start watching"}
            </Button>
            <Button
              variant="secondary"
              onClick={() => void stop()}
              disabled={busy || !state.running}
            >
              <Square className="h-4 w-4" />
              Stop
            </Button>
            {state.reportPath && (
              <span
                className="max-w-full truncate font-mono text-[11px] text-[var(--ink-faint)]"
                title={state.reportPath}
              >
                {state.reportPath}
              </span>
            )}
          </div>

          {error && (
            <p className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-100">
              {error}
            </p>
          )}
          {state.error && state.error !== error && (
            <p className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-100">
              {state.error}
            </p>
          )}
        </div>

        <div className="rounded-lg border border-white/10 bg-black/25 px-3 py-2 text-xs text-[var(--ink-muted)]">
          <div className="mb-1 flex items-center gap-2 text-[var(--ink)]">
            <Terminal className="h-3.5 w-3.5" />
            What gets sampled
          </div>
          <ul className="space-y-1">
            <li>· RSS + threads every 2s</li>
            <li>· Java / Native / Graphics / Code every 30s</li>
            <li>· crashes, ANRs and LMK kills from logcat</li>
            <li>· cold-start warm-up excluded from the trend</li>
          </ul>
          <p className="mt-2 border-t border-white/8 pt-2">
            CLI equivalent:{" "}
            <code className="text-[var(--ink)]">./watch.sh &lt;package&gt; --launch</code>
          </p>
        </div>
      </div>

      {summary && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={verdictVariant(summary.verdict)}>
              {summary.verdict}
            </Badge>
            <span className="text-sm text-[var(--ink-muted)]">
              {Math.round(summary.durationMs / 1000)}s · {summary.samples} samples
              · warm-up {Math.round(summary.warmupMs / 1000)}s dropped
            </span>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
            <Stat
              label="RSS (after warm-up)"
              value={`${fmtMb(summary.startRssMb)} → ${fmtMb(summary.endRssMb)}`}
            />
            <Stat label="Peak" value={fmtMb(summary.peakRssMb)} />
            <Stat
              label="Trend"
              value={`${signedMb(summary.growthMbPerMin)}/min`}
              tone={
                (summary.growthMbPerMin ?? 0) >= 3
                  ? "text-amber-200"
                  : undefined
              }
            />
            <Stat
              label="Top growth"
              value={
                top
                  ? `${top.name} ${top.delta >= 0 ? "+" : ""}${top.delta.toFixed(1)}`
                  : "—"
              }
            />
            <Stat
              label="Crashes / ANR / LMK"
              value={`${summary.crashes + summary.nativeCrashes} / ${summary.anrs} / ${summary.lmkKills}`}
              tone={
                summary.crashes + summary.nativeCrashes + summary.anrs + summary.lmkKills
                  ? "text-rose-200"
                  : undefined
              }
            />
          </div>

          {summary.events.length > 0 && (
            <div className="rounded-lg border border-white/10">
              <div className="border-b border-white/10 px-3 py-2 text-[10px] uppercase tracking-[0.14em] text-[var(--ink-faint)]">
                Events
              </div>
              <ul className="divide-y divide-white/5">
                {summary.events.slice(-6).map((event, index) => (
                  <li
                    key={`${event.t}-${index}`}
                    className="flex gap-3 px-3 py-2 text-xs"
                  >
                    <span className="w-16 shrink-0 font-mono text-[var(--ink-faint)]">
                      +{(event.t / 1000).toFixed(0)}s
                    </span>
                    <span
                      className={cn(
                        "w-24 shrink-0 font-semibold uppercase tracking-wide",
                        event.kind === "warning"
                          ? "text-amber-200"
                          : "text-rose-200",
                      )}
                    >
                      {event.kind}
                    </span>
                    <span className="min-w-0 truncate text-[var(--ink-muted)]">
                      {event.message}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      <div>
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-xs uppercase tracking-[0.14em] text-[var(--ink-faint)]">
            Live output
          </h2>
          {state.exitCode != null && !state.running && (
            <span className="text-xs text-[var(--ink-faint)]">
              exit {state.exitCode}
            </span>
          )}
        </div>
        <pre
          ref={logRef}
          className="h-[360px] overflow-auto rounded-xl border border-white/10 bg-black/40 px-3 py-2 font-mono text-[11px] leading-relaxed text-[var(--ink-muted)]"
        >
          {state.lines.length
            ? state.lines.join("\n")
            : "Start a watch to stream samples here…"}
        </pre>
      </div>
    </div>
  );
}
