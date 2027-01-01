"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ActionForm, SubmitButton } from "@/components/forms";
import { cancelReaderPaymentAction } from "@/app/(app)/billing/actions";

export type ReaderStatusData = {
  attemptId: string;
  state: "waiting" | "paid" | "declined" | "cancelled" | "failed";
  message: string;
  slow: boolean;
};

const TONE: Record<ReaderStatusData["state"], string> = {
  waiting: "border-brand bg-surface-2",
  paid: "border-ok bg-surface-2",
  declined: "border-bad bg-surface-2",
  cancelled: "border-edge bg-surface-2",
  failed: "border-bad bg-surface-2",
};
const TITLE: Record<ReaderStatusData["state"], string> = {
  waiting: "Waiting for the reader",
  paid: "Card payment confirmed",
  declined: "Card declined",
  cancelled: "Card reader payment cancelled",
  failed: "Card reader payment did not complete",
};

/**
 * The "waiting for the reader" panel. It only READS the payment's state from the server every couple of
 * seconds; the state itself changes only when Stripe's verified event arrives (or the desk cancels).
 * Nothing the browser does here can mark a bill paid.
 */
export function ReaderStatus({ initial }: { initial: ReaderStatusData }) {
  const router = useRouter();
  const [s, setS] = useState(initial);
  const [offline, setOffline] = useState(false);
  // A new payment (or fresh server data) replaces what polling had: adjust during render, not in an effect.
  const [seen, setSeen] = useState(initial);
  if (seen !== initial) {
    setSeen(initial);
    setS(initial);
  }

  useEffect(() => {
    if (s.state !== "waiting") return;
    let stop = false;
    const tick = async () => {
      try {
        const res = await fetch(`/api/billing/terminal/${s.attemptId}`, { cache: "no-store" });
        if (!res.ok) throw new Error(String(res.status));
        const next = (await res.json()) as ReaderStatusData;
        if (stop) return;
        setOffline(false);
        setS(next);
        // The bill, its payments and the receipt link on the page come from the server: reload them once it is settled.
        if (next.state !== "waiting") router.refresh();
      } catch {
        if (!stop) setOffline(true);
      }
    };
    const id = setInterval(tick, 2000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [s.state, s.attemptId, router]);

  return (
    <div className={`space-y-2 rounded-md border p-3 ${TONE[s.state]}`} data-testid="reader-status" data-state={s.state}>
      <p className="text-sm font-bold">{TITLE[s.state]}</p>
      <p className="text-sm" role="status" aria-live="polite">
        {s.message}
      </p>
      {s.state === "waiting" && s.slow ? <p className="text-sm text-ink-2">This has been waiting for a while. If the customer has walked away, cancel it so the reader is free.</p> : null}
      {offline ? <p className="text-xs text-ink-2">This page could not check the payment just now. It keeps trying; the payment itself is not affected.</p> : null}
      {s.state === "waiting" ? (
        <ActionForm action={cancelReaderPaymentAction}>
          <input type="hidden" name="attemptId" value={s.attemptId} />
          <SubmitButton variant="secondary" className="min-h-11" pendingText="Cancelling…">
            Cancel on the reader
          </SubmitButton>
        </ActionForm>
      ) : null}
    </div>
  );
}
