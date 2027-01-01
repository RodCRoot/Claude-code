import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Pager } from "@/components/pager";
import { PeopleTabs } from "@/components/people-tabs";
import { PersonPicker } from "@/components/person-lookup";
import { Badge, Card, CardBody, CardHeader, Field, PageHeader, Select } from "@/components/ui";
import { db } from "@/db";
import { requireCap } from "@/lib/auth/viewer";
import { coachOptions, getGroup } from "@/lib/people/groups";
import { PAGE_SIZE } from "@/lib/people/queries";
import { bulkPeopleAction, groupActiveAction, groupCoachAction, saveGroupAction } from "../../actions";
import { GroupFields } from "../fields";

export const metadata = { title: "Group" };

export default async function GroupPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ page?: string }> }) {
  const v = await requireCap("people.manage");
  const { id } = await params;
  const d = await getGroup(db, v, id, Math.floor(Number((await searchParams).page ?? 1)) || 1);
  if (!d) notFound();
  const free = (await coachOptions(db, v.orgId)).filter((c) => !d.coaches.some((x) => x.id === c.id));
  const { group } = d;
  return (
    <>
      <PageHeader kicker="Group" title={group.name} actions={group.active ? null : <Badge>archived</Badge>} />
      <PeopleTabs current="groups" showRequests />
      <div className="grid gap-5 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader title={`Athletes (${d.total})`} />
          <CardBody>
            {group.active ? (
              <ActionForm action={bulkPeopleAction} resetOnSuccess className="mb-4">
                <input type="hidden" name="do" value="group" />
                <input type="hidden" name="groupId" value={group.id} />
                <Field label="Add athletes" htmlFor="g-add">
                  <PersonPicker id="g-add" name="athleteId" kind="athletes" multiple required />
                </Field>
                <SubmitButton className="mt-2" pendingText="Adding…">
                  Add to group
                </SubmitButton>
              </ActionForm>
            ) : null}
            {d.total === 0 ? <p className="text-sm text-ink-3">Nobody yet.</p> : null}
            <ul className="divide-y divide-edge">
              {d.members.map((m) => (
                <li key={m.athleteId} className="flex items-center justify-between gap-3 py-2 text-sm">
                  <span>
                    <Link href={`/people/${m.personId}`} className="inline-flex min-h-6 items-center font-semibold hover:underline">
                      {m.firstName} {m.lastName}
                    </Link>
                    <span className="ml-2 text-ink-3">{[m.level, m.active ? null : "inactive"].filter(Boolean).join(" · ")}</span>
                  </span>
                  <ActionForm action={bulkPeopleAction}>
                    <input type="hidden" name="do" value="ungroup" />
                    <input type="hidden" name="groupId" value={group.id} />
                    <input type="hidden" name="personId" value={m.personId} />
                    <SubmitButton size="sm" variant="secondary" pendingText="Removing…">
                      Remove<span className="sr-only"> {m.firstName} {m.lastName}</span>
                    </SubmitButton>
                  </ActionForm>
                </li>
              ))}
            </ul>
          </CardBody>
          <Pager href={`/people/groups/${group.id}`} noun="athletes" p={{ page: d.page, pages: d.pages, total: d.total, first: (d.page - 1) * PAGE_SIZE + 1, last: Math.min(d.total, d.page * PAGE_SIZE) }} />
        </Card>
        <div className="space-y-5">
          <Card>
            <CardHeader title="Coaches" />
            <CardBody>
              {d.coaches.length === 0 ? <p className="text-sm text-ink-3">No coach yet.</p> : null}
              <ul className="divide-y divide-edge">
                {d.coaches.map((c) => (
                  <li key={c.id} className="flex items-center justify-between gap-2 py-1.5 text-sm">
                    {c.name}
                    <ActionForm action={groupCoachAction}>
                      <input type="hidden" name="groupId" value={group.id} />
                      <input type="hidden" name="coachUserId" value={c.id} />
                      <input type="hidden" name="op" value="remove" />
                      <SubmitButton size="sm" variant="secondary" pendingText="Removing…">
                        Remove<span className="sr-only"> {c.name}</span>
                      </SubmitButton>
                    </ActionForm>
                  </li>
                ))}
              </ul>
              {group.active && free.length ? (
                <ActionForm action={groupCoachAction} resetOnSuccess className="mt-3">
                  <input type="hidden" name="groupId" value={group.id} />
                  <div className="flex gap-2">
                    <Select name="coachUserId" required defaultValue="" aria-label="Coach to add">
                      <option value="" disabled>
                        Choose a coach
                      </option>
                      {free.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </Select>
                    <SubmitButton variant="secondary" pendingText="Adding…">
                      Add
                    </SubmitButton>
                  </div>
                </ActionForm>
              ) : null}
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Details" />
            <CardBody>
              <ActionForm action={saveGroupAction} className="space-y-3">
                <input type="hidden" name="groupId" value={group.id} />
                <GroupFields g={group} />
                <SubmitButton size="sm">Save</SubmitButton>
              </ActionForm>
              <ActionForm action={groupActiveAction} className="mt-4 border-t border-edge pt-4">
                <input type="hidden" name="groupId" value={group.id} />
                <input type="hidden" name="active" value={group.active ? "0" : "1"} />
                {group.active ? (
                  <SubmitButton size="sm" variant="secondary" pendingText="Archiving…" confirm="Archive this group? Its coaches stop seeing athletes they only had through it. Members and history stay.">
                    Archive group
                  </SubmitButton>
                ) : (
                  <SubmitButton size="sm" variant="secondary" pendingText="Restoring…">
                    Bring back
                  </SubmitButton>
                )}
              </ActionForm>
            </CardBody>
          </Card>
        </div>
      </div>
    </>
  );
}
