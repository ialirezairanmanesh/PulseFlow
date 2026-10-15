import { FRAME_BUDGET } from "@/lib/chart-utils";
import { frameDensity, frameSamples, jankRatioOf } from "@/lib/frame-metrics";
import { percentile } from "@/lib/problems";
import type { GcEvent, MetricPoint, PerformanceProblem } from "@/lib/types";

export interface SessionBudgets {
  maxP95BuildMs: number;
  maxP95RasterMs: number;
  maxP95FrameMs: number;
  maxJankRatio: number;
}

export interface BudgetResult {
  key: "p95Build" | "p95Raster" | "p95Frame" | "jank";
  label: string;
  value: number;
  budget: number;
  passed: boolean;
  unit: "ms" | "ratio";
  /** Which window the measured value comes from (see `recentFrameStats`). */
  window: BudgetWindow;
  /** Jank chip only: ratio ignored for pass/fail because samples are sparse/stale. */
  inconclusive?: boolean;
  /**
   * Frame samples behind this chip, so a reader can judge sample size (a P95
   * over 40 sparse idle frames is not comparable to one over 600 busy frames).
   */
  frameCount?: number;
  /**
   * True when this miss disappears once frames that follow a GC pause are
   * excluded — the pause (and its catch-up) owns the P95, not the UI code.
   */
  gcOwned?: boolean;
  /** P95 for this metric excluding GC-adjacent frames, when measurable. */
  p95ExGcMs?: number | null;
}

export type BudgetWindow = "recent" | "session";

/** P95s over the trailing window of real frame samples. */
export interface RecentFrameStats {
  p95BuildMs: number;
  p95RasterMs: number;
  p95FrameMs: number;
  /** Frame rate inside the window (fps). */
  fps: number;
  /** Real frame samples inside the window. */
  sampleCount: number;
  windowMs: number;
  /** Frames in the window that fall within `GC_ADJACENT_MS` after a GC pause. */
  gcAdjacentCount: number;
  /** Same P95s excluding GC-adjacent frames; null when not measurable (no GC-adjacent frames, or none left). */
  p95BuildExGcMs: number | null;
  p95RasterExGcMs: number | null;
  p95FrameExGcMs: number | null;
}

/**
 * Recent-window gate: only trust the trailing window for primary pass/fail
 * when it holds enough real frame samples. Below this, verdicts fall back to
 * session-wide P95s (startup + idle-GC spikes included).
 */
export const VERDICT_RECENT_WINDOW_MS = 10_000;
export const VERDICT_RECENT_MIN_FRAMES = 8;

/**
 * Frames within this long AFTER a GC pause are counted as GC-owned: their
 * frame time includes the pause and its catch-up work, which the app's UI
 * code does not control. Used to label P95 misses the UI cannot fix — see
 * `recentFrameStats`.
 */
export const GC_ADJACENT_MS = 2_000;

/** True when a frame at `t` follows a GC pause closely enough to inherit its cost. */
function isGcAdjacent(t: number, gcEvents: GcEvent[]): boolean {
  return gcEvents.some((g) => g.t <= t && t - g.t <= GC_ADJACENT_MS);
}

/**
 * P95 build / raster / frame + fps over the trailing `windowMs` of real frame
 * samples, or `null` when the window has too few samples to judge. Use this —
 * not the session P95 — to answer "is the app healthy right now?", because the
 * session number is permanently polluted by startup and idle-GC spikes.
 *
 * When `gcEvents` is provided, the window also reports how many of its frames
 * follow a GC pause (`gcAdjacentCount`) and what the P95s would be without
 * them (`*ExGcMs`). A P95 that only misses because of GC-adjacent frames
 * belongs to the runtime, not the UI — chips carry `gcOwned` for that case.
 */
export function recentFrameStats(
  points: MetricPoint[],
  windowMs: number = VERDICT_RECENT_WINDOW_MS,
  gcEvents: GcEvent[] = [],
): RecentFrameStats | null {
  const frames = frameSamples(points);
  if (frames.length < 2) return null;
  const latestT = frames[frames.length - 1]!.t;
  const windowed = frames.filter((p) => p.t >= latestT - windowMs);
  if (windowed.length < VERDICT_RECENT_MIN_FRAMES) return null;
  const spanMs = windowed[windowed.length - 1]!.t - windowed[0]!.t;
  const fps = spanMs > 0 ? ((windowed.length - 1) / spanMs) * 1000 : 0;
  const gcAdjacent = windowed.filter((p) => isGcAdjacent(p.t, gcEvents));
  const nonGc = windowed.filter((p) => !isGcAdjacent(p.t, gcEvents));
  const exGc = (pick: (p: MetricPoint) => number): number | null =>
    gcAdjacent.length > 0 && nonGc.length >= 2 ? percentile(nonGc.map(pick), 95) : null;
  return {
    p95BuildMs: percentile(
      windowed.map((p) => p.buildMs),
      95,
    ),
    p95RasterMs: percentile(
      windowed.map((p) => p.rasterMs),
      95,
    ),
    p95FrameMs: percentile(
      windowed.map((p) => p.frameMs),
      95,
    ),
    fps: Number(fps.toFixed(1)),
    sampleCount: windowed.length,
    windowMs,
    gcAdjacentCount: gcAdjacent.length,
    p95BuildExGcMs: exGc((p) => p.buildMs),
    p95RasterExGcMs: exGc((p) => p.rasterMs),
    p95FrameExGcMs: exGc((p) => p.frameMs),
  };
}

/** Whole-session P95s, kept for context only (see `SessionP95.note`). */
export interface SessionP95 {
  p95BuildMs: number;
  p95RasterMs: number;
  p95FrameMs: number;
  jankRatio: number;
  /** Real frame samples behind these P95s (poll echoes excluded). */
  sampleCount: number;
  /** Why session numbers read higher than the recent window. */
  note: string;
}

export interface HealthVerdict {
  status: "good" | "needs-work" | "bad";
  /** 0 (bad) … 100 (clean). Displayed alongside the budget chips so it is explainable. */
  score: number;
  /** One human sentence: the dominant reason the app is where it is. */
  headline: string;
  /** Up to three short, plain-language reasons. */
  reasons: string[];
  /** Per-metric value vs budget, always present so the score is never a black box. */
  budgets: BudgetResult[];
  /** Trailing-window stats behind the primary gates, when the window is dense enough. */
  recent: RecentFrameStats | null;
  /** Session-wide P95s for context — includes startup + idle-GC spikes. */
  session: SessionP95;
}

export const DEFAULT_MAX_JANK_RATIO = 0.2;
export const SESSION_P95_NOTE = "includes startup + idle-GC spikes";

export interface VerdictInput {
  points: MetricPoint[];
  problems: PerformanceProblem[];
  /** Measured per-frame budget (1000 / refreshRate); falls back to 16.67 ms. */
  budgetMs?: number;
  budgets?: Partial<SessionBudgets>;
  /** GC pauses from the VM stream — used to label P95 misses the UI does not own. */
  gcEvents?: GcEvent[];
}

function pct(value: number): string {
  return `${(value * 100).toFixed(0)}%`;
}

function worstBudgetText(b: BudgetResult): string {
  const windowTag = b.window === "recent" ? "Recent 10s " : "";
  if (b.unit === "ratio") {
    return `${windowTag}${pct(b.value)} of frames missed the frame budget (limit ${pct(b.budget)}) — the app janks under load.`;
  }
  const over = b.value - b.budget;
  return (
    `${windowTag}${b.label} is ${b.value.toFixed(1)} ms against a ${b.budget.toFixed(1)} ms budget` +
    ` — over by ${over.toFixed(1)} ms.`
  );
}

/**
 * One shared health verdict for the whole session, mirroring the budget semantics
 * of `evaluateBudgets` in the bridge's `check.dart` so the dashboard and the
 * headless CI check agree on pass/fail.
 *
 * Primary gates: P95 build / raster / frame vs device budget, measured over the
 * trailing 10 s window when it has enough real frame samples (`recentFrameStats`);
 * otherwise the session-wide P95 is used as a fallback. Session-wide numbers are
 * always reported separately with a note — they include startup and idle-GC
 * spikes, so a session can look bad while the app is healthy right now.
 * Jank% only fails when frame samples are dense; sparse/stale poll echo is ignored.
 */
export function computeVerdict(input: VerdictInput): HealthVerdict {
  const measured = input.budgetMs ?? input.points.at(-1)?.buildBudgetMs;
  const budgetMs = measured && measured > 0 ? measured : FRAME_BUDGET;
  const maxP95BuildMs = input.budgets?.maxP95BuildMs ?? budgetMs;
  const maxP95RasterMs = input.budgets?.maxP95RasterMs ?? budgetMs;
  const maxP95FrameMs = input.budgets?.maxP95FrameMs ?? budgetMs;
  const maxJankRatio = input.budgets?.maxJankRatio ?? DEFAULT_MAX_JANK_RATIO;

  const frames = frameSamples(input.points);
  const hasSamples = frames.length > 0;
  const density = frameDensity(input.points);
  const recent = recentFrameStats(input.points, VERDICT_RECENT_WINDOW_MS, input.gcEvents ?? []);

  // Session-wide P95s: context only when a recent window is available.
  const sessionP95BuildMs = percentile(
    frames.map((p) => p.buildMs),
    95,
  );
  const sessionP95RasterMs = percentile(
    frames.map((p) => p.rasterMs),
    95,
  );
  const sessionP95FrameMs = percentile(
    frames.map((p) => p.frameMs),
    95,
  );
  const sessionJankRatio = jankRatioOf(input.points);
  const session: SessionP95 = {
    p95BuildMs: sessionP95BuildMs,
    p95RasterMs: sessionP95RasterMs,
    p95FrameMs: sessionP95FrameMs,
    jankRatio: sessionJankRatio,
    sampleCount: frames.length,
    note: SESSION_P95_NOTE,
  };

  // Primary gates: recent 10s window when dense enough, else the session P95.
  const p95BuildMs = recent?.p95BuildMs ?? sessionP95BuildMs;
  const p95RasterMs = recent?.p95RasterMs ?? sessionP95RasterMs;
  const p95FrameMs = recent?.p95FrameMs ?? sessionP95FrameMs;
  const window: BudgetWindow = recent ? "recent" : "session";

  const jankInconclusive = density.sparse;
  const jankPassed = jankInconclusive || sessionJankRatio <= maxJankRatio;

  /**
   * A miss is GC-owned when it disappears once frames that follow a GC pause
   * are excluded — i.e. every non-GC frame was within budget. The chip still
   * fails (the budget was really missed), but the reader sees the pause owns
   * it, not the app's UI code.
   */
  const gcOwnedOf = (missed: boolean, budget: number, exGc: number | null | undefined): boolean =>
    Boolean(missed && recent && exGc != null && recent.gcAdjacentCount > 0 && exGc <= budget);
  const chipFrameCount = recent?.sampleCount ?? frames.length;

  const budgets: BudgetResult[] = [
    {
      key: "p95Build",
      label: "P95 build",
      value: p95BuildMs,
      budget: maxP95BuildMs,
      passed: !hasSamples || p95BuildMs <= maxP95BuildMs,
      unit: "ms",
      window,
      frameCount: chipFrameCount,
      gcOwned: gcOwnedOf(!hasSamples || p95BuildMs > maxP95BuildMs, maxP95BuildMs, recent?.p95BuildExGcMs),
      p95ExGcMs: recent?.p95BuildExGcMs,
    },
    {
      key: "p95Raster",
      label: "P95 raster",
      value: p95RasterMs,
      budget: maxP95RasterMs,
      passed: !hasSamples || p95RasterMs <= maxP95RasterMs,
      unit: "ms",
      window,
      frameCount: chipFrameCount,
      gcOwned: gcOwnedOf(!hasSamples || p95RasterMs > maxP95RasterMs, maxP95RasterMs, recent?.p95RasterExGcMs),
      p95ExGcMs: recent?.p95RasterExGcMs,
    },
    {
      key: "p95Frame",
      label: "P95 frame",
      value: p95FrameMs,
      budget: maxP95FrameMs,
      passed: !hasSamples || p95FrameMs <= maxP95FrameMs,
      unit: "ms",
      window,
      frameCount: chipFrameCount,
      gcOwned: gcOwnedOf(!hasSamples || p95FrameMs > maxP95FrameMs, maxP95FrameMs, recent?.p95FrameExGcMs),
      p95ExGcMs: recent?.p95FrameExGcMs,
    },
    {
      key: "jank",
      label: "Jank ratio",
      value: sessionJankRatio,
      budget: maxJankRatio,
      passed: jankPassed,
      unit: "ratio",
      window: "session",
      inconclusive: jankInconclusive,
    },
  ];

  const misses = budgets.filter((b) => !b.passed && !b.inconclusive);
  const high = input.problems.filter((p) => p.severity === "high").length;
  const medium = input.problems.filter((p) => p.severity === "medium").length;

  let score = 100;
  for (const miss of misses) {
    const ratio = miss.budget > 0 ? miss.value / miss.budget : 1;
    score -= Math.min(30, 12 + Math.max(0, ratio - 1) * 20);
  }
  score -= high * 8 + medium * 4;
  score = Math.max(0, Math.min(100, Math.round(score)));

  const status: HealthVerdict["status"] =
    score < 50 || misses.length >= 2
      ? "bad"
      : score < 80 || misses.length === 1
        ? "needs-work"
        : "good";

  const reasons: string[] = [];
  const gcOwnedMisses = misses.filter((m) => m.gcOwned);
  for (const miss of misses) {
    if (miss.gcOwned) continue; // explained by the dedicated GC-owned reason below
    reasons.push(
      miss.unit === "ratio"
        ? `Jank ${pct(miss.value)} > ${pct(miss.budget)}`
        : `${miss.window === "recent" ? "Recent 10s " : ""}${miss.label} ${miss.value.toFixed(1)} ms > ${miss.budget.toFixed(1)} ms`,
    );
  }
  if (gcOwnedMisses.length && recent) {
    const exGc = gcOwnedMisses[0]!.p95ExGcMs;
    reasons.push(
      `${gcOwnedMisses.map((m) => m.label).join(" & ")} ${gcOwnedMisses.length > 1 ? "are" : "is"} GC-owned: ${recent.gcAdjacentCount} of ${recent.sampleCount} recent frames follow a GC pause` +
        (exGc != null ? `; excluding them the P95 is ${exGc.toFixed(1)} ms — UI work is within budget.` : "."),
    );
  }
  // Duty-aware context: the recent window is clean but the session number is not.
  if (
    recent &&
    sessionP95BuildMs > maxP95BuildMs &&
    budgets.find((b) => b.key === "p95Build")!.passed
  ) {
    reasons.push(
      `Session P95 build ${sessionP95BuildMs.toFixed(1)} ms ${SESSION_P95_NOTE} — recent 10s is clean.`,
    );
  }
  for (const p of input.problems) {
    if (reasons.length >= 3) break;
    if (p.severity === "high") reasons.push(p.title);
  }

  let headline: string;
  const jankLooksInflated = jankInconclusive && sessionJankRatio > maxJankRatio;
  if (jankLooksInflated && misses.length === 0) {
    headline = `Jank ${pct(sessionJankRatio)} looks inflated (sparse / stale poll) — trust ${recent ? "recent 10s" : "P95"} frame ${p95FrameMs.toFixed(1)} ms vs ${budgetMs.toFixed(1)} ms budget.`;
  } else if (
    jankLooksInflated &&
    misses.some((m) => m.key === "p95Frame" || m.key === "p95Build" || m.key === "p95Raster")
  ) {
    const worst = [...misses].sort(
      (a, b) => b.value / (b.budget || 1) - a.value / (a.budget || 1),
    )[0]!;
    headline = `${worstBudgetText(worst)} Jank% ignored (sparse / stale poll).`;
  } else if (misses.length) {
    const worst = [...misses].sort(
      (a, b) => b.value / (b.budget || 1) - a.value / (a.budget || 1),
    )[0]!;
    headline =
      worstBudgetText(worst) +
      (worst.gcOwned && recent
        ? ` Owned by GC pauses (${recent.gcAdjacentCount} of ${recent.sampleCount} recent frames) — not UI work.`
        : "");
  } else if (!hasSamples && input.problems.length === 0) {
    headline = "No frame samples yet — interact with the app so PulseFlow can measure.";
  } else if (input.problems.length) {
    headline = `Within frame budget, but ${input.problems.length} issue${
      input.problems.length === 1 ? "" : "s"
    } remain — start with "${input.problems[0]!.title}".`;
  } else {
    headline = "Within budget — no blocking problems found.";
  }

  return { status, score, headline, reasons, budgets, recent, session };
}
