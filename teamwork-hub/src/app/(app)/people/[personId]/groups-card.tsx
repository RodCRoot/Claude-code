import { ActionForm, SubmitButton } from "@/components/forms";
import { Card, CardBody, CardHeader, Select } from "@/components/ui";
import { db } from "@/db";
import type { Viewer } from "@/lib/authz/policy";
import { coachOptions, directCoaches, listGroups } from "@/lib/people/groups";
import { bulkPeopleAction } from "../actions";

/** Which groups an athlete trains in and who coaches them: what decides which coaches can open this page. */
export async function GroupsAndCoachesCard({ v, personId, athleteId, inGroups }: { v: Viewer; personId: string; athleteId: string; inGroups: { id: string; name: string }[] }) {
  const [groups, coaches, direct] = await Promise.all([listGroups(db, v), coachOptions(db, v.orgId), directCoaches(db, v, athleteId)]);
  const viaGroup = groups.filter((g) => inGroups.some((x) => x.id === g.id) && g.coaches.length);
  const free = groups.filter((g) => g.active && !inGroups.some((x) => x.id === g.id));
  const freeCoaches = coaches.filter((c) => !direct.some((d) => d.id === c.id));
  return (
    <Card id="groups">
      <CardHeader title="Groups and coaches" />
      <CardBody className="grid gap-5 sm:grid-cols-2">
        <Side title="Groups" field="groupId" add="group" remove="ungroup" personId={personId} have={inGroups} options={free} empty="Not in a group." />
        <div>
          <Side title="Coaches" field="coachUserId" add="coach" remove="uncoach" personId={personId} have={direct} options={freeCoaches} empty="No coach of their own." />
          {viaGroup.map((g) => (
            <p key={g.id} className="mt-2 text-sm text-ink-3">
              {g.coaches.join(", ")} through {g.name}
            </p>
          ))}
        </div>
      </CardBody>
    </Card>
  );
}

function Side({ title, field, add, remove, personId, have, options, empty }: { title: string; field: string; add: string; remove: string; personId: string; have: { id: string; name: string }[]; options: { id: string; name: string }[]; empty: string }) {
  return (
    <div>
      <h3 className="mb-2 text-sm font-semibold">{title}</h3>
      {have.length === 0 ? <p className="text-sm text-ink-3">{empty}</p> : null}
      <ul className="divide-y divide-edge">
        {have.map((x) => (
          <li key={x.id} className="flex items-center justify-between gap-2 py-1.5 text-sm">
            {x.name}
            <ActionForm action={bulkPeopleAction}>
              <input type="hidden" name="personId" value={personId} />
              <input type="hidden" name="do" value={remove} />
              <input type="hidden" name={field} value={x.id} />
              <SubmitButton size="sm" variant="secondary" pendingText="Removing…">
                Remove<span className="sr-only"> {x.name}</span>
              </SubmitButton>
            </ActionForm>
          </li>
        ))}
      </ul>
      {options.length ? (
        <ActionForm action={bulkPeopleAction} resetOnSuccess className="mt-2">
          <input type="hidden" name="personId" value={personId} />
          <input type="hidden" name="do" value={add} />
          <div className="flex gap-2">
            <Select name={field} required defaultValue="" aria-label={`Add to ${title.toLowerCase()}`}>
              <option value="" disabled>
                Choose
              </option>
              {options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </Select>
            <SubmitButton variant="secondary" pendingText="Adding…">
              Add
            </SubmitButton>
          </div>
        </ActionForm>
      ) : null}
    </div>
  );
}
