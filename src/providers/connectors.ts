import { fetch } from "@tauri-apps/plugin-http";
import { invoke } from "@tauri-apps/api/core";
import type {
  ProviderConnector,
  ProviderResult,
  ProviderId,
  KeyUsageRow,
  KeyUsageResult,
} from "./types";

// ---- Per-API-key usage → cost ----
//
// IMPORTANT: neither provider reports cost per API key. Anthropic's
// /v1/organizations/cost_report groups only by description|workspace_id;
// OpenAI's /v1/organization/costs only by line_item|project_id. Both DO report
// TOKENS per key, so we group usage by (api_key_id, model) and price it through
// the bundled pricing.json via the Rust `price_usage` command — one pricing
// table for the whole app, and the same one the local-agent numbers use.

interface UsageBlock {
  model: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}
interface PricedBlock {
  cost: number;
  priced: boolean;
}

async function priceBlocks(items: UsageBlock[]): Promise<PricedBlock[]> {
  if (items.length === 0) return [];
  return invoke<PricedBlock[]>("price_usage", { items });
}

/**
 * Price (day, keyId, model) blocks and emit one row each. Kept at day grain so
 * the UI can window by Today / Week / Month without another API round trip.
 */
async function toKeyRows(
  provider: ProviderId,
  raw: Array<{ keyId: string; day: string; block: UsageBlock }>,
  names: Map<string, string>,
): Promise<KeyUsageRow[]> {
  const priced = await priceBlocks(raw.map((r) => r.block));
  return raw.map((r, i) => {
    const p = priced[i] ?? { cost: 0, priced: false };
    const b = r.block;
    return {
      provider,
      keyId: r.keyId,
      name: names.get(r.keyId) ?? null,
      day: r.day,
      model: b.model,
      tokens: b.input + b.output + b.cache_read + b.cache_write,
      cost: p.cost,
      priced: p.priced,
    };
  });
}

/** Start of the window, `days` back, as a UTC-day-aligned instant. */
function windowStart(days: number): Date {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - (days - 1));
  return d;
}

function keyFail(provider: ProviderId, error: string): KeyUsageResult {
  return { provider, rows: [], ok: false, error };
}

// Key NAMES change far more slowly than usage does. The usage poll runs every
// minute; re-listing the org's keys (and, on OpenAI, every project's keys) at
// that rate would multiply admin-API calls for data that's effectively static.
// Cache names per provider and refresh them on their own slower clock — or
// immediately when an id shows up that we can't name yet.
const NAME_TTL_MS = 30 * 60_000;
const nameCache = new Map<ProviderId, { names: Map<string, string>; at: number }>();

function cachedNames(provider: ProviderId, needed: string[]): Map<string, string> | null {
  const hit = nameCache.get(provider);
  if (!hit) return null;
  if (Date.now() - hit.at > NAME_TTL_MS) return null;
  // A key we've never seen (new key, or first usage) forces a refresh so it
  // doesn't sit there showing a raw id for up to half an hour.
  if (needed.some((id) => id !== "console" && !hit.names.has(id))) return null;
  return hit.names;
}

function storeNames(provider: ProviderId, names: Map<string, string>) {
  nameCache.set(provider, { names, at: Date.now() });
}

/** RFC 3339 (Anthropic) or unix seconds (OpenAI) → UTC YYYY-MM-DD. */
function bucketDay(v: string | number | undefined): string {
  if (typeof v === "number") return new Date(v * 1000).toISOString().slice(0, 10);
  if (typeof v === "string") return v.slice(0, 10);
  return "";
}

// Start-of-today as a UNIX timestamp (seconds), local time.
function startOfTodayUnix(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

async function safe<T>(fn: () => Promise<T>): Promise<T | { __err: string }> {
  try {
    return await fn();
  } catch (e) {
    return { __err: e instanceof Error ? e.message : "request failed" };
  }
}

function fail(provider: ProviderId, error: string): ProviderResult {
  return { provider, spendToday: null, creditsRemaining: null, ok: false, error };
}

// ---- Anthropic: Usage & Cost Admin API ----
// GET /v1/organizations/cost_report — needs an Admin key (sk-ant-admin-…).
// Docs: platform.claude.com/docs/en/api/admin/cost_report
const anthropic: ProviderConnector = {
  id: "anthropic",
  label: "Anthropic",
  keyHint: "Admin key — sk-ant-admin-…",
  keyUrl: "https://platform.claude.com/settings/admin-keys",
  async fetchUsage(apiKey, signal) {
    const start = startOfTodayUnix();
    const url = `https://api.anthropic.com/v1/organizations/cost_report?starting_at=${start}&bucket_width=1d`;
    const res = await safe(() =>
      fetch(url, {
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        signal,
      }),
    );
    if ("__err" in res) return fail("anthropic", res.__err);
    if (res.status === 401 || res.status === 403)
      return fail("anthropic", "Unauthorized — needs an Admin key");
    if (!res.ok) return fail("anthropic", `HTTP ${res.status}`);

    const body = (await res.json()) as {
      data?: Array<{ results?: Array<{ amount?: number; cost?: number }> }>;
    };
    // Sum cost across buckets/results (amounts are USD).
    let spend = 0;
    for (const bucket of body.data ?? []) {
      for (const r of bucket.results ?? []) {
        spend += Number(r.amount ?? r.cost ?? 0);
      }
    }
    return {
      provider: "anthropic",
      spendToday: spend,
      creditsRemaining: null,
      ok: true,
    };
  },

  // Per-key tokens come from the MESSAGES USAGE report — the cost report can't
  // group by api_key_id. Names come from the org's key list.
  // Docs: /v1/organizations/usage_report/messages, /v1/organizations/api_keys
  async fetchKeyUsage(apiKey, days, signal) {
    const headers = { "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
    const start = windowStart(days).toISOString();
    const url =
      `https://api.anthropic.com/v1/organizations/usage_report/messages` +
      `?starting_at=${encodeURIComponent(start)}&bucket_width=1d&limit=31` +
      `&group_by[]=api_key_id&group_by[]=model`;

    const res = await safe(() => fetch(url, { headers, signal }));
    if ("__err" in res) return keyFail("anthropic", res.__err);
    if (res.status === 401 || res.status === 403)
      return keyFail("anthropic", "Unauthorized — needs an Admin key");
    if (!res.ok) return keyFail("anthropic", `HTTP ${res.status}`);

    const body = (await res.json()) as {
      data?: Array<{
        starting_at?: string;
        results?: Array<{
          api_key_id?: string | null;
          model?: string | null;
          uncached_input_tokens?: number;
          output_tokens?: number;
          cache_read_input_tokens?: number;
          cache_creation?: {
            ephemeral_1h_input_tokens?: number;
            ephemeral_5m_input_tokens?: number;
          };
        }>;
      }>;
    };

    const raw: Array<{ keyId: string; day: string; block: UsageBlock }> = [];
    for (const bucket of body.data ?? []) {
      const day = bucketDay(bucket.starting_at);
      for (const r of bucket.results ?? []) {
        // Anthropic: "API usage from the Workbench is not associated with an API
        // key, so api_key_id will be null even when grouping by that dimension."
        // Bucket it rather than dropping it, or per-key totals won't reconcile.
        const keyId = r.api_key_id ?? "console";
        const cc = r.cache_creation ?? {};
        raw.push({
          keyId,
          day,
          block: {
            model: r.model ?? "unknown",
            input: Number(r.uncached_input_tokens ?? 0),
            output: Number(r.output_tokens ?? 0),
            cache_read: Number(r.cache_read_input_tokens ?? 0),
            cache_write:
              Number(cc.ephemeral_1h_input_tokens ?? 0) +
              Number(cc.ephemeral_5m_input_tokens ?? 0),
          },
        });
      }
    }

    // Resolve ids → names, from cache when we can. Best-effort: an unnamed key
    // still shows its id rather than disappearing.
    const seen = raw.map((r) => r.keyId);
    let names = cachedNames("anthropic", seen);
    if (!names) {
      names = new Map<string, string>();
      const keyList = await safe(() =>
        fetch("https://api.anthropic.com/v1/organizations/api_keys?limit=1000", {
          headers,
          signal,
        }),
      );
      if (!("__err" in keyList) && keyList.ok) {
        const kb = (await keyList.json()) as {
          data?: Array<{ id?: string; name?: string }>;
        };
        for (const k of kb.data ?? []) if (k.id && k.name) names.set(k.id, k.name);
      }
      names.set("console", "Workbench (no key)");
      storeNames("anthropic", names);
    }

    return { provider: "anthropic", rows: await toKeyRows("anthropic", raw, names), ok: true };
  },
};

// ---- OpenAI: Costs API ----
// GET /v1/organization/costs — needs an Admin key (sk-admin-…).
const openai: ProviderConnector = {
  id: "openai",
  label: "OpenAI",
  keyHint: "Admin key — sk-admin-…",
  keyUrl: "https://platform.openai.com/settings/organization/admin-keys",
  async fetchUsage(apiKey, signal) {
    // OpenAI buckets are UTC-day aligned. Start from 00:00 UTC of the current
    // day and request a few buckets so we capture the whole day regardless of
    // the user's timezone offset. amount.value comes back as a STRING.
    const now = new Date();
    const utcMidnight = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) / 1000);
    const url = `https://api.openai.com/v1/organization/costs?start_time=${utcMidnight}&bucket_width=1d&limit=2`;
    const res = await safe(() =>
      fetch(url, { headers: { Authorization: `Bearer ${apiKey}` }, signal }),
    );
    if ("__err" in res) return fail("openai", res.__err);
    if (res.status === 401 || res.status === 403)
      return fail("openai", "Unauthorized — needs an Admin key");
    if (!res.ok) return fail("openai", `HTTP ${res.status}`);

    const body = (await res.json()) as {
      data?: Array<{ results?: Array<{ amount?: { value?: string | number } }> }>;
    };
    let spend = 0;
    for (const bucket of body.data ?? []) {
      for (const r of bucket.results ?? []) {
        spend += Number(r.amount?.value ?? 0);
      }
    }
    return { provider: "openai", spendToday: spend, creditsRemaining: null, ok: true };
  },

  // Per-key tokens come from the COMPLETIONS USAGE endpoint — /organization/costs
  // can only group by line_item|project_id, not api_key_id. Names require walking
  // projects, since key listing is per-project.
  async fetchKeyUsage(apiKey, days, signal) {
    const headers = { Authorization: `Bearer ${apiKey}` };
    const start = Math.floor(windowStart(days).getTime() / 1000);
    const url =
      `https://api.openai.com/v1/organization/usage/completions` +
      `?start_time=${start}&bucket_width=1d&limit=31` +
      `&group_by[]=api_key_id&group_by[]=model&group_by[]=project_id`;

    const res = await safe(() => fetch(url, { headers, signal }));
    if ("__err" in res) return keyFail("openai", res.__err);
    if (res.status === 401 || res.status === 403)
      return keyFail("openai", "Unauthorized — needs an Admin key");
    if (!res.ok) return keyFail("openai", `HTTP ${res.status}`);

    const body = (await res.json()) as {
      data?: Array<{
        start_time?: number;
        results?: Array<{
          api_key_id?: string | null;
          project_id?: string | null;
          model?: string | null;
          input_tokens?: number;
          output_tokens?: number;
          input_cached_tokens?: number;
        }>;
      }>;
    };

    const raw: Array<{ keyId: string; day: string; block: UsageBlock }> = [];
    const projects = new Set<string>();
    for (const bucket of body.data ?? []) {
      const day = bucketDay(bucket.start_time);
      for (const r of bucket.results ?? []) {
        const keyId = r.api_key_id ?? "console";
        if (r.project_id) projects.add(r.project_id);
        // OpenAI's input_tokens INCLUDES the cached subset; split them so the
        // cached portion is priced at the cheaper cache-read rate.
        const cached = Number(r.input_cached_tokens ?? 0);
        const input = Math.max(0, Number(r.input_tokens ?? 0) - cached);
        raw.push({
          keyId,
          day,
          block: {
            model: r.model ?? "unknown",
            input,
            output: Number(r.output_tokens ?? 0),
            cache_read: cached,
            cache_write: 0,
          },
        });
      }
    }

    // Key names live per-project, so resolve only the projects that actually
    // appear in this window rather than listing the whole org — and only when
    // the cache can't already name every key we saw.
    const seen = raw.map((r) => r.keyId);
    let names = cachedNames("openai", seen);
    if (!names) {
      names = new Map<string, string>();
      for (const pid of projects) {
        const kl = await safe(() =>
          fetch(
            `https://api.openai.com/v1/organization/projects/${encodeURIComponent(pid)}/api_keys?limit=100`,
            { headers, signal },
          ),
        );
        if ("__err" in kl || !kl.ok) continue;
        const kb = (await kl.json()) as { data?: Array<{ id?: string; name?: string }> };
        for (const k of kb.data ?? []) if (k.id && k.name) names.set(k.id, k.name);
      }
      names.set("console", "Dashboard (no key)");
      storeNames("openai", names);
    }

    return { provider: "openai", rows: await toKeyRows("openai", raw, names), ok: true };
  },
};

// ---- OpenRouter: credits/key ----
// GET /api/v1/credits — total_credits & total_usage; balance = difference.
const openrouter: ProviderConnector = {
  id: "openrouter",
  label: "OpenRouter",
  keyHint: "Any API key — sk-or-… (works without admin)",
  keyUrl: "https://openrouter.ai/keys",
  async fetchUsage(apiKey, signal) {
    const res = await safe(() =>
      fetch("https://openrouter.ai/api/v1/credits", {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal,
      }),
    );
    if ("__err" in res) return fail("openrouter", res.__err);
    if (res.status === 401 || res.status === 403)
      return fail("openrouter", "Unauthorized — check the key");
    if (!res.ok) return fail("openrouter", `HTTP ${res.status}`);

    const body = (await res.json()) as {
      data?: { total_credits?: number; total_usage?: number };
    };
    const credits = Number(body.data?.total_credits ?? 0);
    const usage = Number(body.data?.total_usage ?? 0);
    return {
      provider: "openrouter",
      // OpenRouter's credits endpoint is lifetime, not per-day; expose the
      // remaining balance rather than a bogus "today" number.
      spendToday: null,
      creditsRemaining: Math.max(0, credits - usage),
      ok: true,
    };
  },
};

export const CONNECTORS: Record<ProviderId, ProviderConnector> = {
  anthropic,
  openai,
  openrouter,
};

export const CONNECTOR_LIST = Object.values(CONNECTORS);
