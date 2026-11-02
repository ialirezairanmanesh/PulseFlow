/**
 * Shared shapes for the host-side watchdog.
 *
 * Kept free of Node APIs so the MCP tool registry can depend on them without
 * pulling `child_process` into browser builds or unit tests.
 */

export interface WatchState {
  running: boolean;
  package: string | null;
  cursor: number;
  lines: string[];
  summary: WatchSummaryJson | null;
  exitCode: number | null;
  error: string | null;
  reportPath: string | null;
  startedAt: number | null;
}

/** The JSONL summary line, as parsed by `@/lib/watch-summary`. */
export type WatchSummaryJson = import("@/lib/watch-summary").WatchSummary;

export interface StartWatchOptions {
  package: string;
  launch?: boolean;
  serial?: string;
  intervalMs?: number;
  detailEvery?: number;
  warmupMs?: number;
}

export interface AndroidApps {
  foreground: string | null;
  apps: string[];
}

/** What the MCP tools need; implemented by the Node runner. */
export interface WatchRuntime {
  start(options: StartWatchOptions): WatchState;
  status(cursor?: number): WatchState;
  stop(): boolean;
  apps(): Promise<AndroidApps>;
}
