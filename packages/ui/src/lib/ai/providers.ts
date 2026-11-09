"use client";

// The AI providers. All of them take the same input and return the same SuggestResult; none of
// them changes a post. The editor shows the result as a suggestion and the person decides.
//
// - anthropic: the person's own key, browser → api.anthropic.com directly (never via the Worker).
// - chrome: Chrome's built-in Prompt API (Gemini Nano), runs on this device.
// - ollama: a model served by Ollama on this computer.
// - helper: a paired helper (tidepost-helper, or a bot like Eos) that takes the request from the
//   Worker's queue and runs a model under its owner's own login.
import Anthropic from "@anthropic-ai/sdk";
import { type SuggestInput, type SuggestResult, SUGGEST_SYSTEM, parseSuggestion, suggestPrompt, suggestSchema } from "@starter/shared/suggest";
import { api, photoUrl } from "../api";
import { type AiConfig, type ProviderId, getAiConfig } from "./config";

export interface SuggestJob extends SuggestInput {
  postId: string;
}

export interface RunOptions {
  signal: AbortSignal;
  /** Progress text for the editor, e.g. "Downloading the on-device model… 40%". */
  onStatus?: (text: string) => void;
}

/** What a run returns. `postUpdated` means the Worker already stored a caption suggestion. */
export interface RunResult extends SuggestResult {
  postUpdated?: boolean;
}

export const PROVIDER_LABEL: Record<ProviderId, string> = {
  off: "Off",
  anthropic: "Anthropic API key",
  chrome: "Chrome on-device model",
  ollama: "Ollama on this computer",
  helper: "Paired helper",
};

async function photoBlob(itemId: string, signal: AbortSignal): Promise<Blob> {
  const res = await fetch(photoUrl(itemId), { credentials: "same-origin", signal });
  if (!res.ok) throw new Error("Could not load a photo of this post.");
  return res.blob();
}

async function base64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const photoIds = (job: SuggestJob): string[] => job.photos.map((p) => p.id);

// --- Anthropic, bring your own key ---------------------------------------------------------------

/** Models that accept `effort` and server-side refusal fallbacks. */
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-5"]);

async function runAnthropic(job: SuggestJob, cfg: AiConfig, opts: RunOptions): Promise<RunResult> {
  if (!cfg.anthropicKey.trim()) throw new Error("Add your Anthropic API key in Settings → AI.");
  // dangerouslyAllowBrowser sends `anthropic-dangerous-direct-browser-access: true`: the key is the
  // person's own and the call goes from their browser straight to Anthropic.
  const client = new Anthropic({ apiKey: cfg.anthropicKey.trim(), dangerouslyAllowBrowser: true, maxRetries: 1 });
  opts.onStatus?.("Loading photos…");
  const images = await Promise.all(job.photos.map(async (p) => ({ type: "image" as const, source: { type: "base64" as const, media_type: "image/jpeg" as const, data: await base64(await photoBlob(p.id, opts.signal)) } })));
  opts.onStatus?.("Asking Claude…");
  const res = await client.beta.messages.create(
    {
      model: cfg.anthropicModel,
      max_tokens: 4000,
      system: SUGGEST_SYSTEM,
      output_config: { effort: "low", format: { type: "json_schema", schema: suggestSchema(job.mode, photoIds(job)) } },
      ...(FALLBACK_MODELS.has(cfg.anthropicModel) ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
      messages: [{ role: "user", content: [...images, { type: "text", text: suggestPrompt(job) }] }],
    },
    { signal: opts.signal },
  );
  if (res.stop_reason === "refusal") throw new Error("Claude declined this request.");
  const text = res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  return parseSuggestion(text, job.mode, photoIds(job));
}

// --- Chrome built-in Prompt API -----------------------------------------------------------------

interface LanguageModelSession {
  prompt(input: unknown, options?: { signal?: AbortSignal; responseConstraint?: unknown }): Promise<string>;
  destroy(): void;
}
interface LanguageModelStatic {
  availability(options?: unknown): Promise<"unavailable" | "downloadable" | "downloading" | "available">;
  create(options?: unknown): Promise<LanguageModelSession>;
}

const CHROME_OPTIONS = {
  expectedInputs: [{ type: "text", languages: ["en"] }, { type: "image" }],
  expectedOutputs: [{ type: "text", languages: ["en"] }],
};

const languageModel = (): LanguageModelStatic | null => (globalThis as { LanguageModel?: LanguageModelStatic }).LanguageModel ?? null;

export type ChromeStatus = "missing" | "unavailable" | "downloadable" | "downloading" | "available";

/** Whether this browser has the on-device model. "missing": no Prompt API at all (hide the option). */
export async function chromeStatus(): Promise<ChromeStatus> {
  const lm = languageModel();
  if (!lm) return "missing";
  try {
    return await lm.availability(CHROME_OPTIONS);
  } catch {
    return "unavailable";
  }
}

/** Create a session; the first call downloads the model, so call it from a click. */
export async function chromeSession(signal?: AbortSignal, onProgress?: (fraction: number) => void): Promise<LanguageModelSession> {
  const lm = languageModel();
  if (!lm) throw new Error("This browser has no on-device model.");
  return lm.create({
    ...CHROME_OPTIONS,
    initialPrompts: [{ role: "system", content: SUGGEST_SYSTEM }],
    signal,
    monitor(m: EventTarget) {
      m.addEventListener("downloadprogress", (e) => onProgress?.((e as Event & { loaded: number }).loaded));
    },
  });
}

async function runChrome(job: SuggestJob, opts: RunOptions): Promise<RunResult> {
  const status = await chromeStatus();
  if (status === "missing" || status === "unavailable") throw new Error("Chrome's on-device model is not available in this browser.");
  const session = await chromeSession(opts.signal, (f) => opts.onStatus?.(`Downloading the on-device model… ${Math.round(f * 100)}%`));
  try {
    opts.onStatus?.("Loading photos…");
    const images = await Promise.all(job.photos.map(async (p) => ({ type: "image", value: await photoBlob(p.id, opts.signal) })));
    opts.onStatus?.("Thinking on this device…");
    const text = await session.prompt([{ role: "user", content: [{ type: "text", value: suggestPrompt(job) }, ...images] }], {
      signal: opts.signal,
      responseConstraint: suggestSchema(job.mode, photoIds(job)),
    });
    return parseSuggestion(text, job.mode, photoIds(job));
  } finally {
    session.destroy();
  }
}

// --- Ollama on localhost ------------------------------------------------------------------------

export async function ollamaModels(url: string): Promise<string[]> {
  const res = await fetch(`${url.replace(/\/$/, "")}/api/tags`);
  if (!res.ok) throw new Error(`Ollama answered HTTP ${res.status}.`);
  const data = (await res.json()) as { models?: { name: string }[] };
  return (data.models ?? []).map((m) => m.name);
}

async function runOllama(job: SuggestJob, cfg: AiConfig, opts: RunOptions): Promise<RunResult> {
  opts.onStatus?.("Loading photos…");
  const images = await Promise.all(job.photos.map(async (p) => base64(await photoBlob(p.id, opts.signal))));
  opts.onStatus?.(`Asking ${cfg.ollamaModel}…`);
  let res: Response;
  try {
    res = await fetch(`${cfg.ollamaUrl.replace(/\/$/, "")}/api/chat`, {
      method: "POST",
      signal: opts.signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: cfg.ollamaModel,
        stream: false,
        format: suggestSchema(job.mode, photoIds(job)),
        messages: [
          { role: "system", content: SUGGEST_SYSTEM },
          { role: "user", content: suggestPrompt(job), images },
        ],
      }),
    });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw new Error(`Could not reach Ollama at ${cfg.ollamaUrl}. Is it running, and does OLLAMA_ORIGINS include ${location.origin}?`);
  }
  if (!res.ok) throw new Error(`Ollama answered HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = (await res.json()) as { message?: { content?: string } };
  return parseSuggestion(data.message?.content ?? "", job.mode, photoIds(job));
}

// --- Paired helper via the Worker queue -----------------------------------------------------------

interface QueuedRequest {
  id: string;
  status: "queued" | "working" | "done" | "failed" | "canceled";
  result: SuggestResult | null;
  error: string | null;
  helpersOnline?: number;
}

const HELPER_TIMEOUT_MS = 4 * 60_000;

async function runHelper(job: SuggestJob, opts: RunOptions): Promise<RunResult> {
  const req = await api<QueuedRequest>(`/api/posts/${job.postId}/suggest`, { json: { mode: job.mode, note: job.note ?? "", caption: job.caption } });
  const cancel = () => void api(`/api/suggest/requests/${req.id}`, { method: "DELETE" }).catch(() => undefined);
  opts.signal.addEventListener("abort", cancel, { once: true });
  opts.onStatus?.(req.helpersOnline ? "Waiting for your helper…" : "Queued. No helper is online right now; it runs when one connects.");
  const until = Date.now() + HELPER_TIMEOUT_MS;
  try {
    for (;;) {
      await new Promise((r) => setTimeout(r, 2000));
      if (opts.signal.aborted) throw new DOMException("Canceled", "AbortError");
      const r = await api<QueuedRequest>(`/api/suggest/requests/${req.id}`);
      if (r.status === "working") opts.onStatus?.("Your helper is working on it…");
      if (r.status === "done") return { ...(r.result ?? {}), postUpdated: true };
      if (r.status === "failed") throw new Error(r.error ?? "The helper could not make a suggestion.");
      if (r.status === "canceled") throw new DOMException("Canceled", "AbortError");
      if (Date.now() > until) {
        cancel();
        throw new Error("No answer from a helper after 4 minutes. Is it running?");
      }
    }
  } finally {
    opts.signal.removeEventListener("abort", cancel);
  }
}

/** Run the provider chosen in Settings → AI. */
export function runSuggestion(job: SuggestJob, opts: RunOptions): Promise<RunResult> {
  const cfg = getAiConfig();
  switch (cfg.provider) {
    case "anthropic":
      return runAnthropic(job, cfg, opts);
    case "chrome":
      return runChrome(job, opts);
    case "ollama":
      return runOllama(job, cfg, opts);
    case "helper":
      return runHelper(job, opts);
    default:
      return Promise.reject(new Error("AI suggestions are off. Turn a provider on in Settings → AI."));
  }
}
