import { Field, Input, Select } from "@/components/ui";
import { GROUP_KINDS } from "@/lib/people/groups";

export function GroupFields({ g }: { g?: { name: string; kind: string; sport: string | null } }) {
  return (
    <>
      <Field label="Name" htmlFor="g-name" required>
        <Input id="g-name" name="name" required maxLength={80} defaultValue={g?.name} />
      </Field>
      <Field label="Type" htmlFor="g-kind">
        <Select id="g-kind" name="kind" defaultValue={g?.kind ?? "training_group"}>
          {GROUP_KINDS.map((k) => (
            <option key={k.value} value={k.value}>
              {k.label}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Sport" htmlFor="g-sport">
        <Input id="g-sport" name="sport" maxLength={60} defaultValue={g?.sport ?? ""} />
      </Field>
    </>
  );
}
