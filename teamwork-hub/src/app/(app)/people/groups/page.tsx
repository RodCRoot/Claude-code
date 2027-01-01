import Link from "next/link";
import { ActionForm, SubmitButton } from "@/components/forms";
import { PeopleTabs } from "@/components/people-tabs";
import { Badge, Card, CardBody, CardHeader, EmptyState, PageHeader } from "@/components/ui";
import { db } from "@/db";
import { requireCap } from "@/lib/auth/viewer";
import { GROUP_KINDS, listGroups } from "@/lib/people/groups";
import { searchPeople } from "@/lib/people/queries";
import { saveGroupAction } from "../actions";
import { GroupFields } from "./fields";

export const metadata = { title: "Groups & coaches" };

export default async function GroupsPage() {
  const v = await requireCap("people.manage");
  const [groups, uncoached] = await Promise.all([listGroups(db, v), searchPeople(db, v, { kind: "athletes", coach: "none" })]);
  return (
    <>
      <PageHeader kicker="People" title="Groups & coaches" description="A coach sees only the athletes given to them here or on a profile. Programs, forms and messages can go to a whole group." />
      <PeopleTabs current="groups" showRequests />
      {uncoached.total ? (
        <p className="mb-4 text-sm">
          <Link href="/people?kind=athletes&coach=none" className="font-semibold text-brand underline">
            {uncoached.total.toLocaleString("en-US")} active {uncoached.total === 1 ? "athlete has" : "athletes have"} no coach
          </Link>
          , so no coach can open {uncoached.total === 1 ? "their profile" : "their profiles"}.
        </p>
      ) : null}
      <div className="grid gap-5 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader title="Groups" />
          <CardBody>
            {groups.length === 0 ? (
              <EmptyState title="No groups yet">Create the first one, then add athletes and a coach.</EmptyState>
            ) : (
              <ul className="divide-y divide-edge">
                {groups.map((g) => (
                  <li key={g.id}>
                    <Link href={`/people/groups/${g.id}`} className="flex min-h-14 flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2.5 hover:bg-surface-2">
                      <span>
                        <span className="font-semibold">{g.name}</span> {g.active ? null : <Badge>archived</Badge>}
                        <span className="block text-sm text-ink-3">{[GROUP_KINDS.find((k) => k.value === g.kind)?.label, g.sport, g.coaches.length ? g.coaches.join(", ") : "no coach"].filter(Boolean).join(" · ")}</span>
                      </span>
                      <span className="text-sm text-ink-2 tabular">
                        {g.members} {g.members === 1 ? "athlete" : "athletes"}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="New group" />
          <CardBody>
            <ActionForm action={saveGroupAction} className="space-y-3">
              <GroupFields />
              <SubmitButton pendingText="Creating…">Create group</SubmitButton>
            </ActionForm>
          </CardBody>
        </Card>
      </div>
    </>
  );
}
