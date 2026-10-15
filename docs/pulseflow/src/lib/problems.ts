import { isAppCpuFrame, tipForCpuHotspot } from "@/lib/cpu-profile";
import { FRAME_BUDGET } from "@/lib/chart-utils";
import { frameDensity, frameSamples, jankRatioOf } from "@/lib/frame-metrics";
import { isFrameworkWidget, isFrameworkWidgetName } from "@/lib/framework-widget";
import { attachImpact, type ImpactContext } from "@/lib/impact";
import { explainProblem } from "@/lib/explain";
import type {
  AttributedRebuild,
  CpuProfileSummary,
  ErrorEntry,
  GcEvent,
  HotWidgetsPayload,
  MemoryDiff,
  MetricPoint,
  NetworkRequest,
  PerformanceProblem,
  ScenarioResult,
  StallEntry,
  WidgetRebuildStat,
} from "@/lib/types";

/** Stall probe summary already held in PulseStore. */
export interface StallsInput {
  available: boolean;
  thresholdMs?: number;
  total: number;
  maxDurationMs: number;
  stalls: StallEntry[];
}

export function tipForWidget(
  name: string,
  share: number,
  ctx?: { ratePerSec?: number; duringJank?: boolean; scrollLikely?: boolean },
): string {
  const jankNote = ctx?.duringJank ? " It is rebuilding on janky frames — fix this first." : "";
  if (ctx?.scrollLikely || /ListView|GridView|Sliver|ScrollView|Table|DataTable/i.test(name)) {
    return `Scroll/list hot path: keep items cheap and virtualized, stable keys, avoid ancestor setState/Animated* while scrolling.${jankNote}`;
  }
  if (/StreamBuilder|FutureBuilder|Animated/i.test(name)) {
    return `Narrow listeners; push state lower in the tree.${jankNote}`;
  }
  if (/Painter|CustomPaint|Chart/i.test(name)) {
    return `Cache paint or wrap with RepaintBoundary.${jankNote}`;
  }
  if (share >= 25 || (ctx?.ratePerSec ?? 0) >= 15) {
    return `High rebuilds → isolate setState, use const, or split the widget.${jankNote}`;
  }
  return `Isolate rebuilds with const, keys, or a smaller StatefulWidget.${jankNote}`;
}

/**
 * Promote framework leaves to their app rebuild root when known, so Problems
 * names InvoiceTable instead of _FocusInheritedScope.
 */
function rebuildTarget(
  w: WidgetRebuildStat,
  cause?: string,
): { name: string; cause?: string; leaf?: string } | null {
  const leafFramework = isFrameworkWidget(w);
  const causeApp = cause && !isFrameworkWidgetName(cause) ? cause : undefined;

  if (leafFramework) {
    if (!causeApp) return null;
    return { name: causeApp, leaf: w.name };
  }

  const extraCause =
    causeApp && causeApp !== w.name ? causeApp : w.cause && !isFrameworkWidgetName(w.cause) ? w.cause : undefined;
  return { name: w.name, cause: extraCause };
}

function hotRebuildProblem(
  w: WidgetRebuildStat,
  cause?: string,
): PerformanceProblem | null {
  const target = rebuildTarget(w, cause);
  if (!target) return null;
  if (w.ratePerSec < 8 && w.share < 20) return null;
  const severity: PerformanceProblem["severity"] =
    w.ratePerSec >= 15 || w.share >= 35 ? "high" : w.ratePerSec >= 8 || w.share >= 20 ? "medium" : "low";
  if (severity === "low") return null;
  const routeLabel =
    w.route && w.route !== "(unnamed)"
      ? ` on ${w.route}`
      : " on an unnamed route";
  const sourceLabel = w.sourceUri
    ? ` — ${w.sourceUri}${w.sourceLine ? `:${w.sourceLine}` : ""}`
    : "";
  const viaLeaf = target.leaf ? ` — via ${target.leaf}` : "";
  const causeLabel =
    target.cause && target.cause !== target.name ? ` — triggered by ${target.cause}` : "";
  return {
    id: `hot_rebuild:${w.route}|${target.name}`,
    severity,
    kind: "hot_rebuild",
    title: `${target.name} rebuilds heavily${routeLabel}`,
    detail: `${w.ratePerSec.toFixed(1)}/s in the last window (${w.share.toFixed(1)}% of rebuilds)${sourceLabel}${viaLeaf}${causeLabel}`,
    action: tipForWidget(target.name, w.share, { ratePerSec: w.ratePerSec, duringJank: w.duringJank }),
    route: w.route,
    widget: target.name,
    ratePerSec: w.ratePerSec,
    share: w.share,
    // Do NOT attach session buildMs — that cost is shared across the frame, not per widget.
    sourceUri: w.sourceUri,
    sourceLine: w.sourceLine,
    cause: target.cause,
    duringJank: w.duringJank,
  };
}

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? 0;
}

export function buildProblems(input: {
  hot: HotWidgetsPayload | null;
  hotAvailable: boolean | null;
  latest?: MetricPoint;
  gcEvents: GcEvent[];
  cpuProfile?: CpuProfileSummary | null;
  memoryDiff?: MemoryDiff | null;
  network?: NetworkRequest[];
  points?: MetricPoint[];
  scenarioResult?: ScenarioResult | null;
  scenarioRunning?: string | null;
  rebuildCauses?: { attributed: AttributedRebuild[] } | null;
  errors?: ErrorEntry[] | null;
  stalls?: StallsInput | null;
}): PerformanceProblem[] {
  const {
    hot,
    hotAvailable,
    latest,
    gcEvents,
    cpuProfile,
    memoryDiff,
    network = [],
    points = [],
    scenarioResult,
    scenarioRunning,
    rebuildCauses,
    errors,
    stalls,
  } = input;
  const problems: PerformanceProblem[] = [];

  if (hotAvailable === false) {
    problems.push({
      id: "missing_probe",
      severity: "high",
      kind: "missing_probe",
      title: "Widget probe not available",
      detail: "Without the PulseFlow extension, rebuild ranks and screen tips stay empty.",
      action:
        "Add pulseflow_flutter from pub.dev, call registerPulseFlow(), hot-restart, then Connect again.",
    });
  }

  const buildMs = latest?.buildMs ?? 0;
  const rasterMs = latest?.rasterMs ?? 0;
  const budgetMs = latest?.buildBudgetMs ?? FRAME_BUDGET;

  // Frame density gates per-frame cost problems: at sparse frame rates
  // (e.g. a 1 Hz idle clock on a static board), a 20 ms build/raster is
  // ~2% GPU/CPU duty and must not rank as a HIGH problem — it only becomes
  // a budget issue when frames arrive back-to-back (scroll/animation).
  const density = frameDensity(points);
  const perFrameCostNote = density.dense
    ? ""
    : ` Sparse frames (~${density.fps.toFixed(1)} fps): per-frame cost is high but duty is low — matters mainly during continuous frames (scroll/animation).`;

  if (buildMs > budgetMs * 0.5) {
    problems.push({
      id: "high_build",
      severity:
        density.dense && buildMs > budgetMs * 0.75
          ? "high"
          : density.dense
            ? "medium"
            : "low",
      kind: "high_build",
      title: "Build time is over budget",
      detail: `Latest Build ${buildMs.toFixed(1)} ms (${budgetMs.toFixed(1)} ms frame budget).${perFrameCostNote}`,
      action:
        "Focus on the hottest screen/route and its list/table items — limit setState scope while scrolling, prefer const, split large widgets.",
      relatedBuildMs: buildMs,
    });
  }

  if (rasterMs > budgetMs * 0.5) {
    problems.push({
      id: "high_raster",
      severity:
        density.dense && rasterMs > budgetMs * 0.75
          ? "high"
          : density.dense
            ? "medium"
            : "low",
      kind: "high_raster",
      title: "Raster time is expensive",
      detail: `Latest Raster ${rasterMs.toFixed(1)} ms — paint/compositing is heavy.${perFrameCostNote}`,
      action:
        "Cut shadows, blur, opacity on large layers, and heavy images; wrap with RepaintBoundary.",
      relatedBuildMs: rasterMs,
    });
  }

  if (gcEvents.length >= 6) {
    problems.push({
      id: "gc_pressure",
      severity: "medium",
      kind: "gc_pressure",
      title: "Frequent garbage collection",
      detail: `${gcEvents.length} GC events in the recent buffer.`,
      action: "Reduce short-lived allocations (temp lists, image decode, large string builds).",
    });
  }

  const recent = frameSamples(points).slice(-20);
  const jankRatio = density.dense ? jankRatioOf(recent) : 0;
  const framePressure = buildMs > budgetMs * 0.5 || jankRatio >= 0.25;

  // Screen-level scroll/interaction pressure — stronger signal than 1/s Animated shells.
  const topScreen = hot?.available ? hot.screens?.[0] : undefined;
  if (
    topScreen &&
    framePressure &&
    topScreen.ratePerSec >= 25 &&
    topScreen.share >= 40
  ) {
    const scrollLikely = true;
    problems.push({
      id: `screen_rebuild:${topScreen.route}`,
      severity:
        topScreen.ratePerSec >= 40 || jankRatio >= 0.5 || buildMs > budgetMs
          ? "high"
          : "medium",
      kind: "hot_rebuild",
      title: `Heavy rebuild pressure on ${topScreen.route}`,
      detail: `${topScreen.ratePerSec.toFixed(1)}/s (${topScreen.share.toFixed(1)}% of rebuilds) on this screen — typical of scroll/list layout thrash.`,
      action: tipForWidget(topScreen.route, topScreen.share, {
        ratePerSec: topScreen.ratePerSec,
        duringJank: jankRatio >= 0.25,
        scrollLikely,
      }),
      route: topScreen.route,
      ratePerSec: topScreen.ratePerSec,
      share: topScreen.share,
      duringJank: jankRatio >= 0.25,
    });
  }

  if (hot?.available && hot.widgets.length) {
    const causeByWidget = new Map(
      (rebuildCauses?.attributed ?? []).map((a) => [a.widget, a.root]),
    );
    const rebuildsById = new Map<string, PerformanceProblem>();
    for (const w of hot.widgets) {
      const p = hotRebuildProblem(w, causeByWidget.get(w.name) ?? w.cause);
      if (!p) continue;
      const prev = rebuildsById.get(p.id);
      // Keep the strongest evidence when several framework leaves promote to the same root.
      if (
        !prev ||
        (p.ratePerSec ?? 0) > (prev.ratePerSec ?? 0) ||
        (p.share ?? 0) > (prev.share ?? 0)
      ) {
        rebuildsById.set(p.id, p);
      }
    }
    problems.push(...rebuildsById.values());
  }

  if (cpuProfile?.topFunctions?.length) {
    for (const fn of cpuProfile.topFunctions.slice(0, 5)) {
      if (!isAppCpuFrame(fn.qualifiedName) && fn.selfPercent < 20) continue;
      if (fn.selfPercent < 8) continue;
      problems.push({
        id: `cpu_hotspot:${fn.qualifiedName}`,
        severity: fn.selfPercent >= 15 ? "high" : "medium",
        kind: "cpu_hotspot",
        title: `CPU hotspot: ${fn.name}`,
        detail: `${fn.selfPercent.toFixed(1)}% self · ${fn.totalPercent.toFixed(1)}% total (${fn.qualifiedName})`,
        action: tipForCpuHotspot(fn),
        ratePerSec: fn.selfPercent,
      });
    }
  }

  if (
    (scenarioRunning || scenarioResult?.ok) &&
    density.dense &&
    jankRatio >= 0.35 &&
    recent.length >= 6
  ) {
    const id = scenarioRunning ?? scenarioResult?.id ?? "scenario";
    problems.push({
      id: `scenario_jank:${id}`,
      severity: jankRatio >= 0.55 ? "high" : "medium",
      kind: "scenario_jank",
      title: `Scenario exposed frame jank (${id})`,
      detail: `${Math.round(jankRatio * 100)}% of recent frames missed the 16.67 ms budget.`,
      action:
        "Fix top rebuild/CPU items first, then re-run the same scenario to compare baselines.",
    });
  }

  if (memoryDiff?.grew?.length) {
    const top = memoryDiff.grew[0]!;
    if (top.bytesDelta >= 512 * 1024) {
      problems.push({
        id: `memory_growth:${top.className}`,
        severity: top.bytesDelta >= 4 * 1024 * 1024 ? "high" : "medium",
        kind: "memory_growth",
        title: `Memory grew: ${top.className}`,
        detail: `+${(top.bytesDelta / (1024 * 1024)).toFixed(2)} MB · +${top.instancesDelta} instances between snapshots.`,
        action:
          "Check retainers for this class; clear caches, dispose controllers, and avoid unbounded lists.",
      });
    }
  }

  const slow = [...network]
    .filter((r) => r.latencyMs >= 500)
    .sort((a, b) => b.latencyMs - a.latencyMs)
    .slice(0, 3);
  for (const r of slow) {
    problems.push({
      id: `slow_http:${r.method}:${r.uri}`,
      severity: r.latencyMs >= 1500 ? "high" : "medium",
      kind: "slow_http",
      title: `Slow HTTP ${r.method} ${r.uri}`,
      detail: `${r.latencyMs.toFixed(0)} ms · status ${r.status ?? "—"}`,
      action:
        "Treat as network/UX cost: cache or paginate if the UI waits on this response; do not assume it alone causes high build ms.",
      latencyMs: r.latencyMs,
    });
  }

  for (const e of errors ?? []) {
    if (e.count < 1) continue;
    const isOverflow = e.kind === "overflow";
    const isAssert = e.kind === "assert";
    problems.push({
      id: `error:${e.kind}:${e.signature}`,
      severity: isOverflow || isAssert ? "high" : "medium",
      kind: isOverflow ? "error_overflow" : "error_exception",
      title: `${isOverflow ? "Overflow" : isAssert ? "Assertion" : "Error"}: ${e.signature}`,
      detail: `${e.count}× ${e.kind}${e.route ? ` on ${e.route}` : ""}`,
      action: isOverflow
        ? "Wrap the overflowing row/column in Expanded/Flexible or a scroll view."
        : "Fix the exception; expand the stack frames for the source.",
      route: e.route,
      ratePerSec: e.count,
    });
  }

  if (stalls?.available && stalls.total > 0) {
    const threshold = stalls.thresholdMs ?? 250;
    const routes = [
      ...new Set(
        stalls.stalls
          .map((s) => s.route)
          .filter((r): r is string => Boolean(r) && r !== "(unnamed)"),
      ),
    ].slice(0, 4);
    const routeLabel = routes.length ? ` · last routes: ${routes.join(", ")}` : "";
    problems.push({
      id: "ui_stall",
      severity:
        stalls.maxDurationMs >= 1000 || stalls.total >= 5 ? "high" : "medium",
      kind: "ui_stall",
      title: "UI freeze / main-isolate stall",
      detail: `${stalls.total} stall${stalls.total === 1 ? "" : "s"} · max ${stalls.maxDurationMs.toFixed(0)} ms (threshold ${threshold} ms)${routeLabel}`,
      action:
        "Find synchronous work on the UI isolate (JSON parse, file I/O, blocking platform channels). Move it off the main isolate, then re-check Stalls.",
      relatedStallMs: stalls.maxDurationMs,
      route: routes[0],
      ratePerSec: stalls.total,
    });
  }

  const ctx: ImpactContext = { budgetMs, jankRatio };
  const ranked = attachImpact(problems, ctx);
  for (const p of ranked) p.why = explainProblem(p, ctx);

  return ranked.slice(0, 8);
}

export function computeBaselineMetrics(input: {
  points: MetricPoint[];
  hot: HotWidgetsPayload | null;
  problemCount: number;
  label: string;
}): {
  id: string;
  label: string;
  t: number;
  p95BuildMs: number;
  p95RasterMs: number;
  p95FrameMs: number;
  rebuildRate: number;
  heapMb: number;
  jankRatio: number;
  problemCount: number;
} {
  const frames = frameSamples(input.points);
  const builds = frames.map((p) => p.buildMs);
  const rasters = frames.map((p) => p.rasterMs);
  const frameMs = frames.map((p) => p.frameMs);
  const jankRatio = jankRatioOf(input.points);
  return {
    id: `${Date.now()}-${input.label}`,
    label: input.label,
    t: Date.now(),
    p95BuildMs: Number(percentile(builds, 95).toFixed(2)),
    p95RasterMs: Number(percentile(rasters, 95).toFixed(2)),
    p95FrameMs: Number(percentile(frameMs, 95).toFixed(2)),
    rebuildRate: input.hot?.widgets?.[0]?.ratePerSec ?? 0,
    heapMb: Number((input.points.at(-1)?.heapMb ?? 0).toFixed(2)),
    jankRatio: Number(jankRatio.toFixed(3)),
    problemCount: input.problemCount,
  };
}
