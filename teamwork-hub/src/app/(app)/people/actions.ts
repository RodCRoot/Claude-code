"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "@/db";
import { requireViewer } from "@/lib/auth/viewer";
import { formToObject, safeAction, UserError, type ActionState } from "@/lib/actions";
import {
  addGuardian,
  addNote,
  createAlert,
  createAthleteFamily,
  createTask,
  deactivateAlert,
  revokeGuardianship,
  setTag,
  setTaskStatus,
  updateAthleteProfile,
  updateGuardianship,
  updatePerson,
} from "@/lib/people/mutations";
import { readPeopleFilter } from "@/lib/people/filter";
import { bulkUpdatePeople, saveGroup, setGroupActive, setGroupCoach, type BulkChange, type BulkTarget } from "@/lib/people/groups";
import { mergePeople } from "@/lib/people/merge";
import { signOffSkill } from "@/lib/people/skills";
import { updatePersonCustomFields } from "@/lib/people/custom-fields";

const checkbox = (fd: FormData, k: string) => fd.get(k) === "on" || fd.get(k) === "true";

export const createFamilyAction = safeAction(async (_prev: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const o = formToObject(fd);
  const res = await db.transaction((tx) =>
    createAthleteFamily(tx, v, {
      athlete: { firstName: o.firstName, lastName: o.lastName, email: o.email, phone: o.phone, dateOfBirth: o.dateOfBirth, sport: o.sport, school: o.school, gradYear: o.gradYear },
      guardianMode: o.guardianMode,
      existingGuardianId: o.existingGuardianId || undefined,
      guardian: { firstName: o.gFirstName, lastName: o.gLastName, email: o.gEmail, phone: o.gPhone },
      relationship: o.relationship || "parent",
      canViewHealth: checkbox(fd, "canViewHealth"),
      confirmDuplicates: checkbox(fd, "confirmDuplicates"),
      groupId: o.groupId,
    }),
  );
  revalidatePath("/people");
  redirect(`/people/${res.personId}`);
});

export const updatePersonAction = safeAction(async (_prev: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const id = String(fd.get("personId"));
  await db.transaction((tx) => updatePerson(tx, v, id, formToObject(fd)));
  revalidatePath(`/people/${id}`);
  return { ok: true, message: "Saved." };
});

export const updateAthleteAction = safeAction(async (_prev: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const id = String(fd.get("athleteId"));
  await db.transaction((tx) => updateAthleteProfile(tx, v, id, formToObject(fd)));
  revalidatePath(`/people/${fd.get("personId")}`);
  return { ok: true, message: "Athlete profile saved." };
});

function flags(fd: FormData) {
  return {
    relationship: String(fd.get("relationship") ?? "parent"),
    canViewTraining: checkbox(fd, "canViewTraining"),
    canViewHealth: checkbox(fd, "canViewHealth"),
    canBook: checkbox(fd, "canBook"),
    canSignForms: checkbox(fd, "canSignForms"),
    canMessageStaff: checkbox(fd, "canMessageStaff"),
    isEmergencyContact: checkbox(fd, "isEmergencyContact"),
  };
}

export const addGuardianAction = safeAction(async (_prev: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const o = formToObject(fd);
  await db.transaction((tx) =>
    addGuardian(tx, v, String(o.athleteId), {
      mode: o.mode,
      existingPersonId: o.existingPersonId || undefined,
      guardian: { firstName: o.gFirstName, lastName: o.gLastName, email: o.gEmail, phone: o.gPhone },
      ...flags(fd),
    }),
  );
  revalidatePath(`/people/${o.personId}`);
  return { ok: true, message: "Guardian added with the permissions shown." };
});

export const updateGuardianshipAction = safeAction(async (_prev: ActionState, fd: FormData) => {
  const v = await requireViewer();
  await db.transaction((tx) => updateGuardianship(tx, v, String(fd.get("guardianshipId")), flags(fd)));
  revalidatePath(`/people/${fd.get("personId")}`);
  return { ok: true, message: "Permissions updated." };
});

export const revokeGuardianshipAction = safeAction(async (_prev: ActionState, fd: FormData) => {
  const v = await requireViewer();
  await db.transaction((tx) => revokeGuardianship(tx, v, String(fd.get("guardianshipId")), String(fd.get("reason") ?? "")));
  revalidatePath(`/people/${fd.get("personId")}`);
  return { ok: true, message: "Guardian access removed." };
});

export const addNoteAction = safeAction(async (_prev: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const id = String(fd.get("personId"));
  await db.transaction((tx) => addNote(tx, v, id, formToObject(fd)));
  revalidatePath(`/people/${id}`);
  return { ok: true, message: "Note added." };
});

export const createTaskAction = safeAction(async (_prev: ActionState, fd: FormData) => {
  const v = await requireViewer();
  await db.transaction((tx) => createTask(tx, v, formToObject(fd)));
  const back = fd.get("relatedPersonId");
  revalidatePath(back ? `/people/${back}` : "/people/tasks");
  revalidatePath("/today");
  return { ok: true, message: "Task created." };
});

export async function setTaskStatusAction(fd: FormData) {
  const v = await requireViewer();
  await db.transaction((tx) => setTaskStatus(tx, v, String(fd.get("taskId")), String(fd.get("status")) as "done"));
  revalidatePath("/people/tasks");
  revalidatePath("/today");
  const back = fd.get("personId");
  if (back) revalidatePath(`/people/${back}`);
}

export const createAlertAction = safeAction(async (_prev: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const id = String(fd.get("personId"));
  await db.transaction((tx) => createAlert(tx, v, id, { message: fd.get("message"), level: fd.get("level"), showAtKiosk: checkbox(fd, "showAtKiosk") }));
  revalidatePath(`/people/${id}`);
  return { ok: true, message: "Alert added." };
});

export async function deactivateAlertAction(fd: FormData) {
  const v = await requireViewer();
  await db.transaction((tx) => deactivateAlert(tx, v, String(fd.get("alertId"))));
  revalidatePath(`/people/${fd.get("personId")}`);
}

export const tagAction = safeAction(async (_prev: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const id = String(fd.get("personId"));
  await db.transaction((tx) => setTag(tx, v, id, String(fd.get("tag") ?? ""), fd.get("op") !== "remove"));
  revalidatePath(`/people/${id}`);
  return { ok: true };
});

export const updateCustomFieldsAction = safeAction(async (_prev: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const id = String(fd.get("personId"));
  const res = await db.transaction((tx) => updatePersonCustomFields(tx, v, id, formToObject(fd)));
  revalidatePath(`/people/${id}`);
  revalidatePath("/people");
  return { ok: true, message: res.changed ? "Custom fields saved." : "No changes." };
});

const DONE: Record<BulkChange["do"], (n: number, what: string) => string> = {
  tag: (n, w) => `Tagged ${n} with "${w}".`,
  untag: (n, w) => `Removed "${w}" from ${n}.`,
  group: (n, w) => `Added ${n} to ${w}.`,
  ungroup: (n, w) => `Removed ${n} from ${w}.`,
  coach: (n, w) => `${w} now coaches ${n} more.`,
  uncoach: (n, w) => `Took ${n} off ${w}.`,
};

/** One change to the ticked people, to everyone the list address matches (`everyone=1`), or to picked athletes. */
export const bulkPeopleAction = safeAction(async (_prev: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const s = (k: string) => String(fd.get(k) ?? "");
  const res = await db.transaction(async (tx) => {
    const target: BulkTarget =
      fd.get("everyone") === "1"
        ? { filter: (await readPeopleFilter(tx, v.orgId, (k) => s(`f_${k}`) || undefined)).filter }
        : fd.has("athleteId")
          ? { athleteIds: fd.getAll("athleteId").map(String) }
          : { personIds: fd.getAll("personId").map(String) };
    const how = s("do");
    if (how === "tag" || how === "untag") return { how, ...(await bulkUpdatePeople(tx, v, target, { do: how, tag: s("tag") })) } as const;
    if (how === "group" || how === "ungroup") return { how, ...(await bulkUpdatePeople(tx, v, target, { do: how, groupId: s("groupId") })) } as const;
    if (how === "coach" || how === "uncoach") return { how, ...(await bulkUpdatePeople(tx, v, target, { do: how, coachUserId: s("coachUserId") })) } as const;
    throw new UserError("Choose what to do.");
  });
  revalidatePath("/people", "layout");
  const same = res.selected - res.changed;
  return { ok: true, message: `${DONE[res.how](res.changed, res.what)}${same > 0 ? ` ${same} needed no change or ${same === 1 ? "is" : "are"} not an athlete.` : ""}` };
});

export const saveGroupAction = safeAction(async (_prev: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const id = String(fd.get("groupId") ?? "") || undefined;
  const g = await db.transaction((tx) => saveGroup(tx, v, formToObject(fd), id));
  revalidatePath("/people", "layout");
  if (!id) redirect(`/people/groups/${g.id}`);
  return { ok: true, message: "Saved." };
});

export const groupActiveAction = safeAction(async (_prev: ActionState, fd: FormData) => {
  const v = await requireViewer();
  await db.transaction((tx) => setGroupActive(tx, v, String(fd.get("groupId")), fd.get("active") === "1"));
  revalidatePath("/people", "layout");
  return { ok: true, message: "Done." };
});

export const groupCoachAction = safeAction(async (_prev: ActionState, fd: FormData) => {
  const v = await requireViewer();
  await db.transaction((tx) => setGroupCoach(tx, v, String(fd.get("groupId")), String(fd.get("coachUserId")), fd.get("op") !== "remove"));
  revalidatePath("/people", "layout");
  return { ok: true };
});

export const mergePeopleAction = safeAction(async (_prev: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const keep = String(fd.get("keep") ?? "");
  await db.transaction((tx) => mergePeople(tx, v, keep, String(fd.get("dup") ?? "")));
  revalidatePath("/", "layout");
  redirect(`/people/${keep}?merged=1`);
});

export const signOffSkillAction = safeAction(async (_prev: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const done = fd.get("done") === "true";
  await db.transaction((tx) => signOffSkill(tx, v, { athleteId: String(fd.get("athleteId") ?? ""), skillId: String(fd.get("skillId") ?? ""), done }));
  revalidatePath("/people", "layout");
  return { ok: true, message: done ? "Signed off." : "Sign-off removed." };
});
