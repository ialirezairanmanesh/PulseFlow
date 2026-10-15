import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_JANK_RATIO, computeVerdict } from "@/lib/verdict";
import type { PerformanceProblem } from "@/lib/types";
import { point } from "./helpers";

function problem(overrides: Partial<PerformanceProblem> = {}): PerformanceProblem {
  return {
    id: "p",
    severity: "medium",
    kind: "hot_rebuild",
    title: "A widget rebuilds a lot",
    detail: "detail",
    action: "action",
    ...overrides,
  };
}

describe("computeVerdict", () => {
  it("is healthy when within budget with no problems", () => {
    const verdict = computeVerdict({
      points: [point({ buildMs: 4, rasterMs: 3 })],
      problems: [],
    });
    expect(verdict.status).toBe("good");
    expect(verdict.score).toBe(100);
    expect(verdict.budgets.every((b) => b.passed)).toBe(true);
  });

  it("needs work with a single budget miss", () => {
    const verdict = computeVerdict({
      points: [point({ buildMs: 22, rasterMs: 3 })],
      problems: [],
    });
    expect(verdict.status).toBe("needs-work");
    expect(verdict.budgets.find((b) => b.key === "p95Build")?.passed).toBe(false);
    expect(verdict.headline).toMatch(/P95 build/);
  });

  it("is bad with two budget misses", () => {
    const verdict = computeVerdict({
      points: [point({ buildMs: 22, rasterMs: 22 })],
      problems: [],
    });
    expect(verdict.status).toBe("bad");
  });

  it("uses the measured 120 Hz budget", () => {
    const at60 = computeVerdict({ points: [point({ buildMs: 9 })], problems: [] });
    const at120 = computeVerdict({
      points: [point({ buildMs: 9, buildBudgetMs: 8.33 })],
      problems: [],
    });
    expect(at60.budgets.find((b) => b.key === "p95Build")?.passed).toBe(true);
    expect(at120.budgets.find((b) => b.key === "p95Build")?.passed).toBe(false);
  });

  it("flags a high jank ratio against the default ceiling when samples are dense", () => {
    const points = Array.from({ length: 90 }, (_, i) =>
      point({
        t: i * 16,
        buildMs: 5,
        rasterMs: 3,
        frameMs: 10,
        jank: i < 40 ? 1 : 0,
        sample: "frame",
      }),
    );
    const verdict = computeVerdict({ points, problems: [] });
    const jank = verdict.budgets.find((b) => b.key === "jank");
    expect(jank?.budget).toBe(DEFAULT_MAX_JANK_RATIO);
    expect(jank?.passed).toBe(false);
    expect(jank?.inconclusive).toBeFalsy();
  });

  it("does not fail on inflated jank from sparse / stale poll echoes", () => {
    const points = [
      point({ t: 0, buildMs: 8, rasterMs: 4, frameMs: 18, jank: 1, sample: "frame" }),
      ...Array.from({ length: 40 }, (_, i) =>
        point({
          t: 500 * (i + 1),
          buildMs: 8,
          rasterMs: 4,
          frameMs: 18,
          jank: 0,
          sample: "poll",
        }),
      ),
    ];
    const verdict = computeVerdict({ points, problems: [] });
    const jank = verdict.budgets.find((b) => b.key === "jank");
    expect(jank?.value).toBe(1);
    expect(jank?.inconclusive).toBe(true);
    expect(jank?.passed).toBe(true);
    expect(verdict.headline).toMatch(/sparse|stale poll/i);
    expect(verdict.headline).toMatch(/P95 frame/i);
    // Primary gates still use the real frame sample.
    expect(verdict.budgets.find((b) => b.key === "p95Frame")?.passed).toBe(false);
  });

  it("uses P95 frame as a primary budget chip", () => {
    const points = Array.from({ length: 10 }, (_, i) =>
      point({ t: i * 16, buildMs: 5, rasterMs: 3, frameMs: 20, sample: "frame" }),
    );
    const verdict = computeVerdict({ points, problems: [] });
    expect(verdict.budgets.find((b) => b.key === "p95Frame")?.passed).toBe(false);
    expect(verdict.headline).toMatch(/P95 frame/);
  });

  it("lowers the score as problems accumulate", () => {
    const none = computeVerdict({ points: [point({ buildMs: 4 })], problems: [] });
    const some = computeVerdict({
      points: [point({ buildMs: 4 })],
      problems: [
        problem({ severity: "high" }),
        problem({ id: "p2", severity: "high" }),
        problem({ id: "p3", severity: "medium" }),
      ],
    });
    expect(some.score).toBeLessThan(none.score);
  });

  it("is idle-safe with no samples", () => {
    const verdict = computeVerdict({ points: [], problems: [] });
    expect(verdict.status).toBe("good");
    expect(verdict.headline).toMatch(/No frame samples/);
  });

  it("gates on the recent 10s window when it is dense, not the session P95", () => {
    // Startup spikes (300 ms build) early on, healthy 1 Hz tick afterwards.
    const spikes = Array.from({ length: 20 }, (_, i) =>
      point({
        t: i * 100,
        buildMs: 300,
        rasterMs: 150,
        frameMs: 320,
        sample: "frame",
      }),
    );
    // >10 s of healthy frames after the last spike.
    const healthy = Array.from({ length: 30 }, (_, i) =>
      point({
        t: 12_000 + i * 1000,
        buildMs: 4,
        rasterMs: 3,
        frameMs: 9,
        sample: "frame",
      }),
    );
    const verdict = computeVerdict({ points: [...spikes, ...healthy], problems: [] });
    // All budgets come from the recent window and pass despite the session spikes.
    expect(verdict.recent).not.toBeNull();
    expect(verdict.budgets.filter((b) => b.unit === "ms").every((b) => b.window === "recent")).toBe(
      true,
    );
    expect(verdict.budgets.every((b) => b.passed)).toBe(true);
    expect(verdict.status).toBe("good");
    // Session P95 is still surfaced, labeled as spike-inclusive context.
    expect(verdict.session.p95BuildMs).toBeGreaterThan(100);
    expect(verdict.session.note).toMatch(/idle-GC/);
    expect(verdict.headline).toMatch(/Within budget/);
  });

  it("falls back to session P95 when the recent window is too sparse", () => {
    // Sparse 1 Hz tick with only a few samples -> recent window not dense enough.
    const points = Array.from({ length: 5 }, (_, i) =>
      point({ t: i * 1000, buildMs: 22, rasterMs: 3, frameMs: 25, sample: "frame" }),
    );
    const verdict = computeVerdict({ points, problems: [] });
    expect(verdict.recent).toBeNull();
    expect(verdict.budgets.filter((b) => b.unit === "ms").every((b) => b.window === "session")).toBe(
      true,
    );
    expect(verdict.budgets.find((b) => b.key === "p95Build")?.passed).toBe(false);
  });
});

describe("GC-owned P95 attribution", () => {
  // 20 frames at 1 Hz; the recent 10s window holds the last 11.
  const frames = Array.from({ length: 20 }, (_, i) =>
    point({
      t: i * 1000,
      buildMs: 2,
      rasterMs: 2,
      frameMs: 10,
      sample: "frame",
    }),
  );
  // One frame right after a GC pause: the pause owns its whole 200 ms span.
  frames[15] = point({
    t: 15_000,
    buildMs: 2,
    rasterMs: 2,
    frameMs: 200,
    jank: 1,
    sample: "frame",
  });
  const gcEvents = [{ id: "gc1", t: 14_500, reason: "critical" }];

  it("labels a P95 frame miss as GC-owned when excluding GC-adjacent frames passes", () => {
    const verdict = computeVerdict({ points: frames, problems: [], gcEvents });
    const chip = verdict.budgets.find((b) => b.key === "p95Frame")!;
    expect(chip.passed).toBe(false); // the budget was really missed
    expect(chip.gcOwned).toBe(true);
    expect(chip.frameCount).toBe(11);
    expect(chip.p95ExGcMs).toBeLessThanOrEqual(chip.budget);
    expect(verdict.reasons.join(" ")).toMatch(/GC-owned/);
    expect(verdict.headline).toMatch(/Owned by GC pauses/);
  });

  it("reports GC-adjacent counts and ex-GC P95s in recent stats", () => {
    const verdict = computeVerdict({ points: frames, problems: [], gcEvents });
    // The pause at 14.5 s owns the 15 s and 16 s frames (both within 2 s of it).
    expect(verdict.recent?.gcAdjacentCount).toBe(2);
    expect(verdict.recent?.p95FrameExGcMs).toBeCloseTo(10, 1);
    expect(verdict.recent?.p95BuildExGcMs).not.toBeNull();
  });

  it("does not label the miss when no GC events exist", () => {
    const verdict = computeVerdict({ points: frames, problems: [] });
    const chip = verdict.budgets.find((b) => b.key === "p95Frame")!;
    expect(chip.passed).toBe(false);
    expect(chip.gcOwned).toBeFalsy();
    expect(verdict.recent?.gcAdjacentCount).toBe(0);
    expect(verdict.headline).not.toMatch(/GC/);
  });

  it("does not label the miss when non-GC frames also exceed budget", () => {
    const heavy = frames.map((p, i) => (i % 3 === 0 ? { ...p, frameMs: 40 } : p));
    const verdict = computeVerdict({ points: heavy, problems: [], gcEvents });
    const chip = verdict.budgets.find((b) => b.key === "p95Frame")!;
    expect(chip.passed).toBe(false);
    expect(chip.gcOwned).toBeFalsy();
  });
});

