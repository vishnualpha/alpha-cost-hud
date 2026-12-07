// Direct provider spend, read with an ADMIN key.
//
// Each provider's own cost API is the source of truth for dollars: what the
// provider says it billed, per day and per model. Rows stay at (day, model)
// grain so Today / Week / Month is a client-side filter, with no refetch.
// Keys live in the OS keychain under `provider:<id>`; all calls go through
// Tauri's HTTP plugin.
//
//   Anthropic   /v1/organizations/cost_report           (sk-ant-admin…)
//   OpenAI      /v1/organization/costs                  (sk-admin…)
//   OpenRouter  /api/v1/activity + /api/v1/credits      (management key)

import { fetch } from "@tauri-apps/plugin-http";
import type { TimeRange } from "./localAgents";
import { RANGE_DAYS } from "./localAgents";

export type ProviderId = "anthropic" | "openai" | "openrouter";

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  /** Placeholder for the key field. */
  keyHint: string;
  /** Where the user creates the key. */
  keyUrl: string;
  /** Prefix a pasted key must start with; a normal API key can't read costs. */
  keyPrefix: string;
  /** Shown when the pasted key has the wrong prefix. */
  wrongKey: string;
}

export const PROVIDERS: ProviderInfo[] = [
  {
    id: "anthropic",
    label: "Anthropic",
    keyHint: "Admin key — sk-ant-admin…",
    keyUrl: "https://platform.claude.com/settings/admin-keys",
    keyPrefix: "sk-ant-admin",
    wrongKey: "That is a normal API key. Costs need an Admin key (sk-ant-admin…).",
  },
  {
    id: "openai",
    label: "OpenAI",
    keyHint: "Admin key — sk-admin…",
    keyUrl: "https://platform.openai.com/settings/organization/admin-keys",
    keyPrefix: "sk-admin",
    wrongKey: "That is a normal API key. Costs need an Admin key (sk-admin…).",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    keyHint: "Management key — sk-or-v1-…",
    keyUrl: "https://openrouter.ai/settings/management-keys",
    keyPrefix: "sk-or-",
    wrongKey: "That does not look like an OpenRouter key (sk-or-…).",
  },
];

export function providerInfo(id: string): ProviderInfo | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

/** One day's billed spend on one model. */
export interface SpendRow {
  /** UTC day, YYYY-MM-DD — every provider buckets on UTC days. */
  day: string;
  model: string;
  /** USD, as billed by the provider. */
  cost: number;
  /** Tokens, when the provider reports them for this model; else 0. */
  tokens: number;
}

export interface ProviderSpend {
  provider: ProviderId;
  ok: boolean;
  error?: string;
  rows: SpendRow[];
  /** Prepaid credit left, where the provider has a balance (OpenRouter). */
  creditsRemaining: number | null;
  /** True when the provider's data stops at yesterday (OpenRouter activity). */
  excludesToday: boolean;
}

const HISTORY_DAYS = 30;
const MAX_PAGES = 6;

function fail(provider: ProviderId, error: string): ProviderSpend {
  return { provider, ok: false, error, rows: [], creditsRemaining: null, excludesToday: false };
}

/** 00:00 UTC, `days - 1` days back — the first bucket of a `days`-long window. */
function utcWindowStart(days: number): Date {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - (days - 1));
  return d;
}

function httpError(label: string, status: number): string {
  if (status === 401 || status === 403) return `${label} rejected the key — it must be an admin key`;
  if (status === 429) return `${label} rate limit — will retry`;
  return `${label} HTTP ${status}`;
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Walk a paginated bucket report. Both Anthropic and OpenAI return
 * `{ data: [bucket…], has_more, next_page }` and take the cursor as `page`.
 */
async function pagedBuckets<B>(
  label: string,
  baseUrl: string,
  headers: Record<string, string>,
): Promise<B[]> {
  const out: B[] = [];
  let page: string | null = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const url: string = page ? `${baseUrl}&page=${encodeURIComponent(page)}` : baseUrl;
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(httpError(label, res.status));
    const body = (await res.json()) as { data?: B[]; has_more?: boolean; next_page?: string | null };
    out.push(...(body.data ?? []));
    if (!body.has_more || !body.next_page) break;
    page = body.next_page;
  }
  return out;
}

/** Add tokens to rows by (day, model); a model with usage but no cost row is skipped. */
function addTokens(rows: Map<string, SpendRow>, day: string, model: string, tokens: number) {
  const r = rows.get(`${day}|${model}`);
  if (r) r.tokens += tokens;
}

function addCost(rows: Map<string, SpendRow>, day: string, model: string, cost: number) {
  if (!day) return;
  const key = `${day}|${model}`;
  const r = rows.get(key);
  if (r) r.cost += cost;
  else rows.set(key, { day, model, cost, tokens: 0 });
}

// ---- Anthropic ----
async function anthropicSpend(key: string): Promise<ProviderSpend> {
  const headers = { "x-api-key": key, "anthropic-version": "2023-06-01" };
  const start = encodeURIComponent(utcWindowStart(HISTORY_DAYS).toISOString());
  const base = "https://api.anthropic.com/v1/organizations";

  type CostBucket = {
    starting_at?: string;
    results?: Array<{ amount?: string | number; model?: string | null; cost_type?: string | null }>;
  };
  const costs = await pagedBuckets<CostBucket>(
    "Anthropic",
    `${base}/cost_report?starting_at=${start}&bucket_width=1d&limit=31&group_by[]=description`,
    headers,
  );
  const rows = new Map<string, SpendRow>();
  for (const b of costs) {
    const day = (b.starting_at ?? "").slice(0, 10);
    for (const r of b.results ?? []) {
      // `amount` is a decimal string in CENTS ("123.45" = $1.23). Non-token
      // costs (web search, code execution) carry no model.
      const model = r.model ?? (r.cost_type && r.cost_type !== "tokens" ? r.cost_type.replace(/_/g, " ") : "other");
      addCost(rows, day, model, num(r.amount) / 100);
    }
  }

  // Tokens per model are a separate report. Best-effort: dollars still show
  // if this one fails.
  type UsageBucket = {
    starting_at?: string;
    results?: Array<{
      model?: string | null;
      uncached_input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation?: { ephemeral_1h_input_tokens?: number; ephemeral_5m_input_tokens?: number };
    }>;
  };
  try {
    const usage = await pagedBuckets<UsageBucket>(
      "Anthropic",
      `${base}/usage_report/messages?starting_at=${start}&bucket_width=1d&limit=31&group_by[]=model`,
      headers,
    );
    for (const b of usage) {
      const day = (b.starting_at ?? "").slice(0, 10);
      for (const r of b.results ?? []) {
        const cc = r.cache_creation ?? {};
        addTokens(
          rows,
          day,
          r.model ?? "other",
          num(r.uncached_input_tokens) +
            num(r.output_tokens) +
            num(r.cache_read_input_tokens) +
            num(cc.ephemeral_1h_input_tokens) +
            num(cc.ephemeral_5m_input_tokens),
        );
      }
    }
  } catch {
    /* tokens are optional */
  }

  return { provider: "anthropic", ok: true, rows: [...rows.values()], creditsRemaining: null, excludesToday: false };
}

// ---- OpenAI ----
async function openaiSpend(key: string): Promise<ProviderSpend> {
  const headers = { Authorization: `Bearer ${key}` };
  const start = Math.floor(utcWindowStart(HISTORY_DAYS).getTime() / 1000);
  const base = "https://api.openai.com/v1/organization";

  type CostBucket = {
    start_time?: number;
    results?: Array<{ amount?: { value?: number | string }; line_item?: string | null; model?: string | null }>;
  };
  const costs = await pagedBuckets<CostBucket>(
    "OpenAI",
    `${base}/costs?start_time=${start}&bucket_width=1d&limit=31&group_by[]=line_item`,
    headers,
  );
  const day = (t?: number) => (t ? new Date(t * 1000).toISOString().slice(0, 10) : "");
  const rows = new Map<string, SpendRow>();
  for (const b of costs) {
    for (const r of b.results ?? []) {
      // line_item is "<model>, input" / "<model>, output" / a tool name; the
      // part before the comma is the model.
      const model = r.model ?? (r.line_item ?? "other").split(",")[0].trim() ?? "other";
      addCost(rows, day(b.start_time), model || "other", num(r.amount?.value));
    }
  }

  type UsageBucket = {
    start_time?: number;
    results?: Array<{ model?: string | null; input_tokens?: number; output_tokens?: number }>;
  };
  try {
    const usage = await pagedBuckets<UsageBucket>(
      "OpenAI",
      `${base}/usage/completions?start_time=${start}&bucket_width=1d&limit=31&group_by[]=model`,
      headers,
    );
    for (const b of usage) {
      for (const r of b.results ?? []) {
        // input_tokens already includes cached and cache-write tokens.
        addTokens(rows, day(b.start_time), r.model ?? "other", num(r.input_tokens) + num(r.output_tokens));
      }
    }
  } catch {
    /* tokens are optional */
  }

  return { provider: "openai", ok: true, rows: [...rows.values()], creditsRemaining: null, excludesToday: false };
}

// ---- OpenRouter ----
async function openrouterSpend(key: string): Promise<ProviderSpend> {
  const headers = { Authorization: `Bearer ${key}` };
  const res = await fetch("https://openrouter.ai/api/v1/activity", { headers });
  if (!res.ok) {
    throw new Error(
      res.status === 401 || res.status === 403
        ? "OpenRouter rejected the key — it must be a management key"
        : httpError("OpenRouter", res.status),
    );
  }
  const body = (await res.json()) as {
    data?: Array<{
      date?: string;
      model?: string;
      usage?: number;
      byok_usage_inference?: number;
      prompt_tokens?: number;
      completion_tokens?: number;
      reasoning_tokens?: number;
    }>;
  };
  const rows = new Map<string, SpendRow>();
  for (const r of body.data ?? []) {
    const day = (r.date ?? "").slice(0, 10);
    const model = r.model ?? "other";
    addCost(rows, day, model, num(r.usage) + num(r.byok_usage_inference));
    addTokens(rows, day, model, num(r.prompt_tokens) + num(r.completion_tokens) + num(r.reasoning_tokens));
  }

  let creditsRemaining: number | null = null;
  try {
    const cr = await fetch("https://openrouter.ai/api/v1/credits", { headers });
    if (cr.ok) {
      const cb = (await cr.json()) as { data?: { total_credits?: number; total_usage?: number } };
      creditsRemaining = Math.max(0, num(cb.data?.total_credits) - num(cb.data?.total_usage));
    }
  } catch {
    /* balance is optional */
  }

  // Activity covers the last 30 COMPLETED UTC days — today is never in it.
  return { provider: "openrouter", ok: true, rows: [...rows.values()], creditsRemaining, excludesToday: true };
}

/** Fetch 30 days of billed spend for one provider. Never throws. */
export async function fetchProviderSpend(id: ProviderId, key: string): Promise<ProviderSpend> {
  try {
    const out =
      id === "anthropic"
        ? await anthropicSpend(key)
        : id === "openai"
          ? await openaiSpend(key)
          : await openrouterSpend(key);
    out.rows = out.rows.filter((r) => r.cost > 0 || r.tokens > 0);
    return out;
  } catch (e) {
    return fail(id, e instanceof Error ? e.message : String(e) || "request failed");
  }
}

// ---- Windowing (pure) ----

/** First UTC day inside the range, YYYY-MM-DD. */
export function utcRangeStart(range: TimeRange, now = new Date()): string {
  const d = new Date(now);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - (RANGE_DAYS[range] - 1));
  return d.toISOString().slice(0, 10);
}

export interface ProviderWindow {
  provider: ProviderId;
  cost: number;
  tokens: number;
  models: Array<{ provider: ProviderId; model: string; cost: number; tokens: number }>;
}

/** One provider's spend inside the range, split by model, highest cost first. */
export function providerWindow(p: ProviderSpend, range: TimeRange, now = new Date()): ProviderWindow {
  const from = utcRangeStart(range, now);
  const byModel = new Map<string, { provider: ProviderId; model: string; cost: number; tokens: number }>();
  for (const r of p.rows) {
    if (r.day < from) continue;
    const cur = byModel.get(r.model);
    if (cur) {
      cur.cost += r.cost;
      cur.tokens += r.tokens;
    } else {
      byModel.set(r.model, { provider: p.provider, model: r.model, cost: r.cost, tokens: r.tokens });
    }
  }
  const models = [...byModel.values()].sort((a, b) => b.cost - a.cost || a.model.localeCompare(b.model));
  return {
    provider: p.provider,
    cost: models.reduce((s, m) => s + m.cost, 0),
    tokens: models.reduce((s, m) => s + m.tokens, 0),
    models,
  };
}
