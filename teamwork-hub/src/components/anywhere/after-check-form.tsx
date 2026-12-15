"use client";

import { useState } from "react";
import { saveAfterCheckAction } from "@/app/(app)/anywhere/calendar/actions";
import { HurtPicker, Question, ScalePick, SorenessSlider } from "@/components/checkins/parts";
import { ActionForm, SubmitButton } from "@/components/forms";
import { AFTER_CHECK } from "@/lib/anywhere/after-check-questions";
import { DISCLAIMER } from "@/lib/checkins/questions";

const input = "h-12 w-full rounded-md border border-edge bg-surface px-3 text-base text-ink focus:outline-2 focus:outline-offset-1 focus:outline-brand";
const area = "w-full rounded-md border border-edge bg-surface px-3 py-2 text-base text-ink focus:outline-2 focus:outline-offset-1 focus:outline-brand";
const choice =
  "flex min-h-12 cursor-pointer items-center justify-center rounded-lg border border-edge bg-surface px-2 text-center text-sm font-semibold hover:bg-surface-2 has-[:checked]:border-brand has-[:checked]:bg-brand/10 has-[:checked]:ring-2 has-[:checked]:ring-brand has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-brand";

export type AfterCheckFormProps = {
  eventId: string;
  date: string;
  /** Games and tournaments also ask how the athlete feels they played. */
  competition: boolean;
  /** May this person answer the hurt, soreness and tiredness questions? */
  showBody: boolean;
  /** Who the questions are about, when it is not the person answering ("Eli"). */
  about: string | null;
  defaults: {
    participated: "yes" | "cancelled" | "did_not_go" | null;
    minutes: number | null;
    rpe: number | null;
    wentWell: string | null;
    improve: string | null;
    played: number | null;
    coachNote: string | null;
    hurt: boolean | null;
    spot: { view: "front" | "back"; region: string; side: string; type: "ache" | "sharp"; level: number } | undefined;
    soreness: number | null;
    fatigue: number | null;
  };
  editing: boolean;
  /** Minutes a watch recorded for this event day, when the minutes box starts from them. Shown so nobody mistakes them for something a person typed. */
  watchMinutes?: number | null;
};

/**
 * The after-activity check. Wording comes from src/lib/anywhere/after-check-questions.ts.
 * Every scale starts with nothing picked: a question nobody touches is stored as unanswered.
 * "It was cancelled" and "I did not go" hide the rest, because nothing else is stored for them.
 */
export function AfterCheckForm(p: AfterCheckFormProps) {
  const d = p.defaults;
  const [took, setTook] = useState<"yes" | "cancelled" | "did_not_go" | null>(d.participated);
  const who = p.about;
  const q = (own: string, other: string) => (who ? other : own);
  return (
    <ActionForm action={saveAfterCheckAction} className="space-y-6">
      <input type="hidden" name="eventId" value={p.eventId} />
      <input type="hidden" name="occurrenceDate" value={p.date} />
      <Question title={q(AFTER_CHECK.participated.question, `Did ${who} take part?`)}>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {AFTER_CHECK.participated.options.map((o) => (
            <label key={o.value} className={choice}>
              <input type="radio" name="participated" value={o.value} checked={took === o.value} onChange={() => setTook(o.value)} required className="sr-only" />
              {who && o.value === "did_not_go" ? `${who} did not go` : o.label}
            </label>
          ))}
        </div>
      </Question>

      {took === "yes" ? (
        <>
          <div>
            <label htmlFor="ac-min" className="mb-1 block text-base font-semibold">
              {AFTER_CHECK.minutes.question}
            </label>
            <input id="ac-min" name="durationMinutes" type="number" inputMode="numeric" min={1} max={600} required defaultValue={d.minutes ?? undefined} aria-describedby="ac-min-hint" className={`${input} max-w-40`} />
            <p id="ac-min-hint" className="mt-1 text-sm text-ink-3">
              {AFTER_CHECK.minutes.hint}
              {p.watchMinutes != null ? (
                <span data-testid="watch-prefill" className="mt-1 block font-semibold text-ink">
                  Filled in from the watch: {p.watchMinutes} min. Change it if that is not right. What you save here is what counts.
                </span>
              ) : null}
            </p>
          </div>
          <Question title={q(AFTER_CHECK.effort.question, `How hard was it for ${who}?`)} hint={AFTER_CHECK.effort.hint}>
            <ScalePick name="rpe" options={[...AFTER_CHECK.effort.options]} defaultValue={d.rpe} cols="grid-cols-4 sm:grid-cols-6" />
          </Question>
          <div>
            <label htmlFor="ac-well" className="mb-1 block text-base font-semibold">
              {AFTER_CHECK.wentWell.question} <span className="text-sm font-normal text-ink-3">(optional)</span>
            </label>
            <textarea id="ac-well" name="wentWell" rows={2} maxLength={300} defaultValue={d.wentWell ?? ""} className={area} />
          </div>
          <div>
            <label htmlFor="ac-improve" className="mb-1 block text-base font-semibold">
              {q(AFTER_CHECK.improve.question, `What does ${who} want to get better at?`)} <span className="text-sm font-normal text-ink-3">(optional)</span>
            </label>
            <textarea id="ac-improve" name="improve" rows={2} maxLength={300} defaultValue={d.improve ?? ""} className={area} />
          </div>
          {p.competition ? (
            <Question title={q(AFTER_CHECK.played.question, `How does ${who} feel they played?`)} optional>
              <ScalePick name="playedRating" options={[...AFTER_CHECK.played.options]} defaultValue={d.played} />
            </Question>
          ) : null}
          {p.showBody ? (
            <>
              <HurtPicker question={AFTER_CHECK.hurt.question} phase="post" defaultHurt={d.hurt} defaultSpot={d.spot} askStarted={false} />
              <Question title={q(AFTER_CHECK.soreness.question, `How sore is ${who} right now?`)} optional>
                <SorenessSlider name="soreness" id="ac-soreness" defaultValue={d.soreness} />
              </Question>
              <Question title={q(AFTER_CHECK.fatigue.question, `How tired does ${who} feel?`)} optional>
                <ScalePick name="fatigue" options={[...AFTER_CHECK.fatigue.options]} defaultValue={d.fatigue} />
              </Question>
            </>
          ) : null}
        </>
      ) : null}

      {took === "cancelled" || took === "did_not_go" ? <p className="rounded-md bg-surface-2 px-3 py-2 text-sm text-ink-2">Nothing is added to the training load for this one, and no reminder is sent.</p> : null}

      {took ? (
        <div>
          <label htmlFor="ac-note" className="mb-1 block text-base font-semibold">
            {q(AFTER_CHECK.coachNote.question, "Anything the coach should know?")} <span className="text-sm font-normal text-ink-3">(optional)</span>
          </label>
          <textarea id="ac-note" name="coachNote" rows={2} maxLength={AFTER_CHECK.coachNote.max} defaultValue={d.coachNote ?? ""} className={area} />
        </div>
      ) : null}

      <SubmitButton size="lg" className="min-h-14 w-full text-lg" pendingText="Saving...">
        {p.editing ? "Update the answers" : "Send"}
      </SubmitButton>
      {p.showBody && took === "yes" ? <p className="text-xs text-ink-3">{DISCLAIMER}</p> : null}
    </ActionForm>
  );
}
