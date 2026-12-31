import { ActionForm, SubmitButton } from "@/components/forms";
import { InfoSection } from "@/components/profile/studio";
import { db } from "@/db";
import type { Viewer } from "@/lib/authz/policy";
import { athleteSkills } from "@/lib/people/skills";
import { fmt } from "@/lib/time";
import { signOffSkillAction } from "../actions";

/** What a coach has signed this athlete off on. Hidden until the gym has a checklist. */
export async function SkillsSection({ v, athleteId }: { v: Viewer; athleteId: string }) {
  const r = await athleteSkills(db, v, athleteId);
  if (!r?.skills.length) return null;
  const categories = [...new Set(r.skills.map((s) => s.category))];
  return (
    <InfoSection title={`Skills (${r.skills.filter((s) => s.awardedAt).length} of ${r.skills.length})`}>
      {categories.map((c) => (
        <div key={c} className="mb-2">
          {categories.length > 1 ? <h4 className="text-xs font-semibold text-ink-3">{c}</h4> : null}
          <ul className="divide-y divide-edge">
            {r.skills
              .filter((s) => s.category === c)
              .map((s) => (
                <li key={s.id} className="flex items-center justify-between gap-2 py-1.5">
                  <span className="min-w-0">
                    <span className={s.awardedAt ? "font-medium" : "text-ink-3"}>{s.name}</span>
                    <span className="block text-xs text-ink-3">{s.awardedAt ? `Signed off ${fmt(s.awardedAt, "MMM d, yyyy")}${s.by ? ` by ${s.by}` : ""}` : "Not yet"}</span>
                  </span>
                  {r.canSign ? (
                    <ActionForm action={signOffSkillAction}>
                      <input type="hidden" name="athleteId" value={athleteId} />
                      <input type="hidden" name="skillId" value={s.id} />
                      <input type="hidden" name="done" value={s.awardedAt ? "false" : "true"} />
                      <SubmitButton size="sm" variant={s.awardedAt ? "ghost" : "secondary"} pendingText="…">
                        {s.awardedAt ? "Undo" : "Sign off"}
                        <span className="sr-only"> {s.name}</span>
                      </SubmitButton>
                    </ActionForm>
                  ) : null}
                </li>
              ))}
          </ul>
        </div>
      ))}
    </InfoSection>
  );
}
