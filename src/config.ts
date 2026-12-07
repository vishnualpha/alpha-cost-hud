// Config persistence. Non-secret bits (URL, workspaceId, UI prefs) go in the
// Tauri JS store; the API key goes in the OS keychain via Rust commands.

import { load, Store } from "@tauri-apps/plugin-store";
import { invoke } from "@tauri-apps/api/core";
import type { GatewayConfig } from "./gateway";

const STORE_FILE = "settings.json";

let storePromise: Promise<Store> | null = null;
function store(): Promise<Store> {
  if (!storePromise) storePromise = load(STORE_FILE);
  return storePromise;
}

/** The shared non-secret store, for other modules that persist small state. */
export const appStore = store;

/**
 * A connected observability tool (LangSmith / Langfuse / …) that traces are
 * read from for the cost-per-task-type slide. Keys live in the OS keychain
 * under `observability:<id>`; only the non-secret bits are stored here.
 */
export interface ObservabilityConfig {
  /** "langfuse" | "langsmith" */
  id: string;
  /** Base URL — Langfuse Cloud or self-host; empty for LangSmith (fixed URL). */
  baseUrl: string;
  /** Shown in Settings; the tool's own project name. */
  label: string;
  connected: boolean;
}

export interface Settings {
  baseUrl: string;
  workspaceId: string;
  workspaceName: string;
  clickThrough: boolean;
  demoMode: boolean;
  planMode: "subscription" | "api";
  /** Daily spend budget in USD. 0 = not set (no budget tracking). */
  dailyBudget: number;
  /**
   * Which provider API key the HUD reports on. null = all keys combined.
   * Stored as the provider's own key id (e.g. "apikey_…" / "key_…").
   */
  selectedKeyId: string | null;
  /**
   * Providers whose ADMIN key is saved (ids: anthropic | openai | openrouter).
   * The key itself is in the keychain under `provider:<id>`.
   */
  providers: string[];
  windowSize: "24h" | "7d";
  /** Connected observability tools; the trace slide only exists if one is set. */
  observability: ObservabilityConfig[];
}

const DEFAULTS: Settings = {
  baseUrl: "",
  workspaceId: "",
  workspaceName: "",
  clickThrough: false,
  demoMode: false,
  planMode: "subscription",
  dailyBudget: 0,
  selectedKeyId: null,
  providers: [],
  windowSize: "24h",
  observability: [],
};

export async function loadSettings(): Promise<Settings> {
  const s = await store();
  const saved = (await s.get<Partial<Settings>>("settings")) ?? {};
  return { ...DEFAULTS, ...saved };
}

export async function saveSettings(settings: Settings): Promise<void> {
  const s = await store();
  await s.set("settings", settings);
}

// ---- Direct provider keys (keychain, one account per provider) ----
function providerAccount(id: string): string {
  return `provider:${id}`;
}

export async function getProviderKey(id: string): Promise<string | null> {
  return invoke<string | null>("get_provider_key", { account: providerAccount(id) });
}

export async function saveProviderKey(id: string, key: string): Promise<void> {
  await invoke("save_provider_key", { account: providerAccount(id), key });
}

export async function clearProviderKey(id: string): Promise<void> {
  await invoke("clear_provider_key", { account: providerAccount(id) });
}

// ---- Observability tool keys (LangSmith / Langfuse), via the same keychain ----
// Stored under `observability:<id>` so they never sit in the JSON store.
export async function getObservabilityKey(id: string): Promise<string | null> {
  return invoke<string | null>("get_provider_key", { account: `observability:${id}` });
}

export async function saveObservabilityKey(id: string, key: string): Promise<void> {
  await invoke("save_provider_key", { account: `observability:${id}`, key });
}

export async function clearObservabilityKey(id: string): Promise<void> {
  await invoke("clear_provider_key", { account: `observability:${id}` });
}

export async function getApiKey(): Promise<string | null> {
  return invoke<string | null>("get_api_key");
}

export async function saveApiKey(key: string): Promise<void> {
  await invoke("save_api_key", { key });
}

export async function clearApiKey(): Promise<void> {
  await invoke("clear_api_key");
}

// A config is only usable once all three pieces are present.
export function toGatewayConfig(
  settings: Settings,
  apiKey: string | null,
): GatewayConfig | null {
  if (!settings.baseUrl || !settings.workspaceId || !apiKey) return null;
  return {
    // Normalize the scheme to lowercase — a capital "Https://" fails the Tauri
    // http-plugin capability URL match, silently blocking every gateway request.
    baseUrl: settings.baseUrl.replace(/^(https?):\/\//i, (_m, s) => `${s.toLowerCase()}://`),
    workspaceId: settings.workspaceId,
    apiKey,
  };
}
