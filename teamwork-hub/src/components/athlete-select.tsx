import { PersonPicker } from "@/components/person-lookup";
import { Select } from "@/components/ui";

/** Up to this many names a plain list is quicker than typing; beyond it, typing is. */
const SHORT = 25;

/**
 * Choose one athlete from those the page already allows. A family or a small group gets a list; staff
 * looking after many athletes get type-to-find. The server checks the choice either way.
 */
export function AthleteSelect({ id, name, athletes, current = "", required = false, empty, className, ...aria }: { id: string; name: string; athletes: { id: string; name: string }[]; current?: string | null; required?: boolean; /** The "nobody chosen" line. Leave out to start on the first name. */ empty?: string; className?: string; "aria-describedby"?: string }) {
  if (athletes.length > SHORT) {
    const now = athletes.find((a) => a.id === current);
    return <PersonPicker {...aria} id={id} name={name} kind="athletes" required={required} initial={now ? [{ id: now.id, label: now.name }] : []} placeholder={!now && !required && empty ? `${empty}, or type a name` : undefined} />;
  }
  return (
    <Select {...aria} id={id} name={name} required={required} defaultValue={current ?? ""} className={className}>
      {empty ? (
        <option value="" disabled={required}>
          {empty}
        </option>
      ) : null}
      {athletes.map((a) => (
        <option key={a.id} value={a.id}>
          {a.name}
        </option>
      ))}
    </Select>
  );
}
