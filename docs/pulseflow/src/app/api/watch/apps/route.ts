import { NextResponse } from "next/server";
import { listAndroidApps } from "@/lib/server/watch-runner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Installed third-party packages + the app currently in the foreground. */
export async function GET() {
  const { foreground, apps } = await listAndroidApps();
  return NextResponse.json({ foreground, apps });
}
