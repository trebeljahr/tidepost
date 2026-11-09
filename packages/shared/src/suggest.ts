// Prompts and the answer format for AI suggestions. Every provider (browser key, on-device model,
// Ollama, a paired helper) uses the same words and the same JSON shape, so results look alike
// whichever one the person turns on. The output is only ever a suggestion: it lands in the post's
// `suggestion` field or next to the alt-text inputs, and a person decides what to take.
import type { PeopleSuggestionEntry } from "./people.js";

export const SUGGEST_MODES = ["review", "alt", "draft"] as const;
export type SuggestMode = (typeof SUGGEST_MODES)[number];

export const isSuggestMode = (v: unknown): v is SuggestMode => typeof v === "string" && (SUGGEST_MODES as readonly string[]).includes(v);

export const MODE_LABEL: Record<SuggestMode, string> = {
  review: "Review my caption",
  alt: "Alt text from the photos",
  draft: "Draft a caption",
};

export interface SuggestPhoto {
  /** Item id; the answer's `alt` keys refer to it. */
  id: string;
  altText: string;
}

export interface SuggestInput {
  mode: SuggestMode;
  caption: string;
  /** Optional words from the person: what the post is about, what to keep. */
  note?: string;
  photos: SuggestPhoto[];
}

export interface SuggestResult {
  /** A full caption (review: the caption with small fixes; draft: a new one). */
  caption?: string;
  /** Short reasons for the changes, one line each. */
  notes?: string[];
  /** Proposed alt text per item id. */
  alt?: Record<string, string>;
  /**
   * Optional, in any mode: people a helper thinks were there (from its own sources, such as a
   * calendar). Shown in the editor as tags to place; never added by themselves. The Worker
   * checks them with cleanPeopleSuggestion (people.ts) and stores them apart from the result.
   */
  people?: PeopleSuggestionEntry[];
}

export const SUGGEST_SYSTEM =
  "You help one person prepare their own Instagram posts. You never publish anything; the person reads every suggestion and decides. " +
  "Keep their voice, language and tone. Do not invent facts, places, names or events that the photos or the caption do not show. " +
  "Do not add hashtags, emojis or calls to action unless the caption already uses them. " +
  "Answer with one JSON object and nothing else.";

/** The user turn. Photos are attached in order, labelled with their ids. */
export function suggestPrompt(input: SuggestInput): string {
  const photos = input.photos.map((p, i) => `Photo ${i + 1} has id "${p.id}"${p.altText ? `; current alt text: ${JSON.stringify(p.altText)}` : ""}.`).join("\n");
  const note = input.note?.trim() ? `\nNote from the person: ${JSON.stringify(input.note.trim())}` : "";
  const caption = `Current caption: ${input.caption.trim() ? JSON.stringify(input.caption) : "(empty)"}`;
  const task: Record<SuggestMode, string> = {
    review:
      "Review the caption. Fix spelling, grammar and unclear wording with the smallest possible changes. Keep everything else exactly as written, including line breaks, hashtags and mentions. " +
      'If nothing needs a change, return the caption unchanged. Answer: {"caption": "<the caption with your fixes>", "notes": ["<one short reason per change>"]}',
    alt:
      "Write alt text for each photo: one or two plain sentences that say what is in the photo for someone who cannot see it. No \"image of\" or \"photo of\". At most 300 characters each. " +
      'Answer: {"alt": {"<photo id>": "<alt text>"}}',
    draft:
      "Draft a short caption for this post from the photos and the note. Plain and specific, in the language of the note or the current caption (English if neither). " +
      'Answer: {"caption": "<the draft>", "notes": ["<what you based it on>"]}',
  };
  return `${task[input.mode]}\n\n${caption}${note}\n${photos}`;
}

/** JSON schema of the answer, for providers that can constrain their output. */
export function suggestSchema(mode: SuggestMode, photoIds: string[]): Record<string, unknown> {
  if (mode === "alt") {
    return {
      type: "object",
      properties: { alt: { type: "object", properties: Object.fromEntries(photoIds.map((id) => [id, { type: "string" }])), required: photoIds, additionalProperties: false } },
      required: ["alt"],
      additionalProperties: false,
    };
  }
  return {
    type: "object",
    properties: { caption: { type: "string" }, notes: { type: "array", items: { type: "string" } } },
    required: ["caption", "notes"],
    additionalProperties: false,
  };
}

const MAX_SUGGESTED_CAPTION = 5000;
const MAX_SUGGESTED_ALT = 1000;

/**
 * Read a model's answer: the JSON object, maybe wrapped in a code fence or prose.
 * Keeps only the fields the mode asks for and only alt text for known photos.
 */
export function parseSuggestion(text: string, mode: SuggestMode, photoIds: string[]): SuggestResult {
  return cleanSuggestion(jsonObjectIn(text), mode, photoIds);
}

/** The JSON object in a model's answer, maybe wrapped in a code fence or prose. */
export function jsonObjectIn(text: string): Record<string, unknown> {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("The model did not answer with JSON.");
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new Error("The model's answer was not valid JSON.");
  }
  if (!raw || typeof raw !== "object") throw new Error("The model's answer was not a JSON object.");
  return raw as Record<string, unknown>;
}

/** Validate a result object (from a model or a helper) against the mode. */
export function cleanSuggestion(raw: Record<string, unknown>, mode: SuggestMode, photoIds: string[]): SuggestResult {
  const out: SuggestResult = {};
  if (mode === "alt") {
    const alt = raw.alt;
    if (alt && typeof alt === "object") {
      const known = new Set(photoIds);
      const entries = Object.entries(alt as Record<string, unknown>).filter(([id, v]) => known.has(id) && typeof v === "string" && v.trim());
      out.alt = Object.fromEntries(entries.map(([id, v]) => [id, (v as string).trim().slice(0, MAX_SUGGESTED_ALT)]));
    }
    if (!out.alt || !Object.keys(out.alt).length) throw new Error("The answer had no alt text for these photos.");
  } else {
    if (typeof raw.caption !== "string" || !raw.caption.trim()) throw new Error("The answer had no caption.");
    out.caption = raw.caption.slice(0, MAX_SUGGESTED_CAPTION);
  }
  if (Array.isArray(raw.notes)) out.notes = raw.notes.filter((n): n is string => typeof n === "string" && !!n.trim()).slice(0, 20).map((n) => n.slice(0, 300));
  return out;
}

/** Captions compared the way a reader sees them: line ends and outer whitespace do not count. */
export function sameCaption(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (s: string) => s.replace(/\r\n/g, "\n").trim();
  return a != null && b != null && norm(a) !== "" && norm(a) === norm(b);
}
