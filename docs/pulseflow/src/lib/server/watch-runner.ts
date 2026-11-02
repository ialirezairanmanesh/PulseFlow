import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  type StartWatchOptions,
  type WatchState,
} from "@/lib/watch-types";
import { parseWatchSummary, type WatchSummary } from "@/lib/watch-summary";

export type { StartWatchOptions, WatchState } from "@/lib/watch-types";

/**
 * Server-side owner of the one `pulseflow_watch` process.
 *
 * The watchdog itself lives in `pulseflow_bridge/bin/pulseflow_watch.dart` and
 * runs on the host over ADB: no VM service, no in-app probes. This module only
 * spawns it, buffers its output for the dashboard and reads the final summary.
 */

const execFileAsync = promisify(execFile);
const MAX_LINES = 3000;

interface WatchJob {
  package: string;
  child: ChildProcess;
  reportPath: string;
  startedAt: number;
  running: boolean;
  exitCode: number | null;
  error: string | null;
  /** Number of lines dropped from the front of `lines`. */
  base: number;
  lines: string[];
  summary: WatchSummary | null;
}

type WatchGlobal = typeof globalThis & { __pulseflowWatch?: WatchJob };
const watchGlobal = globalThis as WatchGlobal;

const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/;

export function isValidPackageName(value: string): boolean {
  return PACKAGE_RE.test(value);
}

function adbBin(): string {
  return process.env.ADB || "adb";
}

function dartBin(): string {
  return process.env.DART || "dart";
}

/** `pulseflow_bridge/` — env override, else relative to this dashboard. */
export function bridgeDir(): string {
  const fromEnv = process.env.PULSEFLOW_BRIDGE;
  if (fromEnv) return path.resolve(fromEnv);
  const candidates = [
    path.resolve(process.cwd(), "../../pulseflow_bridge"),
    path.resolve(process.cwd(), "../pulseflow_bridge"),
    path.resolve(process.cwd(), "pulseflow_bridge"),
  ];
  return (
    candidates.find((dir) =>
      existsSync(path.join(dir, "bin", "pulseflow_watch.dart")),
    ) ?? candidates[0]
  );
}

function reportDir(): string {
  const fromEnv = process.env.PULSEFLOW_WATCH_DIR;
  if (fromEnv) return path.resolve(fromEnv);
  return path.resolve(process.cwd(), ".data", "watch");
}

function readSummary(file: string): WatchSummary | null {
  try {
    return parseWatchSummary(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function startWatch(options: StartWatchOptions): WatchState {
  const existing = watchGlobal.__pulseflowWatch;
  if (existing?.running) {
    throw new Error(`already watching ${existing.package}`);
  }
  if (!isValidPackageName(options.package)) {
    throw new Error("invalid Android package name");
  }
  const binary = path.join(bridgeDir(), "bin", "pulseflow_watch.dart");
  if (!existsSync(binary)) {
    throw new Error(
      `pulseflow_watch.dart not found in ${bridgeDir()} — set PULSEFLOW_BRIDGE=/path/to/pulseflow_bridge`,
    );
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const reportPath = path.join(
    reportDir(),
    `${options.package}-${stamp}.jsonl`,
  );
  mkdirSync(path.dirname(reportPath), { recursive: true });

  const args = [
    "run",
    "bin/pulseflow_watch.dart",
    "--package",
    options.package,
    "--out",
    reportPath,
  ];
  if (options.launch) args.push("--launch");
  if (options.serial) args.push("--serial", options.serial);
  if (options.intervalMs) args.push("--interval-ms", String(options.intervalMs));
  if (options.detailEvery != null) {
    args.push("--detail-every", String(options.detailEvery));
  }
  if (options.warmupMs != null) args.push("--warmup-ms", String(options.warmupMs));

  const child = spawn(dartBin(), args, {
    cwd: bridgeDir(),
    stdio: ["ignore", "pipe", "pipe"],
  });

  const job: WatchJob = {
    package: options.package,
    child,
    reportPath,
    startedAt: Date.now(),
    running: true,
    exitCode: null,
    error: null,
    base: 0,
    lines: [],
    summary: null,
  };
  watchGlobal.__pulseflowWatch = job;

  const push = (chunk: Buffer | string) => {
    for (const line of chunk.toString().split(/\r?\n/)) {
      if (!line.trim()) continue;
      job.lines.push(line);
      if (job.lines.length > MAX_LINES) {
        job.lines.shift();
        job.base += 1;
      }
    }
  };
  child.stdout?.on("data", push);
  child.stderr?.on("data", push);

  child.on("error", (error) => {
    job.error = error.message;
    job.running = false;
  });
  child.on("close", (code) => {
    job.running = false;
    job.exitCode = code;
    job.summary = readSummary(job.reportPath);
  });

  return watchStatus(0);
}

export function watchStatus(cursor = 0): WatchState {
  const job = watchGlobal.__pulseflowWatch;
  if (!job) {
    return {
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
  }
  const end = job.base + job.lines.length;
  const from = Math.max(cursor, job.base);
  return {
    running: job.running,
    package: job.package,
    cursor: end,
    lines: job.lines.slice(from - job.base),
    summary: job.summary,
    exitCode: job.exitCode,
    error: job.error,
    reportPath: job.reportPath,
    startedAt: job.startedAt,
  };
}

export function stopWatch(): boolean {
  const job = watchGlobal.__pulseflowWatch;
  if (!job?.running) return false;
  job.child.kill("SIGINT");
  return true;
}

async function adb(args: string[], timeout = 8000): Promise<string> {
  try {
    const { stdout } = await execFileAsync(adbBin(), args, {
      timeout,
      maxBuffer: 8 * 1024 * 1024,
    });
    return stdout;
  } catch {
    return "";
  }
}

/** Foreground + installed third-party packages, for the package picker. */
export async function listAndroidApps(): Promise<{
  foreground: string | null;
  apps: string[];
}> {
  const [resumed, packages] = await Promise.all([
    adb(["shell", "dumpsys", "activity", "activities"]),
    adb(["shell", "pm", "list", "packages", "-3"]),
  ]);

  const match = resumed
    .split("\n")
    .find((line) =>
      /mResumedActivity|topResumedActivity/.test(line),
    )
    ?.match(/([A-Za-z0-9_]+\.[A-Za-z0-9_.]+)\/[A-Za-z0-9_.$]+/);

  const apps = packages
    .split("\n")
    .map((line) => line.trim().replace(/^package:/, ""))
    .filter((line) => line.length > 0)
    .sort();

  return { foreground: match?.[1] ?? null, apps };
}
