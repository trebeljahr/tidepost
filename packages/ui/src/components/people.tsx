"use client";

// Tag people on a photo: tap where someone is, type or pick a username. Autocomplete comes from
// the people list (GET /api/people), built only from this account's own posts. People a helper
// suggests are shown as chips to place; nothing is tagged until the person taps.
import { MAX_USER_TAGS, type PeopleSuggestionEntry, type Person, type UserTag, matchPeople, normalizeUsername } from "@starter/shared/people";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { type Item, photoUrl } from "../lib/api";
import { cn } from "../lib/cn";
import { cachedGet } from "../lib/offline/store";
import { btn, input } from "./ui";

let peopleCache: Promise<Person[]> | null = null;

/** Load the people list again next time (after tags changed). */
export function refreshPeople(): void {
  peopleCache = null;
}

/** The ranked people list; empty while loading, offline with nothing kept, or on older Workers. */
export function usePeople(): Person[] {
  const [people, setPeople] = useState<Person[]>([]);
  useEffect(() => {
    let live = true;
    peopleCache ??= cachedGet<{ people: Person[] }>("/api/people").then(
      (r) => r.people ?? [],
      () => {
        peopleCache = null;
        return [];
      },
    );
    void peopleCache.then((p) => live && setPeople(p));
    return () => {
      live = false;
    };
  }, []);
  return people;
}

/** Suggested people for one photo: the ones meant for it, and the ones meant for no photo in particular. */
export function suggestedFor(post: { peopleSuggestion?: PeopleSuggestionEntry[] | null }, item: Item): PeopleSuggestionEntry[] {
  const tagged = new Set((item.userTags ?? []).map((t) => t.username));
  return (post.peopleSuggestion ?? []).filter((s) => (!s.itemId || s.itemId === item.id) && !tagged.has(s.username));
}

/** "with @ana, @ben" under a photo. */
export function TagSummary({ tags }: { tags: UserTag[] }): ReactNode {
  if (!tags.length) return null;
  return <p className="mt-1 truncate text-xs text-zinc-400">With {tags.map((t) => `@${t.username}`).join(", ")}</p>;
}

/** The post-level line: who a helper suggests, before any photo is opened. */
export function PeopleSuggestionBar({ entries, onDismiss }: { entries: PeopleSuggestionEntry[]; onDismiss: () => void }): ReactNode {
  if (!entries.length) return null;
  return (
    <div className="mb-3 flex items-start gap-2 rounded border border-sky-900 bg-sky-950/30 px-2 py-1.5 text-xs text-zinc-200">
      <span className="flex-1">
        <span className="text-sky-300">Suggested people: </span>
        {entries.map((e) => `@${e.username}`).join(", ")}. Tap “people” on a photo to place them.
      </span>
      <button className="text-zinc-500 hover:text-zinc-200" onClick={onDismiss} aria-label="Dismiss suggested people">
        ✕
      </button>
    </div>
  );
}

export function TagPhoto({
  item,
  people,
  suggested,
  editable,
  busy,
  onChange,
  onClose,
}: {
  item: Item;
  people: Person[];
  suggested: PeopleSuggestionEntry[];
  editable: boolean;
  busy: boolean;
  /** The photo's full new list of tags. */
  onChange: (tags: UserTag[]) => void;
  onClose: () => void;
}): ReactNode {
  const tags = item.userTags ?? [];
  const [pin, setPin] = useState<{ x: number; y: number } | null>(null);
  const [armed, setArmed] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [active, setActive] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const full = tags.length >= MAX_USER_TAGS;

  const taken = new Set(tags.map((t) => t.username));
  const options = matchPeople(
    people.filter((p) => !taken.has(p.username)),
    text,
    6,
  );
  const typed = normalizeUsername(text);

  const add = (username: string, at: { x: number; y: number } | null) => {
    const u = normalizeUsername(username);
    if (!u || full) return;
    const pos = at ?? { x: 0.5, y: 0.5 };
    const next = [...tags.filter((t) => t.username !== u), { username: u, x: round(pos.x), y: round(pos.y) }];
    onChange(next);
    setPin(null);
    setArmed(null);
    setText("");
    setActive(0);
    refreshPeople();
  };
  const remove = (username: string) => {
    onChange(tags.filter((t) => t.username !== username));
    refreshPeople();
  };

  const tap = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!editable || busy || full) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const at = { x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height };
    if (armed) return add(armed, at);
    setPin(at);
    field.current?.focus();
  };

  return (
    <div className="space-y-2 rounded-lg border border-zinc-700 p-3">
      <div
        onClick={tap}
        className={cn("relative mx-auto select-none overflow-hidden rounded-lg bg-black", editable && !full && "cursor-crosshair")}
        style={{ aspectRatio: `${item.width} / ${item.height}`, width: `min(100%, calc(55vh * ${item.width / item.height}))` }}
      >
        <img src={photoUrl(item)} alt={item.altText} draggable={false} className="absolute inset-0 h-full w-full" />
        {tags.map((t) => (
          <span
            key={t.username}
            className="absolute flex -translate-x-1/2 -translate-y-1/2 items-center gap-1 whitespace-nowrap rounded bg-black/80 px-1.5 py-0.5 text-xs text-white"
            style={{ left: `${t.x * 100}%`, top: `${t.y * 100}%` }}
            onClick={(e) => e.stopPropagation()}
          >
            @{t.username}
            {editable && (
              <button className="text-zinc-400 hover:text-rose-300" disabled={busy} onClick={() => remove(t.username)} aria-label={`Remove the tag of @${t.username}`}>
                ✕
              </button>
            )}
          </span>
        ))}
        {pin && <span className="pointer-events-none absolute h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-emerald-400" style={{ left: `${pin.x * 100}%`, top: `${pin.y * 100}%` }} />}
      </div>

      {editable && suggested.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 text-xs">
          <span className="text-sky-300">Suggested:</span>
          {suggested.map((s) => (
            <button
              key={s.username}
              className={cn("rounded border px-1.5 py-0.5", armed === s.username ? "border-emerald-500 text-emerald-300" : "border-sky-900 text-zinc-200 hover:border-sky-600")}
              disabled={busy || full}
              title={s.reason}
              onClick={() => (s.x !== undefined && s.y !== undefined ? add(s.username, { x: s.x, y: s.y }) : pin ? add(s.username, pin) : setArmed(armed === s.username ? null : s.username))}
            >
              @{s.username}
            </button>
          ))}
        </div>
      )}

      {editable && (
        <div className="relative">
          <input
            ref={field}
            className={input}
            placeholder={full ? `${MAX_USER_TAGS} people is the most Instagram tags on one photo` : "@username"}
            value={text}
            disabled={busy || full}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            role="combobox"
            aria-expanded={!!text && options.length > 0}
            aria-controls={`people-${item.id}`}
            aria-label="Username to tag"
            onChange={(e) => {
              setText(e.target.value);
              setActive(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActive((a) => Math.min(a + 1, options.length - 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActive((a) => Math.max(a - 1, 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                if (!text.trim()) return;
                // An exact match wins; otherwise the highlighted person; otherwise what was typed.
                add(typed && options.some((p) => p.username === typed) ? typed : (options[active]?.username ?? text), pin);
              } else if (e.key === "Escape") {
                setPin(null);
                setText("");
              }
            }}
          />
          {text.trim() && (options.length > 0 || typed) && (
            <ul id={`people-${item.id}`} role="listbox" className="absolute z-20 mt-1 w-full overflow-hidden rounded border border-zinc-700 bg-zinc-900 text-sm shadow-lg">
              {options.map((p, i) => (
                <li key={p.username} role="option" aria-selected={i === active}>
                  <button className={cn("flex w-full items-center gap-2 px-3 py-2 text-left", i === active ? "bg-zinc-800" : "hover:bg-zinc-800")} onMouseDown={(e) => e.preventDefault()} onClick={() => add(p.username, pin)}>
                    <span className="flex-1">@{p.username}</span>
                    <span className="text-xs text-zinc-500">{seenText(p)}</span>
                  </button>
                </li>
              ))}
              {typed && !options.some((p) => p.username === typed) && (
                <li role="option" aria-selected={false}>
                  <button className="w-full px-3 py-2 text-left text-zinc-300 hover:bg-zinc-800" onMouseDown={(e) => e.preventDefault()} onClick={() => add(typed, pin)}>
                    Tag @{typed}
                  </button>
                </li>
              )}
            </ul>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button className={btn} onClick={onClose}>
          Done
        </button>
        <span className="text-xs text-zinc-500">
          {!editable
            ? `${tags.length} tagged.`
            : armed
              ? `Tap the photo where @${armed} is.`
              : pin
                ? "Type a username for this spot."
                : "Tap the photo where someone is, then type their username. Without a tap the tag goes in the middle. Instagram refuses the post if a username does not exist."}
        </span>
      </div>
    </div>
  );
}

const round = (n: number) => Math.round(Math.min(1, Math.max(0, n)) * 1000) / 1000;

function seenText(p: Person): string {
  const parts = [];
  if (p.tags) parts.push(`tagged ${p.tags}×`);
  if (p.mentions) parts.push(`mentioned ${p.mentions}×`);
  return parts.join(", ");
}
