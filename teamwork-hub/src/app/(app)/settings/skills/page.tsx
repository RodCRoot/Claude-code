import { ActionForm, SubmitButton } from "@/components/forms";
import { SettingsTabs } from "@/components/settings-tabs";
import { Badge, Card, CardBody, CardHeader, EmptyState, Field, Input, PageHeader } from "@/components/ui";
import { db } from "@/db";
import { requireCap } from "@/lib/auth/viewer";
import { listSkills } from "@/lib/people/skills";
import { archiveSkillAction, saveSkillAction } from "../actions";

export const metadata = { title: "Skills" };

type Skill = Awaited<ReturnType<typeof listSkills>>[number];

function Fields({ s }: { s?: Skill }) {
  const p = s?.id ?? "new";
  return (
    <>
      <Field label="Name" htmlFor={`sk-${p}-name`} required>
        <Input id={`sk-${p}-name`} name="name" defaultValue={s?.name} required maxLength={80} />
      </Field>
      <Field label="Heading" htmlFor={`sk-${p}-cat`}>
        <Input id={`sk-${p}-cat`} name="category" defaultValue={s?.category} maxLength={40} placeholder="Lifting" />
      </Field>
      <Field label="Order" htmlFor={`sk-${p}-order`}>
        <Input id={`sk-${p}-order`} name="sortOrder" type="number" min={0} max={999} defaultValue={s?.sortOrder ?? 0} />
      </Field>
    </>
  );
}

export default async function SkillsPage() {
  const v = await requireCap("settings.manage");
  const skills = await listSkills(db, v);
  return (
    <>
      <PageHeader kicker="Settings" title="Skills" description="The checklist coaches sign athletes off on, from each athlete's profile. Families can see it." />
      <SettingsTabs current="skills" />
      <div className="grid gap-5 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader title="Checklist" />
          <CardBody>
            {skills.length === 0 ? <EmptyState title="No skills yet">Add the first one, for example Hang clean.</EmptyState> : null}
            <ul className="divide-y divide-edge">
              {skills.map((s) => (
                <li key={s.id} className="py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                    <span>
                      <span className="font-semibold">{s.name}</span> {s.archivedAt ? <Badge>archived</Badge> : null}
                      <span className="block text-ink-3">
                        {s.category} · {s.athletes} signed off
                      </span>
                    </span>
                    <ActionForm action={archiveSkillAction}>
                      <input type="hidden" name="id" value={s.id} />
                      <input type="hidden" name="archive" value={s.archivedAt ? "false" : "true"} />
                      <SubmitButton size="sm" variant="secondary" pendingText="Saving…">
                        {s.archivedAt ? "Restore" : "Archive"}
                        <span className="sr-only"> {s.name}</span>
                      </SubmitButton>
                    </ActionForm>
                  </div>
                  {s.archivedAt ? null : (
                    <details>
                      <summary className="min-h-9 cursor-pointer py-1 text-sm font-medium text-brand">
                        Edit<span className="sr-only"> {s.name}</span>
                      </summary>
                      <ActionForm action={saveSkillAction} className="mt-2 grid items-end gap-3 sm:grid-cols-4">
                        <input type="hidden" name="id" value={s.id} />
                        <Fields s={s} />
                        <SubmitButton pendingText="Saving…">Save</SubmitButton>
                      </ActionForm>
                    </details>
                  )}
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="Add a skill" />
          <CardBody>
            <ActionForm action={saveSkillAction} resetOnSuccess className="space-y-3">
              <Fields />
              <SubmitButton pendingText="Adding…">Add skill</SubmitButton>
            </ActionForm>
          </CardBody>
        </Card>
      </div>
    </>
  );
}
