// Observability-tool connectors (LangSmith / Langfuse). Traces are FETCHED
// from the connected tool's API — never uploaded from disk (the old file-drop
// path is gone). The trace slide exists only when one of these is connected
// in Settings.
//
// Cost per task type: group the tool's traces by their NAME (Langfuse trace
// name / Langsmith run name — that IS the "task type" the tool recorded), sum
// the tokens their observations/spans consumed, and price those tokens through
// the same pricing.json table everything else uses (`price_usage`).

import { fetch } from "@tauri-apps/plugin-http";
import { invoke } from "@tauri-apps/api/core";
import type { ObservabilityConfig } from "./config";

export interface TaskTypeCost {
  /** The task type: the tool's trace/run name. */
  name: string;
  /** Number of traces of this type in the window. */
  runs: number;
  tokens: number;
  /** Computed API-equivalent cost. */
  cost: number;
}

export interface ObservabilityAnalysis {
  tool: string; // "langfuse" | "langsmith"
  label: string;
  /** UTC day the data was pulled. */
  fetchedDay: string;
  taskTypes: TaskTypeCost[];
  totalCost: number;
  totalTokens: number;
}

interface PriceBlock {
  cost: number;
  priced: boolean;
}

async function priceBlocks(items: Array<{ input: number; output: number; cache_read: number; cache_write: number; model: string }>): Promise<PriceBlock[]> {
  if (items.length === 0) return [];
  return invoke<PriceBlock[]>("price_usage", { items });
}

function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

function daysBackISO(n: number): string {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - (n - 1));
  return d.toISOString().slice(0, 10);
}

async function safe<T>(fn: () => Promise<T>): Promise<T | { __err: string }> {
  try {
    return await fn();
  } catch (e) {
    return { __err: e instanceof Error ? e.message : "request failed" };
  }
}

// ---- Langfuse ----
// GET /api/public/traces (server-side pagination) → observations per trace via
// /api/public/observations?traceId=…&type=GENERATION. Each generation has
// usage + model. Basic auth: pk-lf-… / sk-lf-… (the user pastes both as
// "pk sk" — we split on the first space).
async function langfuseTasks(
  cfg: ObservabilityConfig,
  apiKey: string,
  fromISO: string,
): Promise<TaskTypeCost[]> {
  const [pk, sk] = apiKey.trim().split(/\s+/);
  const base = cfg.baseUrl.replace(/\/+$/, "");
  const auth = { Authorization: "Basic " + btoa(`${pk}:${sk}`) };

  // Page through traces created in the window. Trace `name` = task type.
  type Trace = { id: string; name?: string; timestamp?: string };
  const traces: Trace[] = [];
  for (let page = 1; page <= 10; page++) {
    const url =
      `${base}/api/public/traces?page=${page}&limit=50&orderBy=timestamp&fromStartTime=${encodeURIComponent(fromISO + "T00:00:00Z")}`;
    const res = await safe(() => fetch(url, { headers: auth }));
    if ("__err" in res) throw new Error(res.__err);
    if (!res.ok) throw new Error(`Langfuse HTTP ${res.status}`);
    const body = (await res.json()) as { data?: Trace[] };
    traces.push(...(body.data ?? []));
    if ((body.data ?? []).length < 50) break;
  }

  // Group generations by trace → per-task-type token blocks.
  const byType = new Map<string, { blocks: Array<{ input: number; output: number; cache_read: number; cache_write: number; model: string }>; runs: Set<string> }>();
  for (const t of traces) {
    const key = t.name || "(unnamed)";
    let entry = byType.get(key);
    if (!entry) {
      entry = { blocks: [], runs: new Set() };
      byType.set(key, entry);
    }
    entry.runs.add(t.id);
    // Fetch the trace's generations (observations carry usage + model).
    const obsUrl = `${base}/api/public/observations?traceId=${encodeURIComponent(t.id)}&type=GENERATION&limit=100`;
    const res = await safe(() => fetch(obsUrl, { headers: auth }));
    if ("__err" in res || !res.ok) continue;
    const body = (await res.json()) as {
      data?: Array<{
        model?: string;
        usage?: {
          input?: number;
          inputTokens?: number;
          output?: number;
          outputTokens?: number;
          totalTokens?: number;
        };
      }>;
    };
    for (const o of body.data ?? []) {
      const u = o.usage ?? {};
      const inp = u.inputTokens ?? u.input ?? 0;
      const out = u.outputTokens ?? u.output ?? 0;
      if (inp + out === 0) continue;
      entry.blocks.push({ input: inp, output: out, cache_read: 0, cache_write: 0, model: o.model || "unknown" });
    }
  }

  const out: TaskTypeCost[] = [];
  for (const [name, e] of byType) {
    const priced = await priceBlocks(e.blocks);
    const cost = priced.reduce((s, p) => s + p.cost, 0);
    const tokens = e.blocks.reduce((s, b) => s + b.input + b.output, 0);
    if (cost > 0 || e.runs.size > 0) {
      out.push({ name, runs: e.runs.size, tokens, cost });
    }
  }
  return out.sort((a, b) => b.cost - a.cost).slice(0, 12);
}

// ---- LangSmith ----
// GET /api/v1/runs?execution.order=map_step (top-level runs; their `name` is
// the task type) with select=…; child usage comes from ?execution.order=indeterminate
// or totals on the run itself. LangSmith exposes `total_tokens` per run; we
// price those.
async function langsmithTasks(
  apiKey: string,
  fromISO: string,
): Promise<TaskTypeCost[]> {
  const headers = { "x-api-key": apiKey };
  const from = new Date(fromISO + "T00:00:00Z").getTime() / 1000;
  const to = Date.now() / 1000;

  type Run = {
    id: string;
    name?: string;
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; input_tokens?: number; output_tokens?: number };
  };

  const runs: Run[] = [];
  for (let skip = 0; skip < 500; skip += 100) {
    const url =
      `https://api.smith.langchain.com/api/v1/runs?execution.order=map_step&start_time=${from}&end_time=${to}` +
      `&limit=100&skip=${skip}&select=id,name,prompt_tokens,completion_tokens,total_tokens,usage`;
    const res = await safe(() => fetch(url, { headers }));
    if ("__err" in res) throw new Error(res.__err);
    if (!res.ok) throw new Error(`LangSmith HTTP ${res.status}`);
    const body = (await res.json()) as { runs?: Run[]; list_runs?: Run[] };
    const batch = body.runs ?? body.list_runs ?? [];
    runs.push(...batch);
    if (batch.length < 100) break;
  }

  const byType = new Map<string, { tokens: number; blocks: Array<{ input: number; output: number; cache_read: number; cache_write: number; model: string }>; count: number }>();
  for (const r of runs) {
    const key = r.name || "(unnamed)";
    const u = r.usage ?? {};
    const inp = u.input_tokens ?? u.prompt_tokens ?? r.input_tokens ?? r.prompt_tokens ?? 0;
    const out = u.output_tokens ?? u.completion_tokens ?? r.output_tokens ?? r.completion_tokens ?? 0;
    let e = byType.get(key);
    if (!e) {
      e = { tokens: 0, blocks: [], count: 0 };
      byType.set(key, e);
    }
    e.count += 1;
    if (inp + out > 0) {
      e.tokens += inp + out;
      e.blocks.push({ input: inp, output: out, cache_read: 0, cache_write: 0, model: "default" });
    }
  }

  const out: TaskTypeCost[] = [];
  for (const [name, e] of byType) {
    const priced = await priceBlocks(e.blocks);
    const cost = priced.reduce((s, p) => s + p.cost, 0);
    if (e.count > 0) out.push({ name, runs: e.count, tokens: e.tokens, cost });
  }
  return out.sort((a, b) => b.cost - a.cost).slice(0, 12);
}

/**
 * Fetch + analyze cost per task type from every CONNECTED observability tool.
 * One analysis per connected tool; returns [] when none are connected.
 */
export async function fetchObservabilityAnalyses(
  configs: ObservabilityConfig[],
  rangeDays: number,
): Promise<Array<ObservabilityAnalysis | { tool: string; error: string }>> {
  const from = daysBackISO(rangeDays);
  const out: Array<ObservabilityAnalysis | { tool: string; error: string }> = [];
  for (const cfg of configs) {
    if (!cfg.connected) continue;
    const { getObservabilityKey } = await import("./config");
    const key = await getObservabilityKey(cfg.id).catch(() => null);
    if (!key) {
      out.push({ tool: cfg.id, error: "key missing from keychain" });
      continue;
    }
    try {
      const taskTypes =
        cfg.id === "langfuse"
          ? await langfuseTasks(cfg, key, from)
          : await langsmithTasks(key, from);
      out.push({
        tool: cfg.id,
        label: cfg.label,
        fetchedDay: utcToday(),
        taskTypes,
        totalCost: taskTypes.reduce((s, t) => s + t.cost, 0),
        totalTokens: taskTypes.reduce((s, t) => s + t.tokens, 0),
      });
    } catch (e) {
      out.push({ tool: cfg.id, error: e instanceof Error ? e.message : "failed" });
    }
  }
  return out;
}
