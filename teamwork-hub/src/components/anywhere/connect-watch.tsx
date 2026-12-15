"use client";

import { startTransition, useActionState } from "react";
import { createPairingCodeAction } from "@/app/(app)/anywhere/devices/actions";
import { FormMessage, type ActionState } from "@/components/forms";
import { buttonClass } from "@/components/ui";

/**
 * Consent and pairing code for one athlete. The code comes back in the action result and lives
 * only in this component's state: it is shown once and is gone when the page is left.
 */
export function ConnectWatchForm({ athleteId, firstName, consentVersion, consentPoints, isSample, self, ttlMinutes }: { athleteId: string; firstName: string; consentVersion: string; consentPoints: readonly string[]; isSample: boolean; self: boolean; ttlMinutes: number }) {
  const [state, formAction, pending] = useActionState(createPairingCodeAction, {} as ActionState);
  const code = state.ok ? (state.data?.code as string | undefined) : undefined;
  const link = state.ok ? (state.data?.link as string | undefined) : undefined;
  const qr = state.ok ? (state.data?.qr as string | undefined) : undefined;
  const expiresAt = state.ok ? (state.data?.expiresAt as string | undefined) : undefined;
  return (
    <div className="space-y-4">
      <form
        aria-busy={pending}
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          startTransition(() => formAction(fd));
        }}
      >
        <input type="hidden" name="athleteId" value={athleteId} />
        <input type="hidden" name="consentVersion" value={consentVersion} />
        <section aria-labelledby="consent-title" className="rounded-md border border-edge bg-surface-2 p-3">
          <h3 id="consent-title" className="text-sm font-bold">
            What connecting means
            {isSample ? <span className="ml-2 rounded border border-dashed border-ink-3 px-1.5 py-0.5 text-xs font-semibold">Sample text</span> : null}
          </h3>
          {isSample ? <p className="mt-1 text-xs text-ink-2">This wording is a sample. The gym&apos;s own wording will replace it before families are asked to agree to it.</p> : null}
          <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm">
            {consentPoints.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-ink-3">Wording version: {consentVersion}</p>
        </section>
        <label className="flex min-h-11 items-start gap-2 text-sm font-semibold">
          <input type="checkbox" name="consent" required className="mt-1 h-5 w-5" />
          <span>{self ? "I have read this and I agree to connect my watch." : `I am ${firstName}'s parent or guardian. I have read this and I agree to connect ${firstName}'s watch.`}</span>
        </label>
        <button type="submit" disabled={pending} className={buttonClass("primary", "md", "h-11!")}>
          {pending ? "Making a code…" : code ? "Make a new code" : "Agree and get a pairing code"}
        </button>
        {state.error ? <FormMessage state={state} /> : null}
      </form>

      {code && link ? (
        <section aria-labelledby="code-title" aria-live="polite" className="rounded-md border-2 border-brand bg-brand/5 p-4">
          <h3 id="code-title" className="text-sm font-bold">
            Your pairing code
          </h3>
          <p data-testid="pairing-code" className="mt-1 break-all font-mono text-3xl font-bold tracking-widest tabular">
            {code}
          </p>
          <p className="mt-1 text-sm text-ink-2">
            Type it into the Teamwork app on the phone that is paired with the watch. It works once, for {ttlMinutes} minutes{expiresAt ? ` (until ${new Date(expiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })})` : ""}. It is shown only now: if you
            leave this page, make a new one.
          </p>
          <p className="mt-3 text-sm">
            On that phone already?{" "}
            <a href={link} data-testid="pairing-link" className="inline-flex min-h-11 items-center font-semibold text-brand underline">
              Open the Teamwork app with this code
            </a>
          </p>
          {qr ? (
            <figure className="mt-3">
              {/* A data: picture made on the server from the same link; nothing is fetched. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={qr} alt="QR code that opens the Teamwork app with this pairing code" width={176} height={176} className="rounded border border-edge bg-white p-1" />
              <figcaption className="mt-1 text-xs text-ink-3">Or point the phone&apos;s camera at this square.</figcaption>
            </figure>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
