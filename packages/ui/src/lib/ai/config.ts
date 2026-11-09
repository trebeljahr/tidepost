"use client";

// Which AI provider the person turned on, kept in this browser only. Nothing here goes to the
// tidepost server: an Anthropic key stays in localStorage and is sent only to api.anthropic.com.
import { useSyncExternalStore } from "react";

export type ProviderId = "off" | "anthropic" | "chrome" | "ollama" | "helper";

export const ANTHROPIC_MODELS = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5 (best results)" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5 (faster, half the price)" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5 (fastest, cheapest)" },
] as const;

export interface AiConfig {
  provider: ProviderId;
  anthropicKey: string;
  anthropicModel: string;
  ollamaUrl: string;
  ollamaModel: string;
}

export const DEFAULT_AI: AiConfig = {
  provider: "off",
  anthropicKey: "",
  anthropicModel: ANTHROPIC_MODELS[0].id,
  ollamaUrl: "http://localhost:11434",
  ollamaModel: "gemma3",
};

const KEY = "tidepost.ai.v1";
const listeners = new Set<() => void>();
let cache: AiConfig | null = null;

function read(): AiConfig {
  if (cache) return cache;
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(KEY);
    cache = { ...DEFAULT_AI, ...(raw ? (JSON.parse(raw) as Partial<AiConfig>) : {}) };
  } catch {
    cache = { ...DEFAULT_AI };
  }
  return cache;
}

export function getAiConfig(): AiConfig {
  return read();
}

export function setAiConfig(patch: Partial<AiConfig>): void {
  cache = { ...read(), ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(cache));
  } catch {
    // Private windows may refuse storage; the setting then lasts until the tab closes.
  }
  for (const l of listeners) l();
}

/** Forget the key and switch everything off. */
export function clearAiConfig(): void {
  cache = { ...DEFAULT_AI };
  try {
    localStorage.removeItem(KEY);
  } catch {
    // see setAiConfig
  }
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  const onStorage = (e: StorageEvent) => {
    if (e.key === KEY) {
      cache = null;
      l();
    }
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(l);
    window.removeEventListener("storage", onStorage);
  };
}

export function useAiConfig(): AiConfig {
  return useSyncExternalStore(subscribe, read, () => DEFAULT_AI);
}
