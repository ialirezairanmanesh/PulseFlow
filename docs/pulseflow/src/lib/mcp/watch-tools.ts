/**
 * MCP tools for the host-side watchdog (`pulseflow_watch`).
 *
 * These tools never talk to the Dart VM Service: they drive an ADB-only process
 * on the host, so they also work for release builds where no probes exist.
 */
import type { ToolContext, ToolDef, ToolResult } from "./tools";

function json(value: unknown): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  };
}

function text(value: string, isError = false): ToolResult {
  return { content: [{ type: "text", text: value }], isError };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function positive(args: Record<string, unknown>, key: string): number | undefined {
  const raw = args[key];
  const value = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function watchHint(running: boolean, hasSummary: boolean): string {
  if (running) {
    return "Call pulseflow_watch_status again with the returned cursor to tail new lines.";
  }
  if (hasSummary) {
    return "Stopped: read summary (verdict + bucketsDeltaMb) and events.";
  }
  return "Not watching. Use pulseflow_watch_start.";
}

export const WATCH_TOOLS: ToolDef[] = [
  {
    name: "pulseflow_watch_start",
    description:
      "Start a zero-overhead, host-side watchdog for an Android app (ADB only — no VM service, no in-app probes, works on release builds). Samples RSS/threads every 2s, memory buckets every 30s, and records crashes/ANRs/LMK kills from logcat. Omit `package` to watch whatever app is currently in the foreground. Then poll pulseflow_watch_status with the returned cursor.",
    inputSchema: {
      type: "object",
      properties: {
        package: {
          type: "string",
          description: "Android package name, e.g. com.example.myapp. Defaults to the foreground app.",
        },
        launch: {
          type: "boolean",
          description: "Launch the app first so the watch starts from cold start.",
        },
        serial: { type: "string", description: "ADB serial when multiple devices are connected." },
        intervalMs: { type: "number", description: "Light sample cadence in ms (default 2000, min 500)." },
        detailEvery: {
          type: "number",
          description: "Attach `dumpsys meminfo` every N samples (default 15 = 30s; 0 disables).",
        },
        warmupMs: {
          type: "number",
          description: "Cold-start window dropped from the trend (default 20000).",
        },
      },
      additionalProperties: false,
    },
    handler: async (ctx: ToolContext, args): Promise<ToolResult> => {
      const runtime = ctx.watch;
      if (!runtime) return text("Watch tools are unavailable in this server.", true);

      let pkg = typeof args.package === "string" ? args.package.trim() : "";
      if (!pkg) {
        const { foreground } = await runtime.apps();
        if (!foreground) {
          return text(
            "No package given and no foreground app detected. Call pulseflow_watch_apps, or pass `package`.",
            true,
          );
        }
        pkg = foreground;
      }

      try {
        runtime.start({
          package: pkg,
          launch: args.launch === true,
          serial: typeof args.serial === "string" ? args.serial : undefined,
          intervalMs: positive(args, "intervalMs"),
          detailEvery: positive(args, "detailEvery") ?? (args.detailEvery === 0 ? 0 : undefined),
          warmupMs: positive(args, "warmupMs"),
        });
        // `dart run` needs a moment to compile; surface spawn errors early.
        await sleep(400);
        const after = runtime.status(0);
        if (after.error) return text(after.error, true);
        return json({
          ok: true,
          package: after.package ?? pkg,
          running: after.running,
          reportPath: after.reportPath,
          next: "pulseflow_watch_status { waitMs: 5000 }",
        });
      } catch (error) {
        return text(error instanceof Error ? error.message : String(error), true);
      }
    },
  },
  {
    name: "pulseflow_watch_status",
    description:
      "Tail the running watchdog. Returns new output lines since `cursor`, whether it is still running, and — once stopped — the session summary (verdict, RSS start→end, peak, MB/min trend, per-bucket deltas, crash/ANR/LMK counts). Use waitMs to block until fresh output arrives (max 20s) instead of polling in a tight loop.",
    inputSchema: {
      type: "object",
      properties: {
        cursor: {
          type: "number",
          description: "Cursor from the previous response (default 0 = every buffered line).",
        },
        waitMs: {
          type: "number",
          description: "Wait up to this many ms for new lines while the watch is running (max 20000).",
        },
      },
      additionalProperties: false,
    },
    handler: async (ctx: ToolContext, args): Promise<ToolResult> => {
      const runtime = ctx.watch;
      if (!runtime) return text("Watch tools are unavailable in this server.", true);

      const cursor = positive(args, "cursor") ?? 0;
      const waitMs = Math.min(positive(args, "waitMs") ?? 0, 20000);
      const deadline = Date.now() + waitMs;
      let state = runtime.status(cursor);
      while (
        waitMs > 0 &&
        state.running &&
        state.lines.length === 0 &&
        Date.now() < deadline
      ) {
        await sleep(250);
        state = runtime.status(cursor);
      }

      return json({
        ...state,
        verdict: state.summary?.verdict ?? null,
        growthMbPerMin: state.summary?.growthMbPerMin ?? null,
        next: watchHint(state.running, state.summary != null),
      });
    },
  },
  {
    name: "pulseflow_watch_stop",
    description:
      "Stop the watchdog (SIGINT) and return the final summary: verdict, RSS start→end, peak, MB/min trend, memory-bucket deltas and recorded crash/ANR/LMK events. The JSONL report path is included for later inspection.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async (ctx: ToolContext): Promise<ToolResult> => {
      const runtime = ctx.watch;
      if (!runtime) return text("Watch tools are unavailable in this server.", true);

      const stopped = runtime.stop();
      if (!stopped) {
        return json({ ok: false, message: "No watch is running.", ...runtime.status(0) });
      }
      const deadline = Date.now() + 10000;
      let state = runtime.status(0);
      while (state.running && Date.now() < deadline) {
        await sleep(200);
        state = runtime.status(0);
      }
      return json({
        ok: true,
        ...state,
        verdict: state.summary?.verdict ?? null,
        next: watchHint(state.running, state.summary != null),
      });
    },
  },
  {
    name: "pulseflow_watch_apps",
    description:
      "List the Android app currently in the foreground plus installed third-party packages, so you know what pulseflow_watch_start can target.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async (ctx: ToolContext): Promise<ToolResult> => {
      const runtime = ctx.watch;
      if (!runtime) return text("Watch tools are unavailable in this server.", true);
      const { foreground, apps } = await runtime.apps();
      return json({
        foreground,
        count: apps.length,
        apps: apps.slice(0, 120),
        hint: foreground
          ? `pulseflow_watch_start { package: "${foreground}" }`
          : "No foreground app — pass a package explicitly.",
      });
    },
  },
];
