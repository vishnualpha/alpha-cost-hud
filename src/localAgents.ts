// Local coding-agent usage, read from disk by the Rust `read_local_agents`
// command. Claude Code/Codex on a subscription pay a flat fee, so the token
// cost we compute is API-EQUIVALENT value, not a literal bill. The plan setting
// (below) controls how the UI frames it.

import { invoke } from "@tauri-apps/api/core";

export interface ModelUsage {
  model: string;
  tokens: number;
  cost: number;
  calls: number;
}
export interface DayUsage {
  day: string;
  tokens: number;
  cost: number;
}
/** Per-(day, model) grain — what the model drill-down slide windows on. */
export interface DayModelUsage {
  day: string;
  model: string;
  tokens: number;
  cost: number;
}
export interface Reliability {
  conversations: number;
  avg_retry_depth: number;
  max_retry_depth: number;
  high_friction: number;
  stabilization_rate: number; // 0..1
  recurring_failures: number;
  score: number; // 0..100
  errors_to_fix: [string, number][];
  skill_candidates: [string, number][]; // [workflow asked by hand in 2+ sessions, times asked]
  skill_worthy_total: number;
}

/**
 * One task and what it cost. In a coding IDE a task is one SESSION — see the
 * Rust `TaskCost` doc comment for exactly how retries and completion are read
 * out of the transcript. Summary:
 *  - `retries` counts *correction* re-prompts only ("that's broken", "fix…"),
 *    not every follow-up — otherwise every long session is 100% rework.
 *  - `retry_cost` is what the agent spent working on those corrections.
 *  - `completed` means the agent had the last word and you weren't still
 *    correcting it.
 */
export interface TaskCost {
  id: string;
  title: string;
  agent: string;
  day: string; // YYYY-MM-DD
  cost: number;
  tokens: number;
  turns: number;
  retries: number;
  retry_cost: number;
  retry_tokens: number;
  completed: boolean;
}

export interface AgentUsage {
  agent: string; // "claude-code" | "codex" | "cursor" | "vscode-copilot" | "opencode"
  available: boolean;
  total_tokens: number;
  total_cost: number;
  total_calls: number;
  today_tokens: number;
  today_cost: number;
  by_model: ModelUsage[];
  by_day: DayUsage[];
  by_day_model: DayModelUsage[];
  reliability: Reliability | null;
  tasks: TaskCost[];
  note: string | null;
}

// A letter grade from the 0-100 reliability score, with a ring color + fill.
export function grade(score: number): { letter: string; color: string; turn: number } {
  const turn = Math.max(0, Math.min(1, score / 100));
  const color = score >= 70 ? "#3ddc84" : score >= 40 ? "#e6b450" : "#ff5c72";
  const letter =
    score >= 93 ? "A" :
    score >= 90 ? "A–" :
    score >= 87 ? "B+" :
    score >= 83 ? "B" :
    score >= 80 ? "B–" :
    score >= 77 ? "C+" :
    score >= 73 ? "C" :
    score >= 70 ? "C–" :
    score >= 60 ? "D" : "F";
  return { letter, color, turn };
}

// Merge reliability across all local agents into one view (weighted by
// conversation count for the score/rates).
export function mergedReliability(local: LocalAgents | null): Reliability | null {
  const rs = (local?.agents ?? []).map((a) => a.reliability).filter((r): r is Reliability => !!r && r.conversations > 0);
  if (rs.length === 0) return null;
  const conv = rs.reduce((s, r) => s + r.conversations, 0);
  const w = (pick: (r: Reliability) => number) => rs.reduce((s, r) => s + pick(r) * r.conversations, 0) / conv;
  const mergeList = (pick: (r: Reliability) => [string, number][]) => {
    const m = new Map<string, number>();
    for (const r of rs) for (const [k, v] of pick(r)) m.set(k, (m.get(k) ?? 0) + v);
    return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3) as [string, number][];
  };
  return {
    conversations: conv,
    avg_retry_depth: Math.round(w((r) => r.avg_retry_depth) * 100) / 100,
    max_retry_depth: Math.max(...rs.map((r) => r.max_retry_depth)),
    high_friction: rs.reduce((s, r) => s + r.high_friction, 0),
    stabilization_rate: Math.round(w((r) => r.stabilization_rate) * 1000) / 1000,
    recurring_failures: rs.reduce((s, r) => s + r.recurring_failures, 0),
    score: Math.round(w((r) => r.score)),
    errors_to_fix: mergeList((r) => r.errors_to_fix),
    skill_candidates: mergeList((r) => r.skill_candidates),
    skill_worthy_total: rs.reduce((s, r) => s + r.skill_worthy_total, 0),
  };
}
export interface LocalAgents {
  agents: AgentUsage[];
}

export async function readLocalAgents(): Promise<LocalAgents> {
  return invoke<LocalAgents>("read_local_agents");
}

// ---- Time range ----
export type TimeRange = "today" | "week" | "month";

export const RANGE_LABEL: Record<TimeRange, string> = {
  today: "today",
  week: "this week",
  month: "this month",
};
export const RANGE_DAYS: Record<TimeRange, number> = { today: 1, week: 7, month: 30 };

// Sum an agent's cost + tokens over the selected window using its by_day series.
// "today" uses the precomputed today_* fields; week/month sum the recent tail.
export function agentWindow(agent: AgentUsage, range: TimeRange): { cost: number; tokens: number } {
  if (range === "today") return { cost: agent.today_cost, tokens: agent.today_tokens };
  const tail = agent.by_day.slice(-RANGE_DAYS[range]);
  return {
    cost: tail.reduce((s, d) => s + d.cost, 0),
    tokens: tail.reduce((s, d) => s + d.tokens, 0),
  };
}

/**
 * Model split for the drill-down slide, over the SAME window as the hero.
 * Uses the per-(day, model) grain so the rows always sum to slide 1's total —
 * the lifetime by_model can't answer "what did each model cost this week".
 */
export function modelsInRange(
  agents: AgentUsage[],
  range: TimeRange,
): Array<{ model: string; cost: number; tokens: number; agent: string }> {
  const today = todayLocalISO();
  const from = rangeStart(range, today);
  const merged = new Map<string, { model: string; cost: number; tokens: number; agent: string }>();
  for (const a of agents) {
    for (const r of a.by_day_model ?? []) {
      if (r.day < from || r.day > today || r.cost <= 0) continue;
      const cur = merged.get(r.model);
      if (cur) {
        cur.cost += r.cost;
        cur.tokens += r.tokens;
      } else {
        merged.set(r.model, { model: r.model, cost: r.cost, tokens: r.tokens, agent: a.agent });
      }
    }
  }
  return [...merged.values()].sort((x, y) => y.cost - x.cost);
}

// ---- Cost per task ----

/** Local calendar date as YYYY-MM-DD — matches the day buckets Rust writes. */
export function todayLocalISO(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Oldest day included in a range, inclusive. */
function rangeStart(range: TimeRange, todayISO: string): string {
  const d = new Date(`${todayISO}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - (RANGE_DAYS[range] - 1));
  return d.toISOString().slice(0, 10);
}

export interface TaskStats {
  tasks: number;
  totalCost: number;
  /** Mean spend per task. */
  costPerTask: number;
  medianCost: number;
  completed: number;
  /**
   * Total spend / tasks that landed. Higher than cost-per-task because the
   * tasks that never landed still cost money — that gap IS the waste.
   */
  costPerOutcome: number;
  retries: number;
  retriedTasks: number;
  retryCost: number;
  /** retryCost / totalCost, 0..1 */
  retryShare: number;
  /** Mean cost of a task you never had to correct. */
  cleanCost: number;
  /** Mean cost of a task you did have to correct. */
  correctedCost: number;
  /** The 5 priciest tasks in the window. */
  top: TaskCost[];
}

/** Every local agent's tasks inside the selected window, most recent last. */
export function tasksInRange(
  agents: AgentUsage[],
  range: TimeRange,
  todayISO = todayLocalISO(),
): TaskCost[] {
  const from = rangeStart(range, todayISO);
  return agents
    .flatMap((a) => a.tasks ?? [])
    .filter((t) => t.day >= from && t.day <= todayISO)
    .sort((a, b) => a.day.localeCompare(b.day));
}

/** Roll a task list up into the headline numbers. Null when there's nothing. */
export function taskStats(tasks: TaskCost[]): TaskStats | null {
  if (tasks.length === 0) return null;
  const n = tasks.length;
  const totalCost = tasks.reduce((s, t) => s + t.cost, 0);
  const retryCost = tasks.reduce((s, t) => s + t.retry_cost, 0);
  const completed = tasks.filter((t) => t.completed).length;
  const corrected = tasks.filter((t) => t.retries > 0);
  const clean = tasks.filter((t) => t.retries === 0);
  const sorted = tasks.map((t) => t.cost).sort((a, b) => a - b);
  const mid = Math.floor(n / 2);
  const mean = (xs: TaskCost[]) =>
    xs.length ? xs.reduce((s, t) => s + t.cost, 0) / xs.length : 0;

  return {
    tasks: n,
    totalCost,
    costPerTask: totalCost / n,
    medianCost: n % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
    completed,
    costPerOutcome: completed > 0 ? totalCost / completed : 0,
    retries: tasks.reduce((s, t) => s + t.retries, 0),
    retriedTasks: corrected.length,
    retryCost,
    retryShare: totalCost > 0 ? retryCost / totalCost : 0,
    cleanCost: mean(clean),
    correctedCost: mean(corrected),
    top: [...tasks].sort((a, b) => b.cost - a.cost).slice(0, 5),
  };
}

// ---- Budget streak ----
export interface BudgetStatus {
  /** No budget set — nothing to track. */
  unset: boolean;
  /** Consecutive COMPLETED days (most recent first, excluding today) under budget. */
  streak: number;
  /** Today's spend so far. */
  todaySpend: number;
  /** Is today's spend already over the daily budget? */
  overToday: boolean;
}

/**
 * A real streak, computed from actual daily spend.
 *
 * Merges every agent's by_day series into one daily total, then walks backwards
 * from the most recent COMPLETED day counting days under budget. Today is
 * excluded from the streak (it's still in progress — you could still go over),
 * and reported separately so the UI can show "on track" vs "over".
 */
export function budgetStatus(
  agents: AgentUsage[],
  dailyBudget: number,
  todayISO: string,
): BudgetStatus {
  const todaySpend = agents.reduce((s, a) => s + a.today_cost, 0);
  if (!dailyBudget || dailyBudget <= 0) {
    return { unset: true, streak: 0, todaySpend, overToday: false };
  }

  // Merge all agents' daily costs into one map: day -> total spend.
  const byDay = new Map<string, number>();
  for (const a of agents) {
    for (const d of a.by_day) {
      byDay.set(d.day, (byDay.get(d.day) ?? 0) + d.cost);
    }
  }
  if (byDay.size === 0) {
    return { unset: false, streak: 0, todaySpend, overToday: todaySpend > dailyBudget };
  }

  // Walk backwards over CALENDAR days from yesterday. A day with no recorded
  // usage simply has zero spend (you didn't code) — that's under budget, so it
  // continues the streak rather than breaking it. Stop at the first day over.
  // Bound the walk by the oldest day we have data for.
  const oldest = [...byDay.keys()].sort()[0];
  let streak = 0;
  const cursor = new Date(`${todayISO}T00:00:00Z`);
  cursor.setUTCDate(cursor.getUTCDate() - 1); // start at yesterday
  while (true) {
    const day = cursor.toISOString().slice(0, 10);
    if (day < oldest) break; // no data older than this — stop counting
    if ((byDay.get(day) ?? 0) <= dailyBudget) streak++;
    else break;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }

  return { unset: false, streak, todaySpend, overToday: todaySpend > dailyBudget };
}

// ---- Plan framing ----
// How the user pays for their local coding agents:
//  - "subscription" (default): flat monthly fee, so the token cost we compute is
//    API-EQUIVALENT VALUE (what it would cost at pay-as-you-go rates).
//  - "api": metered pay-as-you-go, so the cost is a REAL bill (spent).
// The value number itself (tokens × API price) is identical either way — this
// only changes the label ("value" vs "spent"). Plan price is irrelevant.
export type PlanMode = "subscription" | "api";
