"use client";

import { Badge } from "@/components/ui/badge";
import type { BudgetResult, HealthVerdict } from "@/lib/verdict";

const STATUS_META: Record<
  HealthVerdict["status"],
  { label: string; variant: "live" | "mock" | "error"; ring: string; score: string }
> = {
  good: {
    label: "Healthy",
    variant: "live",
    ring: "border-teal-400/25 bg-teal-500/10",
    score: "text-teal-200",
  },
  "needs-work": {
    label: "Needs work",
    variant: "mock",
    ring: "border-amber-400/25 bg-amber-500/10",
    score: "text-amber-200",
  },
  bad: {
    label: "Problems",
    variant: "error",
    ring: "border-rose-400/25 bg-rose-500/10",
    score: "text-rose-200",
  },
};

function budgetValue(b: BudgetResult): string {
  return b.unit === "ratio"
    ? `${(b.value * 100).toFixed(0)}% / ${(b.budget * 100).toFixed(0)}%`
    : `${b.value.toFixed(1)} / ${b.budget.toFixed(1)} ms`;
}

/** Sample-size note for a ms chip: a P95 over 40 sparse idle frames reads differently than over 600 busy ones. */
function chipN(b: BudgetResult): string | null {
  return b.unit === "ratio" || b.frameCount == null ? null : `n=${b.frameCount}`;
}

export function HealthVerdict({ verdict }: { verdict: HealthVerdict }) {
  const meta = STATUS_META[verdict.status];

  return (
    <section
      className={`rounded-xl border px-4 py-4 backdrop-blur-sm ${meta.ring}`}
      aria-label="Session health verdict"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={meta.variant}>{meta.label}</Badge>
            <span className="text-[10px] uppercase tracking-[0.14em] text-[var(--ink-faint)]">
              session verdict
            </span>
          </div>
          <p className="mt-2 max-w-2xl text-sm text-[var(--ink)]">{verdict.headline}</p>
          {verdict.reasons.length > 0 && (
            <ul className="mt-2 space-y-0.5 text-xs text-[var(--ink-muted)]">
              {verdict.reasons.map((reason) => (
                <li key={reason}>· {reason}</li>
              ))}
            </ul>
          )}
        </div>
        <div className="text-right">
          <div className={`font-[family-name:var(--font-display)] text-4xl tracking-tight ${meta.score}`}>
            {verdict.score}
          </div>
          <div className="text-[10px] uppercase tracking-[0.14em] text-[var(--ink-faint)]">
            health score
          </div>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        {verdict.budgets.map((b) => (
          <div
            key={b.key}
            className={`flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs ${
              b.inconclusive
                ? "border-white/15 bg-white/5 text-[var(--ink-muted)]"
                : b.passed
                  ? "border-teal-400/20 bg-teal-500/10 text-teal-100"
                  : "border-rose-400/25 bg-rose-500/10 text-rose-100"
            }`}
            title={
              b.inconclusive
                ? `${b.label}: sparse / stale poll — not used for pass/fail`
                : b.gcOwned
                  ? `${b.label}: over budget only on frames that follow a GC pause (${b.p95ExGcMs?.toFixed(1)} ms excluding them) — the UI is not the culprit`
                  : `${b.label}: ${b.passed ? "within budget" : "over budget"}`
            }
          >
            <span className="text-[10px] uppercase tracking-[0.12em] opacity-70">{b.label}</span>
            <span
              className={`rounded-sm px-1 py-px text-[9px] uppercase tracking-[0.1em] opacity-60 ${
                b.window === "recent" ? "bg-white/10" : ""
              }`}
            >
              {b.window === "recent" ? "10s" : "session"}
            </span>
            <span className="font-mono">{budgetValue(b)}</span>
            {chipN(b) && <span className="font-mono text-[9px] opacity-50">{chipN(b)}</span>}
            {b.gcOwned && (
              <span
                className="rounded-sm bg-amber-400/20 px-1 py-px text-[9px] uppercase tracking-[0.1em] text-amber-200"
              >
                GC-owned
              </span>
            )}
            <span aria-hidden>{b.inconclusive ? "—" : b.passed ? "✓" : "✕"}</span>
          </div>
        ))}
      </div>
      {verdict.recent && (
        <p className="mt-2 text-[11px] leading-relaxed text-[var(--ink-faint)]">
          Primary gates measure the recent {(verdict.recent.windowMs / 1000).toFixed(0)}s window (
          {verdict.recent.sampleCount} frames, {verdict.recent.fps.toFixed(0)} fps)
          {verdict.recent.gcAdjacentCount > 0 &&
            ` · ${verdict.recent.gcAdjacentCount} of them follow a GC pause${
              verdict.recent.p95FrameExGcMs != null
                ? ` (P95 frame without them: ${verdict.recent.p95FrameExGcMs.toFixed(1)} ms)`
                : ""
            }`}
          . Session P95 build {verdict.session.p95BuildMs.toFixed(1)} ms · raster{" "}
          {verdict.session.p95RasterMs.toFixed(1)} ms · jank{" "}
          {(verdict.session.jankRatio * 100).toFixed(0)}% over {verdict.session.sampleCount} frames —{" "}
          {verdict.session.note}.
        </p>
      )}
    </section>
  );
}
