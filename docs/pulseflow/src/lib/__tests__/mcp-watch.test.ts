import { describe, expect, it, vi } from "vitest";
import { createSessionState } from "@/lib/mcp/session-state";
import { findTool, type ToolContext, type ToolResult } from "@/lib/mcp/tools";
import type { WatchRuntime, WatchState } from "@/lib/watch-types";

const SUMMARY = {
  package: "com.example.app",
  serial: null,
  pid: 4242,
  durationMs: 120000,
  windowMs: 90000,
  warmupMs: 20000,
  samples: 60,
  startRssMb: 180,
  endRssMb: 420,
  peakRssMb: 431,
  growthMbPerMin: 160,
  bucketsDeltaMb: { "Native Heap": 190 },
  verdict: "growing",
  crashes: 0,
  nativeCrashes: 0,
  anrs: 0,
  lmkKills: 0,
  events: [],
  report: "/tmp/report.jsonl",
};

function state(overrides: Partial<WatchState> = {}): WatchState {
  return {
    running: false,
    package: "com.example.app",
    cursor: 0,
    lines: [],
    summary: null,
    exitCode: null,
    error: null,
    reportPath: "/tmp/report.jsonl",
    startedAt: 1,
    ...overrides,
  };
}

function ctxWith(runtime?: WatchRuntime): ToolContext {
  return {
    state: createSessionState(),
    snapshots: new Map(),
    send: () => {},
    waitFor: vi.fn().mockResolvedValue(null),
    writeFile: (name) => `/tmp/${name}`,
    log: () => {},
    watch: runtime,
  };
}

function parse(result: ToolResult): Record<string, unknown> {
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

describe("pulseflow_watch tools", () => {
  it("are registered", () => {
    for (const name of [
      "pulseflow_watch_start",
      "pulseflow_watch_status",
      "pulseflow_watch_stop",
      "pulseflow_watch_apps",
    ]) {
      expect(findTool(name)).toBeTruthy();
    }
  });

  it("lists the foreground app and installed packages", async () => {
    const runtime: WatchRuntime = {
      start: vi.fn(),
      status: vi.fn(),
      stop: vi.fn(),
      apps: vi.fn().mockResolvedValue({
        foreground: "com.example.app",
        apps: ["com.example.app", "com.other.app"],
      }),
    };
    const result = await findTool("pulseflow_watch_apps")!.handler(ctxWith(runtime), {});
    const body = parse(result);
    expect(body.foreground).toBe("com.example.app");
    expect(body.count).toBe(2);
    expect(String(body.hint)).toContain("pulseflow_watch_start");
  });

  it("starts on the foreground app when no package is given", async () => {
    const start = vi.fn().mockReturnValue(state({ running: true }));
    const runtime: WatchRuntime = {
      start,
      status: vi.fn().mockReturnValue(state({ running: true, lines: ["attached"] })),
      stop: vi.fn(),
      apps: vi.fn().mockResolvedValue({
        foreground: "com.example.app",
        apps: ["com.example.app"],
      }),
    };
    const result = await findTool("pulseflow_watch_start")!.handler(ctxWith(runtime), {});
    const body = parse(result);
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({ package: "com.example.app", launch: false }),
    );
    expect(body.ok).toBe(true);
    expect(body.package).toBe("com.example.app");
  });

  it("rejects start when there is no foreground app and no package", async () => {
    const runtime: WatchRuntime = {
      start: vi.fn(),
      status: vi.fn(),
      stop: vi.fn(),
      apps: vi.fn().mockResolvedValue({ foreground: null, apps: [] }),
    };
    const result = await findTool("pulseflow_watch_start")!.handler(ctxWith(runtime), {});
    expect(result.isError).toBe(true);
  });

  it("surfaces spawn errors raised by the runner", async () => {
    const runtime: WatchRuntime = {
      start: vi.fn(() => {
        throw new Error("pulseflow_watch.dart not found");
      }),
      status: vi.fn(),
      stop: vi.fn(),
      apps: vi.fn().mockResolvedValue({ foreground: null, apps: [] }),
    };
    const result = await findTool("pulseflow_watch_start")!.handler(ctxWith(runtime), {
      package: "com.example.app",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not found");
  });

  it("tails lines from the cursor and returns the verdict", async () => {
    const status = vi
      .fn()
      .mockReturnValue(state({ running: false, cursor: 7, lines: ["line 7"], summary: SUMMARY }));
    const runtime: WatchRuntime = {
      start: vi.fn(),
      status,
      stop: vi.fn(),
      apps: vi.fn(),
    };
    const result = await findTool("pulseflow_watch_status")!.handler(ctxWith(runtime), {
      cursor: 6,
    });
    expect(status).toHaveBeenCalledWith(6);
    const body = parse(result);
    expect(body.lines).toEqual(["line 7"]);
    expect(body.verdict).toBe("growing");
    expect(body.growthMbPerMin).toBe(160);
    expect(body.cursor).toBe(7);
  });

  it("waits for fresh output when waitMs is set", async () => {
    const status = vi
      .fn()
      .mockReturnValueOnce(state({ running: true, cursor: 3, lines: [] }))
      .mockReturnValue(state({ running: true, cursor: 4, lines: ["new line"] }));
    const runtime: WatchRuntime = {
      start: vi.fn(),
      status,
      stop: vi.fn(),
      apps: vi.fn(),
    };
    const result = await findTool("pulseflow_watch_status")!.handler(ctxWith(runtime), {
      cursor: 3,
      waitMs: 1000,
    });
    expect(parse(result).lines).toEqual(["new line"]);
    expect(status.mock.calls.length).toBeGreaterThan(1);
  });

  it("stops and waits for the final summary", async () => {
    const status = vi
      .fn()
      .mockReturnValueOnce(state({ running: true }))
      .mockReturnValue(state({ running: false, exitCode: 0, summary: SUMMARY }));
    const runtime: WatchRuntime = {
      start: vi.fn(),
      status,
      stop: vi.fn().mockReturnValue(true),
      apps: vi.fn(),
    };
    const result = await findTool("pulseflow_watch_stop")!.handler(ctxWith(runtime), {});
    const body = parse(result);
    expect(body.ok).toBe(true);
    expect(body.verdict).toBe("growing");
    expect(status.mock.calls.length).toBeGreaterThan(1);
  });

  it("reports when there is nothing to stop", async () => {
    const runtime: WatchRuntime = {
      start: vi.fn(),
      status: vi.fn().mockReturnValue(state()),
      stop: vi.fn().mockReturnValue(false),
      apps: vi.fn(),
    };
    const result = await findTool("pulseflow_watch_stop")!.handler(ctxWith(runtime), {});
    expect(parse(result).ok).toBe(false);
  });

  it("errors clearly when the runtime is missing", async () => {
    const result = await findTool("pulseflow_watch_status")!.handler(ctxWith(), {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("unavailable");
  });
});
