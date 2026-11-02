import { describe, expect, it } from "vitest";
import { parseWatchSummary, topBucketDelta } from "@/lib/watch-summary";

const SAMPLE = JSON.stringify({
  type: "sample",
  t: 1000,
  pid: 4242,
  rssMb: 180.5,
});

const SUMMARY = JSON.stringify({
  type: "summary",
  package: "com.example.app",
  serial: null,
  pid: 4242,
  durationMs: 120000,
  windowMs: 90000,
  warmupMs: 20000,
  samples: 60,
  startRssMb: 180.5,
  endRssMb: 420.25,
  peakRssMb: 431,
  growthMbPerMin: 159.8,
  bucketsDeltaMb: { "Native Heap": 190.5, Graphics: 41.25, "Java Heap": -2 },
  verdict: "growing",
  crashes: 1,
  nativeCrashes: 0,
  anrs: 0,
  lmkKills: 0,
  events: [
    { t: 1000, kind: "started", message: "pid 4242" },
    { t: 119000, kind: "crash", message: "FATAL EXCEPTION: main" },
  ],
  report: "/tmp/report.jsonl",
});

describe("parseWatchSummary", () => {
  it("reads the last summary line of a JSONL report", () => {
    const summary = parseWatchSummary(`${SAMPLE}\n${SUMMARY}\n`);
    expect(summary).not.toBeNull();
    expect(summary?.package).toBe("com.example.app");
    expect(summary?.verdict).toBe("growing");
    expect(summary?.endRssMb).toBeCloseTo(420.25);
    expect(summary?.growthMbPerMin).toBeCloseTo(159.8);
    expect(summary?.bucketsDeltaMb.Graphics).toBeCloseTo(41.25);
    expect(summary?.events).toHaveLength(2);
    expect(summary?.events[1].kind).toBe("crash");
  });

  it("returns null when the job never reached a summary", () => {
    expect(parseWatchSummary(`${SAMPLE}\n{"type":"event"}\n`)).toBeNull();
    expect(parseWatchSummary("")).toBeNull();
  });

  it("skips malformed summary lines", () => {
    const summary = parseWatchSummary(
      `${SUMMARY.replace('"growing"', "growing")}\n${SUMMARY}`,
    );
    expect(summary?.verdict).toBe("growing");
  });

  it("fills missing fields with safe defaults", () => {
    const summary = parseWatchSummary('{"type":"summary","package":"a.b"}');
    expect(summary).not.toBeNull();
    expect(summary?.samples).toBe(0);
    expect(summary?.startRssMb).toBeNull();
    expect(summary?.bucketsDeltaMb).toEqual({});
    expect(summary?.verdict).toBe("inconclusive");
    expect(summary?.events).toEqual([]);
  });
});

describe("topBucketDelta", () => {
  it("picks the bucket with the largest absolute change", () => {
    expect(
      topBucketDelta({ "Native Heap": 190.5, Graphics: 41.25, "Java Heap": -2 }),
    ).toEqual({ name: "Native Heap", delta: 190.5 });
    expect(topBucketDelta({ Code: -30, Graphics: 12 })).toEqual({
      name: "Code",
      delta: -30,
    });
  });

  it("returns null for an empty map", () => {
    expect(topBucketDelta({})).toBeNull();
  });
});
