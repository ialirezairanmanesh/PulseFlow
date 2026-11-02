import type { Metadata } from "next";
import Link from "next/link";
import { WatchPanel } from "@/components/watch-panel";

export const metadata: Metadata = {
  title: "Watch · PulseFlow",
  description:
    "Zero-overhead, host-side watchdog for an Android app: memory growth, crashes and LMK kills without touching the app.",
};

export default function WatchPage() {
  return (
    <div className="relative min-h-screen overflow-hidden">
      <div className="pointer-events-none absolute inset-0 atmosphere" aria-hidden />
      <div className="pointer-events-none absolute inset-0 grain" aria-hidden />

      <header className="relative z-10 mx-auto flex max-w-6xl items-center justify-between px-5 py-5 md:px-8">
        <Link href="/" className="flex items-center gap-3">
          <span className="pulse-orb" />
          <span className="font-[family-name:var(--font-display)] text-xl tracking-tight text-[var(--ink)] md:text-2xl">
            PulseFlow
          </span>
        </Link>
        <span className="text-xs uppercase tracking-[0.14em] text-[var(--ink-faint)]">
          host-side · adb only
        </span>
      </header>

      <main className="relative z-10 mx-auto max-w-6xl px-5 pb-16 md:px-8">
        <WatchPanel />
      </main>
    </div>
  );
}
