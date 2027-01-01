"use client";

import { useEffect, useState } from "react";

/** Scan-to-check-in code. Swapped every two minutes, and right away when a sleeping tablet wakes up. */
export function DoorCode() {
  const [n, setN] = useState(0);
  useEffect(() => {
    const next = () => setN((x) => x + 1);
    const t = setInterval(next, 120_000);
    const wake = () => document.visibilityState === "visible" && next();
    document.addEventListener("visibilitychange", wake);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", wake);
    };
  }, []);
  return (
    <figure className="flex items-center gap-4 rounded-2xl border border-edge bg-surface p-4">
      {/* eslint-disable-next-line @next/next/no-img-element -- made per request, must never be cached or resized */}
      <img src={`/kiosk/code?n=${n}`} alt="QR code to check in with your own phone" width={160} height={160} className="size-40 shrink-0 rounded-lg bg-white" />
      <figcaption>
        <span className="block text-lg font-semibold">Check in on your phone</span>
        <span className="block text-ink-3">Point your camera at the code, then tap your name.</span>
      </figcaption>
    </figure>
  );
}
