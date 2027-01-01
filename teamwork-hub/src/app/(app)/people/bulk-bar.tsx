"use client";

import { useEffect, useRef, useState } from "react";
import { ActionForm, SubmitButton } from "@/components/forms";
import { bulkPeopleAction } from "./actions";

const FORM = "people-bulk";
const boxes = () => [...document.querySelectorAll<HTMLInputElement>(`input[form="${FORM}"][name="personId"]`)];
const ticked = () => boxes().filter((b) => b.checked).length;
const announce = () => document.dispatchEvent(new Event("people-ticked"));

/** Runs `fn` whenever a tick changes, by hand or because the form cleared itself. */
function useTicks(fn: () => void) {
  const latest = useRef(fn);
  useEffect(() => {
    latest.current = fn;
  });
  useEffect(() => {
    const run = () => latest.current();
    const onChange = (e: Event) => {
      if (e.target instanceof HTMLInputElement && e.target.name === "personId") run();
    };
    const onReset = () => setTimeout(run); // the boxes clear just after the event
    document.addEventListener("change", onChange);
    document.addEventListener("reset", onReset);
    document.addEventListener("people-ticked", run);
    run();
    return () => {
      document.removeEventListener("change", onChange);
      document.removeEventListener("reset", onReset);
      document.removeEventListener("people-ticked", run);
    };
  }, []);
}

/** The tick box in the table heading: everyone on this page. */
export function PageCheckbox() {
  const ref = useRef<HTMLInputElement>(null);
  useTicks(() => {
    const all = boxes().length;
    const n = ticked();
    if (!ref.current) return;
    ref.current.checked = n > 0 && n === all;
    ref.current.indeterminate = n > 0 && n < all;
  });
  return (
    <input
      ref={ref}
      type="checkbox"
      aria-label="Select everyone on this page"
      className="block size-5"
      onChange={(e) => {
        const on = e.target.checked;
        boxes().forEach((b) => (b.checked = on));
        announce();
      }}
    />
  );
}

const DO = [
  { value: "group", label: "Add to group" },
  { value: "ungroup", label: "Remove from group" },
  { value: "coach", label: "Assign coach" },
  { value: "uncoach", label: "Remove coach" },
  { value: "tag", label: "Add tag" },
  { value: "untag", label: "Remove tag" },
];
const ctl = "h-10 rounded-md border border-edge bg-surface px-2.5 text-sm text-ink focus:outline-2 focus:outline-offset-1 focus:outline-brand";

type Option = { id: string; name: string };

export function BulkBar({ total, filter, groups, coaches, tags }: { total: number; filter: Record<string, string>; groups: Option[]; coaches: Option[]; tags: string[] }) {
  const [n, setN] = useState(0);
  const [onPage, setOnPage] = useState(0);
  const [everyone, setEveryone] = useState(false);
  const [how, setHow] = useState("group");
  useTicks(() => {
    const now = ticked();
    setN(now);
    setOnPage(boxes().length);
    if (now < boxes().length) setEveryone(false);
  });
  const count = everyone ? total : n;
  const people = `${count.toLocaleString("en-US")} ${count === 1 ? "person" : "people"}`;
  return (
    <ActionForm action={bulkPeopleAction} id={FORM} resetOnSuccess className="hidden border-b border-edge px-4 py-2.5 sm:block">
      {everyone ? <input type="hidden" name="everyone" value="1" /> : null}
      {Object.entries(filter).map(([k, x]) => (
        <input key={k} type="hidden" name={`f_${k}`} value={x} />
      ))}
      {n === 0 ? (
        <p className="text-sm text-ink-2">Tick people to change their group, coach or tags together.</p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold" aria-live="polite">
            {people} selected
          </span>
          {!everyone && n === onPage && total > n ? (
            <button type="button" onClick={() => setEveryone(true)} className="min-h-10 px-1 text-sm font-semibold text-brand underline">
              Select all {total.toLocaleString("en-US")} in this list
            </button>
          ) : null}
          <select name="do" value={how} onChange={(e) => setHow(e.target.value)} aria-label="What to do" className={ctl}>
            {DO.map((d) => (
              <option key={d.value} value={d.value}>
                {d.label}
              </option>
            ))}
          </select>
          {how === "tag" || how === "untag" ? (
            <>
              <input key="tag" name="tag" required maxLength={60} list="bulk-tags" aria-label="Tag" placeholder="Tag" className={ctl} />
              <datalist id="bulk-tags">
                {tags.map((t) => (
                  <option key={t} value={t} />
                ))}
              </datalist>
            </>
          ) : (
            <Choice key={how} name={how.endsWith("group") ? "groupId" : "coachUserId"} label={how.endsWith("group") ? "Group" : "Coach"} options={how.endsWith("group") ? groups : coaches} />
          )}
          <SubmitButton pendingText="Working…" confirm={count > 25 ? `Change ${people}?` : undefined}>
            Apply
          </SubmitButton>
        </div>
      )}
    </ActionForm>
  );
}

function Choice({ name, label, options }: { name: string; label: string; options: Option[] }) {
  return (
    <select name={name} required defaultValue="" aria-label={label} className={ctl}>
      <option value="" disabled>
        Choose a {label.toLowerCase()}
      </option>
      {options.map((o) => (
        <option key={o.id} value={o.id}>
          {o.name}
        </option>
      ))}
    </select>
  );
}
