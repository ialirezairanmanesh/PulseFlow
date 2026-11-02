import { NextResponse } from "next/server";
import {
  isValidPackageName,
  startWatch,
  stopWatch,
  watchStatus,
} from "@/lib/server/watch-runner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Live tail: `GET /api/watch?cursor=<n>` returns the new lines since cursor. */
export async function GET(request: Request) {
  const raw = new URL(request.url).searchParams.get("cursor") ?? "0";
  const cursor = Number.parseInt(raw, 10);
  return NextResponse.json(watchStatus(Number.isFinite(cursor) ? cursor : 0));
}

/** Start the watchdog for a package. */
export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }

  const pkg = typeof body.package === "string" ? body.package.trim() : "";
  if (!isValidPackageName(pkg)) {
    return NextResponse.json(
      { error: "a valid Android package name is required" },
      { status: 400 },
    );
  }

  try {
    const state = startWatch({
      package: pkg,
      launch: body.launch === true,
      serial: typeof body.serial === "string" ? body.serial : undefined,
      intervalMs: typeof body.intervalMs === "number" ? body.intervalMs : undefined,
      detailEvery:
        typeof body.detailEvery === "number" ? body.detailEvery : undefined,
      warmupMs: typeof body.warmupMs === "number" ? body.warmupMs : undefined,
    });
    return NextResponse.json(state, { status: 201 });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "could not start watch" },
      { status: 409 },
    );
  }
}

/** Stop the running watchdog (SIGINT → it still prints its summary). */
export async function DELETE() {
  return NextResponse.json({ stopped: stopWatch() });
}
