import type { Tx } from "@/db";
import { listFieldDefs } from "./custom-fields";
import type { PeopleFilter } from "./queries";

const KINDS = ["all", "athletes", "guardians", "leads", "staff", "inactive"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i;

/**
 * The People list address (?q=&kind=&group=&tag=&coach=&cf=) as a filter. The page, its bulk
 * actions and its spreadsheet all read the address here, so "everyone in this list" is the same list.
 */
export async function readPeopleFilter(tx: Tx, orgId: string, get: (k: string) => string | undefined) {
  const listDefs = (await listFieldDefs(tx, orgId)).filter((d) => d.showInList).slice(0, 4);
  const cfOptions = listDefs
    .filter((d) => d.fieldType === "select" || d.fieldType === "boolean")
    .flatMap((d) => (d.fieldType === "boolean" ? [["true", "Yes"], ["false", "No"]] : (d.options ?? []).map((o) => [o, o])).map(([val, lbl]) => ({ value: `${d.key}:${val}`, label: `${d.label}: ${lbl}` })));
  const cf = cfOptions.find((o) => o.value === get("cf"))?.value;
  const id = (k: string) => (UUID.test(get(k) ?? "") ? get(k) : undefined);
  const filter: PeopleFilter = {
    q: get("q") || undefined,
    kind: KINDS.find((k) => k === get("kind")) ?? "athletes",
    groupId: id("group"),
    tagId: id("tag"),
    coach: get("coach") === "none" ? "none" : id("coach"),
    custom: cf ? { key: cf.slice(0, cf.indexOf(":")), value: cf.slice(cf.indexOf(":") + 1) } : undefined,
    page: Math.max(1, Math.floor(Number(get("page") ?? 1)) || 1),
  };
  return { filter, listDefs, cfOptions, cf };
}
