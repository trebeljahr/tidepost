"use client";

import { MODE_LABEL, type SuggestMode, sameCaption } from "@starter/shared/suggest";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { type Post, api } from "../lib/api";
import { ANTHROPIC_MODELS, type ProviderId, clearAiConfig, setAiConfig, useAiConfig } from "../lib/ai/config";
import { type ChromeStatus, PROVIDER_LABEL, chromeSession, chromeStatus, ollamaModels, runSuggestion } from "../lib/ai/providers";
import { cn } from "../lib/cn";
import { wordDiff } from "../lib/diff";
import { relative } from "../lib/time";
import { Card, Notice, btn, btnPrimary, input } from "./ui";
import { showError } from "../lib/toast";

// --- editor -----------------------------------------------------------------------------------

/**
 * The "Suggest" row under the caption. Hidden while AI is off. Results never change the post:
 * a caption lands in `suggestion`, alt text is handed to the editor to show next to each input.
 */
export function SuggestBar({
  post,
  caption,
  onPost,
  onAlt,
}: {
  post: Post;
  caption: string;
  onPost: (p: Post) => void;
  onAlt: (alt: Record<string, string>) => void;
}): ReactNode {
  const cfg = useAiConfig();
  // Draft is never the default; it is an explicit choice.
  const [mode, setMode] = useState<SuggestMode>(caption.trim() ? "review" : "alt");
  const [note, setNote] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  
  const abort = useRef<AbortController | null>(null);

  useEffect(() => () => abort.current?.abort(), []);
  if (cfg.provider === "off") return null;

  const photos = post.items.filter((i) => i.hasPhoto);
  const needsPhotos = mode === "alt" || (mode === "draft" && !caption.trim() && !note.trim());
  const blocked = mode === "review" && !caption.trim() ? "Write a caption first, or pick another mode." : needsPhotos && !photos.length ? "Add a photo first." : null;

  const go = async () => {
    const ctrl = new AbortController();
    abort.current = ctrl;
    
    setNotes([]);
    setStatus("Starting…");
    try {
      const r = await runSuggestion(
        { postId: post.id, mode, caption, note, photos: photos.map((p) => ({ id: p.id, altText: p.altText })) },
        { signal: ctrl.signal, onStatus: setStatus },
      );
      setNotes(r.notes ?? []);
      if (r.alt) onAlt(r.alt);
      if (r.caption !== undefined) {
        if (sameCaption(r.caption, caption)) setNotes(["No changes suggested."]);
        else if (r.postUpdated) onPost(await api<Post>(`/api/posts/${post.id}`));
        else onPost(await api<Post>(`/api/posts/${post.id}/suggestion`, { method: "PUT", json: { suggestion: r.caption } }));
      } else if (r.postUpdated && mode !== "alt") onPost(await api<Post>(`/api/posts/${post.id}`));
    } catch (e) {
      if ((e as Error).name !== "AbortError") showError(e, "Suggestion");
    } finally {
      if (abort.current === ctrl) abort.current = null;
      setStatus(null);
    }
  };

  return (
    <div className="mt-3 space-y-2 rounded-md border border-zinc-800 p-3">
      <div className="flex flex-wrap items-center gap-2">
        {(["review", "alt", "draft"] as const).map((m) => (
          <button key={m} className={cn(btn, "px-2 py-1 text-xs", mode === m && "border-sky-500 text-sky-300")} onClick={() => setMode(m)} disabled={!!status}>
            {MODE_LABEL[m]}
          </button>
        ))}
        <span className="ml-auto text-xs text-zinc-500">{PROVIDER_LABEL[cfg.provider]}</span>
      </div>
      {mode === "draft" && <input className={cn(input, "py-1.5")} placeholder="What is this post about? (optional, helps the draft)" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />}
      <div className="flex flex-wrap items-center gap-2">
        {status ? (
          <>
            <button className={btn} onClick={() => abort.current?.abort()}>
              Cancel
            </button>
            <span className="text-sm text-zinc-400">{status}</span>
          </>
        ) : (
          <>
            <button className={btn} disabled={!!blocked} onClick={go}>
              Suggest
            </button>
            <span className="text-xs text-zinc-500">{blocked ?? "You see the suggestion first. Nothing changes until you take it."}</span>
          </>
        )}
      </div>
      {notes.length > 0 && (
        <ul className="list-disc pl-4 text-xs text-zinc-400">
          {notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** A caption suggestion shown as a diff against the editor text. */
export function SuggestionView({ post, caption, onTake, onDismiss }: { post: Post; caption: string; onTake: () => void; onDismiss: () => void }): ReactNode {
  // Once taken (the editor holds the suggestion), the diff is empty; the approve step says the rest.
  if (!post.suggestion || sameCaption(post.suggestion, caption)) return null;
  const parts = caption.trim() ? wordDiff(caption, post.suggestion) : [{ kind: "add" as const, text: post.suggestion }];
  return (
    <div className="mt-3 rounded-md border border-sky-900 bg-sky-950/30 p-3 text-sm">
      <p className="mb-1 text-xs text-sky-300">Suggested caption{post.source === "api" ? " (from an API client)" : ""}. It is only used if you take it.</p>
      <p className="whitespace-pre-wrap text-zinc-200">
        {parts.map((p, i) =>
          p.kind === "same" ? (
            <span key={i}>{p.text}</span>
          ) : p.kind === "add" ? (
            <ins key={i} className="mx-px rounded bg-emerald-900/60 px-0.5 text-emerald-100 no-underline">
              {p.text}
            </ins>
          ) : (
            <del key={i} className="mx-px rounded bg-rose-950/70 px-0.5 text-rose-300">
              {p.text}
            </del>
          ),
        )}
      </p>
      <div className="mt-2 flex gap-2">
        <button className={btnPrimary} onClick={onTake}>
          Use this caption
        </button>
        <button className={btn} onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </div>
  );
}

/** "Suggesting…" while a paired helper has requests for this post that it has not answered yet. */
export function SuggestingLine({ requests }: { requests: { mode: string; status: "queued" | "working" }[] }): ReactNode {
  const what = [...new Set(requests.map((r) => (r.mode === "alt" ? "alt text" : "a caption")))].join(" and ");
  const working = requests.some((r) => r.status === "working");
  return (
    <p className="mt-3 flex items-center gap-2 text-xs text-sky-300" role="status">
      <span className="h-2 w-2 flex-none animate-pulse rounded-full bg-sky-400" />
      {working ? `Suggesting ${what}…` : `Waiting for the paired helper to suggest ${what}…`}
    </p>
  );
}

/** Alt-text proposal under one photo's alt input. */
export function AltSuggestion({ text, onUse, onDismiss }: { text: string; onUse: () => void; onDismiss: () => void }): ReactNode {
  return (
    <div className="mt-1 flex items-start gap-2 rounded border border-sky-900 bg-sky-950/30 px-2 py-1 text-xs text-zinc-200">
      <span className="flex-1">
        <span className="text-sky-300">Suggested: </span>
        {text}
      </span>
      <button className="text-sky-300 hover:underline" onClick={onUse}>
        Use
      </button>
      <button className="text-zinc-500 hover:text-zinc-200" onClick={onDismiss} aria-label="Dismiss suggestion">
        ✕
      </button>
    </div>
  );
}

// --- Settings → AI --------------------------------------------------------------------------

interface Helper {
  id: string;
  name: string;
  created_at: number;
  last_used_at: number | null;
  online: boolean;
}

function ChromeOption({ status, onStatus }: { status: ChromeStatus; onStatus: (s: ChromeStatus) => void }): ReactNode {
  const [progress, setProgress] = useState<number | null>(null);
  
  if (status === "available") return <p className="text-xs text-zinc-500">The model is on this device. Photos and captions stay here.</p>;
  if (status === "unavailable") return <p className="text-xs text-zinc-500">Chrome says this device cannot run the model (it needs enough disk space, memory and a supported GPU or CPU).</p>;
  return (
    <div className="space-y-1">
      <p className="text-xs text-zinc-500">Chrome downloads the model once (several GB). After that, photos and captions never leave this device.</p>
      <button
        className={btn}
        disabled={progress !== null}
        onClick={async () => {
          setProgress(0);
          try {
            (await chromeSession(undefined, setProgress)).destroy();
            onStatus(await chromeStatus());
          } catch (e) {
            showError(e, "Downloading the model");
          } finally {
            setProgress(null);
          }
        }}
      >
        {progress !== null ? `Downloading… ${Math.round(progress * 100)}%` : status === "downloading" ? "Continue the download" : "Download the model"}
      </button>
    </div>
  );
}

function OllamaOption(): ReactNode {
  const cfg = useAiConfig();
  const [check, setCheck] = useState<{ tone: "info" | "error"; text: string } | null>(null);
  const origin = typeof location === "undefined" ? "" : location.origin;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <input className={cn(input, "max-w-xs py-1.5")} value={cfg.ollamaUrl} onChange={(e) => setAiConfig({ ollamaUrl: e.target.value })} aria-label="Ollama address" />
        <input className={cn(input, "max-w-[12rem] py-1.5")} value={cfg.ollamaModel} onChange={(e) => setAiConfig({ ollamaModel: e.target.value })} aria-label="Ollama model" placeholder="gemma3" />
        <button
          className={btn}
          onClick={async () => {
            try {
              const models = await ollamaModels(cfg.ollamaUrl);
              const has = models.some((m) => m === cfg.ollamaModel || m.startsWith(`${cfg.ollamaModel}:`));
              setCheck(has ? { tone: "info", text: `Connected. ${cfg.ollamaModel} is installed.` } : { tone: "error", text: `Connected, but ${cfg.ollamaModel} is not installed. Run: ollama pull ${cfg.ollamaModel}` });
            } catch {
              setCheck({ tone: "error", text: "Could not reach Ollama. Check that it runs and allows this page (see below)." });
            }
          }}
        >
          Test
        </button>
      </div>
      <p className="text-xs text-zinc-500">
        Use a model that reads images (gemma3, llava, qwen2.5vl). Ollama only answers pages it trusts; start it with{" "}
        <code className="text-zinc-300">OLLAMA_ORIGINS={origin} ollama serve</code>. Chrome may ask once whether this page may reach apps on your computer.
      </p>
      {check && <Notice tone={check.tone}>{check.text}</Notice>}
    </div>
  );
}

function HelperOption({ pairCode }: { pairCode?: string }): ReactNode {
  const [helpers, setHelpers] = useState<Helper[]>([]);
  const [code, setCode] = useState(pairCode ?? "");
  const [msg, setMsg] = useState<{ tone: "info" | "error"; text: string } | null>(null);
  const origin = typeof location === "undefined" ? "" : location.origin;

  const load = useCallback(() => {
    api<{ helpers: Helper[] }>("/api/helpers").then((r) => setHelpers(r.helpers), () => undefined);
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [load]);

  return (
    <div className="space-y-3">
      <div>
        <p className="mb-1 text-xs text-zinc-500">On a computer where you are signed in to Claude Code (or another AI CLI), run:</p>
        <code className="block break-all rounded bg-zinc-900 px-2 py-1 text-xs text-emerald-300">npx tidepost-helper {origin}</code>
        <p className="mt-1 text-xs text-zinc-500">It shows a code. Type it here and allow it. The helper can only answer suggestion requests; it cannot read your other posts, approve or publish.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <input className={cn(input, "max-w-[10rem] py-1.5 font-mono uppercase")} placeholder="ABCD-EFGH" value={code} onChange={(e) => setCode(e.target.value)} aria-label="Code from the helper" />
        <button
          className={btnPrimary}
          disabled={code.replace(/[^a-z0-9]/gi, "").length !== 8}
          onClick={async () => {
            setMsg(null);
            try {
              const r = await api<{ name: string }>("/api/pair/allow", { json: { userCode: code } });
              setCode("");
              setMsg({ tone: "info", text: `Allowed "${r.name}". It connects within a few seconds.` });
              setTimeout(load, 4000);
            } catch (e) {
              setMsg({ tone: "error", text: e instanceof Error ? e.message : String(e) });
            }
          }}
        >
          Allow
        </button>
      </div>
      {msg && <Notice tone={msg.tone}>{msg.text}</Notice>}
      {helpers.length > 0 && (
        <ul className="space-y-1 text-sm">
          {helpers.map((h) => (
            <li key={h.id} className="flex items-center gap-2 text-zinc-300">
              <span className={cn("h-2 w-2 rounded-full", h.online ? "bg-emerald-400" : "bg-zinc-600")} />
              <span className="flex-1">
                {h.name} <span className="text-xs text-zinc-500">{h.online ? "online" : `last seen ${h.last_used_at ? relative(h.last_used_at) : "never"}`}</span>
              </span>
              <button className="text-xs text-zinc-500 hover:text-rose-300" onClick={async () => (await api(`/api/tokens/${h.id}`, { method: "DELETE" }), load())}>
                remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * The instance-wide switch: when a draft gets photos, the Worker asks a paired helper for alt text
 * and a caption on its own. Off by default. Saved on the server, since helpers are paired to it.
 */
function AutoSuggestOption(): ReactNode {
  const [auto, setAuto] = useState<{ on: boolean; helpers: number; helpersOnline: number } | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    api<{ on: boolean; helpers: number; helpersOnline: number }>("/api/suggest/auto").then(setAuto, () => setAuto(null));
  }, []);
  if (!auto) return null;
  return (
    <div className="mt-3 rounded-md border border-zinc-800 p-3">
      <label className="flex cursor-pointer items-start gap-2">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={auto.on}
          disabled={saving}
          onChange={async (e) => {
            setSaving(true);
            try {
              setAuto(await api("/api/suggest/auto", { method: "PUT", json: { on: e.target.checked } }));
            } catch (err) {
              showError(err, "Saving");
            } finally {
              setSaving(false);
            }
          }}
        />
        <span>
          <span className="block text-sm text-zinc-100">Suggest on new photos</span>
          <span className="block text-xs text-zinc-500">
            When a draft gets photos, a paired helper writes alt text, and a caption if the draft has none, without a Suggest tap. You still see each suggestion first and take it with one tap. This applies to every device.
            {auto.helpers === 0 && " No helper is paired yet."}
          </span>
        </span>
      </label>
    </div>
  );
}

const OPTIONS: { id: ProviderId; title: string; detail: string }[] = [
  { id: "off", title: "Off", detail: "No suggestions. Nothing is sent anywhere." },
  { id: "anthropic", title: "Your Anthropic API key", detail: "This browser sends the caption and photos straight to Anthropic. Billed to your Anthropic account." },
  { id: "chrome", title: "Chrome on-device model", detail: "Gemini Nano, built into Chrome. Runs on this device; nothing leaves it." },
  { id: "ollama", title: "Ollama on this computer", detail: "A model you run yourself with Ollama. Nothing leaves your computer." },
  { id: "helper", title: "Paired helper", detail: "A small program on your computer runs your own Claude Code login (or another AI CLI) and answers requests." },
];

export function AiSettings({ pairCode }: { pairCode?: string }): ReactNode {
  const cfg = useAiConfig();
  const [chrome, setChrome] = useState<ChromeStatus | null>(null);
  useEffect(() => {
    chromeStatus().then(setChrome, () => setChrome("missing"));
  }, []);
  useEffect(() => {
    if (pairCode && cfg.provider !== "helper") setAiConfig({ provider: "helper" });
  }, [pairCode, cfg.provider]);

  // The on-device option only appears where Chrome offers the Prompt API.
  const options = OPTIONS.filter((o) => o.id !== "chrome" || (chrome && chrome !== "missing") || cfg.provider === "chrome");

  return (
    <Card>
      <h2 className="mb-1 font-medium text-zinc-100">AI suggestions</h2>
      <p className="mb-3 text-sm text-zinc-400">
        Optional help with captions and alt text. Suggestions appear next to your text; nothing changes until you take it, and approving stays your own tap. tidepost has no AI service of its own: you pick one below. This choice is saved in
        this browser only.
      </p>
      <div className="space-y-2">
        {options.map((o) => (
          <div key={o.id} className={cn("rounded-md border p-3", cfg.provider === o.id ? "border-sky-700 bg-sky-950/20" : "border-zinc-800")}>
            <label className="block cursor-pointer">
              <span className="flex items-center gap-2">
                <input type="radio" name="ai-provider" checked={cfg.provider === o.id} onChange={() => setAiConfig({ provider: o.id })} />
                <span className="text-sm text-zinc-100">{o.title}</span>
              </span>
              <span className="mt-0.5 block pl-6 text-xs text-zinc-500">{o.detail}</span>
            </label>
            {cfg.provider === o.id && o.id !== "off" && (
              <div className="mt-3 pl-6">
                {o.id === "anthropic" && (
                  <div className="space-y-2">
                    <div className="flex flex-wrap gap-2">
                      <input
                        className={cn(input, "max-w-sm py-1.5")}
                        type="password"
                        autoComplete="off"
                        placeholder="sk-ant-…"
                        value={cfg.anthropicKey}
                        onChange={(e) => setAiConfig({ anthropicKey: e.target.value })}
                        aria-label="Anthropic API key"
                      />
                      <select className={cn(input, "max-w-xs py-1.5")} value={cfg.anthropicModel} onChange={(e) => setAiConfig({ anthropicModel: e.target.value })} aria-label="Model">
                        {ANTHROPIC_MODELS.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <p className="text-xs text-zinc-500">
                      The key is kept in this browser&apos;s storage and sent only to api.anthropic.com; your tidepost server never sees it. Anyone who can use this browser profile can read it. Create a key with a spending limit at
                      console.anthropic.com.
                    </p>
                  </div>
                )}
                {o.id === "chrome" && chrome && chrome !== "missing" && <ChromeOption status={chrome} onStatus={setChrome} />}
                {o.id === "chrome" && chrome === "missing" && <p className="text-xs text-zinc-500">This browser has no on-device model.</p>}
                {o.id === "ollama" && <OllamaOption />}
                {o.id === "helper" && <HelperOption pairCode={pairCode} />}
              </div>
            )}
          </div>
        ))}
      </div>
      <AutoSuggestOption />
      {(cfg.anthropicKey || cfg.provider !== "off") && (
        <button className="mt-3 text-xs text-zinc-500 hover:text-rose-300" onClick={clearAiConfig}>
          Turn off and forget the key
        </button>
      )}
    </Card>
  );
}
