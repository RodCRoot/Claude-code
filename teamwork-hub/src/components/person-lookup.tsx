"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import type { LookupHit, LookupKind } from "@/lib/people/lookup";
import { Icon } from "./icons";

/** Type-ahead state shared by the top search box and the person pickers. */
function useLookup(kind: LookupKind) {
  const [q, setQ] = useState("");
  const [found, setFound] = useState<{ q: string; hits: LookupHit[]; failed: boolean }>({ q: "", hits: [], failed: false });
  const [active, setActive] = useState(0);
  const term = q.trim();
  useEffect(() => {
    if (!term) return;
    const stop = new AbortController();
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/api/people/lookup?kind=${kind}&q=${encodeURIComponent(term)}`, { signal: stop.signal });
        if (!res.ok) throw new Error(String(res.status));
        setFound({ q: term, hits: ((await res.json()) as { hits: LookupHit[] }).hits, failed: false });
      } catch {
        if (stop.signal.aborted) return;
        setFound({ q: term, hits: [], failed: true });
      }
      setActive(0);
    }, 120);
    return () => {
      clearTimeout(t);
      stop.abort();
    };
  }, [term, kind]);
  // Until the new answer arrives the previous names stay up, but Enter waits for the current one.
  return { q, setQ, term, hits: term ? found.hits : [], failed: !!term && found.failed, ready: !!term && found.q === term, active, setActive };
}

function Options({ id, look, onPick, empty }: { id: string; look: ReturnType<typeof useLookup>; onPick: (h: LookupHit) => void; empty: string }) {
  const status = look.failed ? "Search is not reachable right now. Try again." : look.ready && !look.hits.length ? empty : !look.hits.length ? "Searching…" : null;
  return (
    <div className="absolute inset-x-0 top-full z-50 mt-1 overflow-hidden rounded-md border border-edge bg-surface shadow-lg">
      <ul id={id} role="listbox" aria-label="Matches" className="max-h-80 overflow-y-auto py-1">
        {look.hits.map((h, i) => (
          <li
            key={h.id}
            id={`${id}-${i}`}
            role="option"
            aria-selected={i === look.active}
            // Before blur, so the list is still open when the press lands.
            onMouseDown={(e) => {
              e.preventDefault();
              if (e.button === 0) onPick(h);
            }}
            onMouseMove={() => look.setActive(i)}
            className={cn("cursor-pointer px-3 py-2", i === look.active && "bg-surface-2")}
          >
            <span className={cn("block truncate text-sm font-semibold", h.inactive ? "text-ink-2" : "text-ink")}>{h.label}</span>
            <span className="block truncate text-xs text-ink-3">{h.detail}</span>
          </li>
        ))}
      </ul>
      {status ? (
        <p role="status" className="px-3 pt-1 pb-3 text-sm text-ink-3">
          {status}
        </p>
      ) : null}
    </div>
  );
}

function onListKeys(e: React.KeyboardEvent, look: ReturnType<typeof useLookup>, pick: (h: LookupHit) => void, close: () => void) {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    if (!look.hits.length) return;
    e.preventDefault();
    look.setActive((look.active + (e.key === "ArrowDown" ? 1 : -1) + look.hits.length) % look.hits.length);
  } else if (e.key === "Enter" && look.term) {
    // Never submit the surrounding form on a half-typed name, and never act on a stale list.
    const hit = look.ready ? look.hits[look.active] : undefined;
    if (hit) pick(hit);
    return !!hit;
  } else if (e.key === "Escape") close();
}

/**
 * Member search in the top bar: names appear while typing, Enter or a click opens the profile.
 * "/" or Ctrl+K (Cmd+K) jumps here from anywhere. Without a match picked, Enter opens the full People list.
 */
export function QuickSearch({ className, autoFocus, onDone }: { className?: string; autoFocus?: boolean; onDone?: () => void }) {
  const router = useRouter();
  const look = useLookup("people");
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const list = useId();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = !!el?.closest("input, textarea, select, [contenteditable=true]");
      if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") || (e.key === "/" && !typing && !e.ctrlKey && !e.metaKey && !e.altKey)) {
        if (!input.current?.offsetParent) return; // hidden on this screen size
        e.preventDefault();
        input.current.focus();
        input.current.select();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  const leave = () => {
    look.setQ("");
    setOpen(false);
    input.current?.blur();
    onDone?.();
  };
  const go = (h: LookupHit) => {
    leave();
    router.push(`/people/${h.id}`);
  };
  const showing = open && !!look.term;
  return (
    <form
      action="/people"
      role="search"
      className={className}
      onSubmit={(e) => {
        e.preventDefault();
        const q = look.term;
        leave();
        router.push(`/people?kind=all&q=${encodeURIComponent(q)}`);
      }}
    >
      <input type="hidden" name="kind" value="all" />
      <div className="relative">
        <Icon name="search" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-3" />
        <input
          ref={input}
          name="q"
          type="search"
          role="combobox"
          aria-label="Search people"
          aria-expanded={showing}
          aria-controls={list}
          aria-autocomplete="list"
          aria-activedescendant={showing && look.hits.length ? `${list}-${look.active}` : undefined}
          autoComplete="off"
          autoFocus={autoFocus}
          placeholder="Search by name, email or phone"
          value={look.q}
          onChange={(e) => {
            look.setQ(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            if (onListKeys(e, look, go, () => (look.term ? look.setQ("") : leave()))) e.preventDefault();
          }}
          className="h-9 w-full rounded-md border border-edge bg-surface-2 pr-3 pl-9 text-sm text-ink placeholder:text-ink-3 focus:bg-surface focus:outline-2 focus:outline-brand max-md:h-11 max-md:text-base"
        />
        {showing ? <Options id={list} look={look} onPick={go} empty="Nobody by that name. Press Enter to search the full list." /> : null}
      </div>
    </form>
  );
}

export type Picked = { id: string; label: string };

/**
 * Form field for choosing one person or several by typing a name, in place of a drop-down holding
 * everybody. Submits the chosen ids under `name`, like the select it replaces.
 */
export function PersonPicker({ id, name, kind, multiple = false, required = false, initial = [], placeholder, ...aria }: { id: string; name: string; kind: LookupKind; multiple?: boolean; required?: boolean; initial?: Picked[]; placeholder?: string; "aria-describedby"?: string }) {
  const look = useLookup(kind);
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<Picked[]>(initial);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const start = useRef(initial);
  const list = useId();
  const { setQ } = look;
  // Forms that clear themselves after saving clear this too.
  useEffect(() => {
    const form = box.current?.closest("form");
    const clear = () => {
      setPicked(start.current);
      setQ("");
    };
    form?.addEventListener("reset", clear);
    return () => form?.removeEventListener("reset", clear);
  }, [setQ]);
  const missing = required && !picked.length;
  useEffect(() => {
    // Text left in the box is not a choice: say so instead of silently saving without the person.
    input.current?.setCustomValidity(look.term ? "Pick a name from the list, or clear this box." : missing ? "Type a name and pick it from the list." : "");
  }, [look.term, missing]);
  const pick = (h: LookupHit) => {
    setPicked((p) => (multiple ? [...p.filter((x) => x.id !== h.id), { id: h.id, label: h.label }] : [{ id: h.id, label: h.label }]));
    look.setQ("");
    setOpen(false);
  };
  const showing = open && !!look.term;
  return (
    <div ref={box} className="space-y-1.5">
      {picked.map((p) => (
        <span key={p.id} className="mr-1.5 inline-flex min-h-9 max-w-full items-center gap-1 rounded-md border border-edge bg-surface-2 pl-3 text-sm font-medium text-ink">
          <input type="hidden" name={name} value={p.id} />
          <span className="truncate">{p.label}</span>
          <button
            type="button"
            aria-label={`Remove ${p.label}`}
            onClick={() => {
              setPicked((all) => all.filter((x) => x.id !== p.id));
              input.current?.focus();
            }}
            className="inline-flex size-9 items-center justify-center rounded-md text-ink-3 hover:text-ink"
          >
            <Icon name="close" className="size-4" />
          </button>
        </span>
      ))}
      <div className="relative">
        <input
          {...aria}
          ref={input}
          id={id}
          type="text"
          role="combobox"
          aria-expanded={showing}
          aria-controls={list}
          aria-autocomplete="list"
          aria-required={required || undefined}
          aria-activedescendant={showing && look.hits.length ? `${list}-${look.active}` : undefined}
          autoComplete="off"
          placeholder={placeholder ?? (picked.length ? (multiple ? "Add another name" : "Type to change") : "Type a name")}
          value={look.q}
          onChange={(e) => {
            look.setQ(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && look.term) e.preventDefault();
            onListKeys(e, look, pick, () => look.setQ(""));
          }}
          className="h-10 w-full rounded-lg border border-edge bg-surface px-3 text-sm text-ink placeholder:text-ink-3 focus:outline-2 focus:outline-offset-1 focus:outline-brand"
        />
        {showing ? <Options id={list} look={look} onPick={pick} empty={kind === "payers" ? "No billing account by that name." : "Nobody by that name."} /> : null}
      </div>
    </div>
  );
}
