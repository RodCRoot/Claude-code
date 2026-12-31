import { ActionForm, SubmitButton } from "@/components/forms";
import { Badge, Card, CardBody, CardHeader, Field, Input, Select, Textarea } from "@/components/ui";
import { db } from "@/db";
import { getOrg } from "@/lib/auth/viewer";
import { canOnAthlete, isStaff, type Viewer } from "@/lib/authz/policy";
import { listMovementScreens } from "@/lib/science/movement-screen";
import { SCREEN_MAX, SCREEN_TESTS } from "@/lib/science/movement-screen-score";
import { fmtDate, todayLocal } from "@/lib/time";
import { removeMovementScreenAction, saveMovementScreenAction } from "../../science/actions";

function Mark({ id, label }: { id: string; label: string }) {
  return (
    <Select id={id} name={id} required defaultValue="" aria-label={label} className="h-11">
      <option value="" disabled>
        Score
      </option>
      <option value="3">3, clean</option>
      <option value="2">2, compensates</option>
      <option value="1">1, cannot do it</option>
      <option value="0">0, pain</option>
    </Select>
  );
}

/** The screen from the first assessment, and how it has changed. Shown only with health access. */
export async function MovementScreenCard({ v, athleteId }: { v: Viewer; athleteId: string }) {
  const screens = await listMovementScreens(db, v, athleteId);
  const canWrite = isStaff(v) && (await canOnAthlete(db, v, athleteId, "health.write"));
  if (!screens.length && !canWrite) return null;
  const [last, before] = screens;
  const list = (names: string[]) => names.join(", ").toLowerCase();
  return (
    <Card id="movement-screen" className="lg:col-span-2">
      <CardHeader title="Movement screen" kicker="Visible only with health access" action={last ? <Badge variant="blue">{`${last.total} of ${SCREEN_MAX}`}</Badge> : undefined} />
      <CardBody className="space-y-4 text-sm">
        {last ? (
          <>
            <p>
              Last screened {fmtDate(last.screenedOn)}
              {last.by ? ` by ${last.by}` : ""}
              {before ? `. Time before: ${before.total} of ${SCREEN_MAX} on ${fmtDate(before.screenedOn)}.` : "."}
            </p>
            {last.pain.length ? <p className="font-semibold text-bad">Pain: {list(last.pain)}. Refer to a medical professional before loading these.</p> : null}
            {last.uneven.length ? <p>Left and right differ: {list(last.uneven)}.</p> : null}
            {last.low.length ? <p>Could not complete: {list(last.low)}.</p> : null}
            <ul className="grid gap-x-6 sm:grid-cols-2">
              {last.perTest.map((t) => (
                <li key={t.key} className="flex justify-between gap-3 border-b border-edge/70 py-1.5">
                  <span>{t.label}</span>
                  <span className="font-semibold tabular">
                    {t.score}
                    {t.left !== undefined ? <span className="ml-2 text-xs font-normal text-ink-3">{`left ${t.left}, right ${t.right}`}</span> : null}
                  </span>
                </li>
              ))}
            </ul>
            {last.note ? <p className="whitespace-pre-wrap">{last.note}</p> : null}
          </>
        ) : (
          <p className="text-ink-3">No screen recorded yet.</p>
        )}
        <p className="text-xs text-ink-3">A starting point for the coach, not a diagnosis and not a prediction of injury. Tests done on both sides count the lower side.</p>
        {canWrite ? (
          <details>
            <summary className="min-h-11 cursor-pointer py-2 font-semibold text-brand">Record a screen</summary>
            <ActionForm action={saveMovementScreenAction} className="space-y-3" resetOnSuccess>
              <input type="hidden" name="athleteId" value={athleteId} />
              <ul className="divide-y divide-edge">
                {SCREEN_TESTS.map((t) => (
                  <li key={t.key} className="grid items-center gap-2 py-2 sm:grid-cols-[1fr_2fr]">
                    <span className="font-medium">{t.label}</span>
                    <div>
                      <div className="grid grid-cols-2 gap-2">
                        {t.sides ? (
                          (["left", "right"] as const).map((side) => (
                            <div key={side}>
                              <span aria-hidden className="text-xs text-ink-3 capitalize">
                                {side}
                              </span>
                              <Mark id={`${t.key}_${side}`} label={`${t.label}, ${side}`} />
                            </div>
                          ))
                        ) : (
                          <Mark id={t.key} label={t.label} />
                        )}
                      </div>
                      {t.clearing ? (
                        <label className="mt-1 flex min-h-11 items-center gap-2">
                          <input type="checkbox" name={`${t.key}_pain`} className="size-5 accent-brand" />
                          {t.clearing}
                        </label>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
              <Field label="Date" htmlFor="ms-date" required>
                <Input id="ms-date" name="screenedOn" type="date" required defaultValue={todayLocal((await getOrg(v.orgId))?.timezone)} />
              </Field>
              <Field label="Note" htmlFor="ms-note">
                <Textarea id="ms-note" name="note" rows={2} maxLength={1000} />
              </Field>
              <SubmitButton>Save screen</SubmitButton>
            </ActionForm>
          </details>
        ) : null}
        {canWrite && last ? (
          <ActionForm action={removeMovementScreenAction}>
            <input type="hidden" name="id" value={last.id} />
            <SubmitButton variant="ghost" size="sm" confirm="Remove the latest screen? This cannot be undone.">
              Remove the latest screen
            </SubmitButton>
          </ActionForm>
        ) : null}
      </CardBody>
    </Card>
  );
}
