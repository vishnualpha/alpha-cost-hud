import { useState, useEffect, useRef } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { open as openUrl } from "@tauri-apps/plugin-shell";
import type { PollState } from "../usePolling";
import type { LocalAgents, PlanMode, TimeRange, TaskStats } from "../localAgents";
import {
  agentWindow,
  grade,
  mergedReliability,
  modelsInRange,
  RANGE_LABEL,
  taskStats,
  tasksInRange,
} from "../localAgents";
import type { ObservabilityAnalysis } from "../observability";
import { providerInfo, providerWindow, type ProviderSpend } from "../providers";
import { useCountUp } from "../useCountUp";
import alphaLogo from "../assets/alpha-logo.png";
import "../carousel.css";

// ============================================================================
// This is a 1:1 port of mockups/v2.html — same HTML strings, same class names,
// same CSS. It renders via innerHTML exactly like the mockup so the output is
// byte-identical. Real data is injected through the same helper functions the
// mockup used (money/tk/provRow). DO NOT reinterpret — match the mockup.
// ============================================================================

// Marketing site for prospects; the logged-in app for connected users.
const MARKETING_URL = "https://thealpha.ai";
const APP_URL = "https://app.thealpha.ai";

function money(v: number): string {
  const d = Math.floor(v);
  const c = Math.round((v - d) * 100)
    .toString()
    .padStart(2, "0");
  return `$${d.toLocaleString()}<span class="c">.${c}</span>`;
}
function tk(v: number): string {
  if (v >= 1e9) return (v / 1e9).toFixed(2) + "B";
  if (v >= 1e6) return (v / 1e6).toFixed(2) + "M";
  if (v >= 1e3) return (v / 1e3).toFixed(1) + "K";
  return String(Math.round(v));
}
function provRow(name: string, color: string, icon: string, pct: number, val: string, sub: string): string {
  return `<div class="row">
    <div class="ico" style="background:${color}">${icon}</div>
    <div class="rname">${name}<small>${sub}</small></div>
    <div class="track"><div class="fill" style="width:${pct}%;background:${color}"></div></div>
    <div class="rval">${val}</div>
  </div>`;
}

const BRAND: Record<string, { color: string; icon: string }> = {
  openai: { color: "#10a37f", icon: "AI" },
  anthropic: { color: "#d0782f", icon: "A" },
  google: { color: "#4285f4", icon: "G" },
  "google-vertex": { color: "#4285f4", icon: "G" },
  "aws-bedrock": { color: "#ff9900", icon: "B" },
  "azure-openai": { color: "#0078d4", icon: "Az" },
  mistral: { color: "#f54e42", icon: "M" },
  meta: { color: "#0668e1", icon: "L" },
  openrouter: { color: "#8b5cf6", icon: "OR" },
  together: { color: "#0f6fff", icon: "T" },
  fireworks: { color: "#ff6b35", icon: "F" },
  groq: { color: "#f55036", icon: "Gq" },
};
function brand(id: string) {
  return BRAND[id.toLowerCase()] ?? { color: "#8b8778", icon: id.slice(0, 2).toUpperCase() };
}

// The note under the local-agent rows. The value is tokens × API price either
// way; the plan only changes whether we call it a bill (api) or value (sub).
function localAgentsNote(plan: PlanMode): string {
  return plan === "api"
    ? "Real API spend · read locally · zero setup"
    : "API-equivalent value · what this usage would cost at API rates";
}

interface Slide {
  name: string;
  list?: boolean;
  html: string;
}

interface CarouselProps {
  poll: PollState;
  local: LocalAgents | null;
  /** Cost-per-task-type analyses; non-empty ONLY when a tool is connected. */
  observability: Array<ObservabilityAnalysis | { tool: string; error: string }>;
  /** Billed spend per provider; empty unless an admin key is saved. */
  providerSpend: ProviderSpend[];
  range: TimeRange;
  onRange: (r: TimeRange) => void;
  planMode: PlanMode;
  demo: boolean;
  gatewayUrl: string; // the connected gateway base URL ("" if not connected)
  onOpenConfig: () => void;
  onHide: () => void;
}

// Derive the dashboard URL from the connected gateway. Deployed api.thealpha.ai
// → app.thealpha.ai; a localhost/custom gateway → its own origin.
function dashboardUrl(gatewayUrl: string): string {
  if (!gatewayUrl) return MARKETING_URL;
  try {
    const u = new URL(gatewayUrl);
    if (u.hostname === "api.thealpha.ai") return APP_URL;
    if (u.hostname === "localhost" || u.hostname === "127.0.0.1") return `${u.protocol}//${u.host}`;
    // Custom gateway: swap a leading "api." for "app." if present, else use origin.
    const host = u.hostname.startsWith("api.") ? u.hostname.replace(/^api\./, "app.") : u.hostname;
    return `${u.protocol}//${host}`;
  } catch {
    return MARKETING_URL;
  }
}

// Plain-dollar money for the compact tiles (money() emits markup for the hero).
function usd(v: number): string {
  if (v >= 1000) return `$${(v / 1000).toFixed(1)}K`;
  if (v >= 100) return `$${Math.round(v)}`;
  if (v > 0 && v < 0.01) return "&lt;$0.01";
  return `$${v.toFixed(2)}`;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;

// The three tiles every cost-per-task view leads with.
//
// Cost per task and cost per outcome share a tile: they're the SAME number when
// every task landed, and two identical tiles just waste the row. Shown side by
// side, the pair reads as one fact — and the gap between them (spend on work
// that never finished) is visible at a glance instead of needing a comparison.
function taskTiles(
  perTask: number,
  perOutcome: number,
  retries: number,
  retryShare: number,
): string {
  const same = Math.abs(perTask - perOutcome) < 0.005;
  const pair = same ? usd(perTask) : `${usd(perTask)} <span>/</span> ${usd(perOutcome)}`;
  return `<div class="proj tight">
    <div class="wide"><b class="pair">${pair}</b><small>per task / outcome</small></div>
    <div><b>${retries.toLocaleString()}</b><small>retries</small></div>
    <div><b${retryShare >= 0.25 ? ' style="color:var(--red)"' : ""}>${Math.round(retryShare * 100)}%</b><small>retry cost</small></div>
  </div>`;
}

// One task row: name, retry badge, cost. Green dot = landed, red = didn't.
function taskRow(title: string, completed: boolean, retries: number, cost: number): string {
  return `<div class="imp-row">
    <span class="imp-dot" style="background:${completed ? "var(--green)" : "var(--red)"}"></span>
    <span class="imp-txt">${esc(title)}</span>
    ${retries > 0 ? `<span class="imp-n">${retries}×</span>` : ""}
    <span class="imp-cost">${usd(cost)}</span>
  </div>`;
}

// COST PER TASK — for a coding IDE, one task = one session. The headline isn't
// total spend, it's what a unit of work costs and how much of that was rework.
function costPerTaskSlide(stats: TaskStats | null, rangeLabel: string): Slide {
  if (!stats) {
    return {
      name: "Cost per task",
      list: true,
      html:
        `<div class="stitle">Cost per task <span class="sub">sessions · ${rangeLabel}</span></div>` +
        `<div style="font-size:11px;color:var(--muted);padding:6px 0">No coding-agent sessions in this window.</div>`,
    };
  }

  // The comparison that makes the number actionable: what a task costs when it
  // goes right vs. when you have to correct it. Only shown when both cohorts
  // exist — otherwise the foot stays short, since the tiles above already carry
  // the retry count and retry share.
  const bothCohorts = stats.retriedTasks > 0 && stats.retriedTasks < stats.tasks;
  const multiple = stats.cleanCost > 0 ? stats.correctedCost / stats.cleanCost : 0;
  const compare = bothCohorts
    ? ` · clean <b>${usd(stats.cleanCost)}</b> → corrected <b style="color:var(--red)">${usd(stats.correctedCost)}</b>${
        multiple >= 1.1 ? ` (${multiple.toFixed(1)}×)` : ""
      }`
    : "";

  return {
    name: "Cost per task",
    list: true,
    // The CTA sits directly under the metric tiles — the moment you've read what
    // a task costs is the moment "…and my other agents?" lands. The task list
    // goes last, so it's the part that scrolls when there's a lot of it.
    html:
      `<div class="stitle">Cost per task <span class="sub">sessions · ${rangeLabel}</span></div>` +
      taskTiles(stats.costPerTask, stats.costPerOutcome, stats.retries, stats.retryShare) +
      `<div class="imp-foot tight">${plural(stats.tasks, "task")} · ${stats.completed} landed${compare}</div>` +
      `<div class="imp-head" style="margin-top:10px">Priciest tasks <span class="imp-sub">retries ×</span></div>` +
      stats.top
        .slice(0, 3)
        .map((t) => taskRow(t.title, t.completed, t.retries, t.cost))
        .join(""),
  };
}

// PROVIDER API SPEND — exists only when an admin key is saved in Settings.
// Dollars are what the provider billed (its own cost API), split by model and
// windowed like every other slide (provider days are UTC).
function providerSpendSlide(spend: ProviderSpend[], range: TimeRange, rangeLabel: string): Slide | null {
  if (spend.length === 0) return null;
  const label = (id: string) => providerInfo(id)?.label ?? id;
  const wins = spend.filter((p) => p.ok).map((p) => providerWindow(p, range));
  const models = wins.flatMap((w) => w.models).filter((m) => m.cost > 0).sort((a, b) => b.cost - a.cost);
  const total = wins.reduce((s, w) => s + w.cost, 0);
  const max = Math.max(...models.map((m) => m.cost), 0.0001);

  const errors = spend
    .filter((p) => !p.ok)
    .map((p) => `<div style="font-size:11px;color:var(--red);padding:4px 0">${esc(label(p.provider))}: ${esc(p.error ?? "failed")}</div>`)
    .join("");
  const rows = models
    .slice(0, 5)
    .map((m) => {
      const b = brand(m.provider);
      const sub = label(m.provider) + (m.tokens > 0 ? ` · ${tk(m.tokens)} tok` : "");
      return provRow(esc(m.model), b.color, b.icon, (m.cost / max) * 100, usd(m.cost), esc(sub));
    })
    .join("");
  const empty =
    models.length === 0 && wins.length > 0
      ? `<div style="font-size:11px;color:var(--muted);padding:6px 0">No billed usage ${rangeLabel}</div>`
      : "";

  const parts = wins.map((w) => `${esc(label(w.provider))} ${usd(w.cost)}`);
  const credits = spend
    .filter((p) => p.ok && p.creditsRemaining != null)
    .map((p) => `${esc(label(p.provider))} credits left ${usd(p.creditsRemaining ?? 0)}`);
  const lagging = spend.filter((p) => p.ok && p.excludesToday).map((p) => label(p.provider));
  const foot = [
    parts.length > 1 ? parts.join(" · ") : "",
    ...credits,
    lagging.length ? `${esc(lagging.join(", "))} reports up to yesterday` : "",
    models.length > 5 ? `+${models.length - 5} more models` : "",
  ].filter(Boolean);

  return {
    name: "API spend",
    list: true,
    html:
      `<div class="stitle">Provider API spend <span class="sub">${usd(total)} billed · ${rangeLabel}</span></div>` +
      rows +
      empty +
      errors +
      (foot.length ? `<div class="projnote">${foot.join(" · ")}</div>` : ""),
  };
}

function buildSlides(
  poll: PollState,
  local: LocalAgents | null,
  observability: Array<ObservabilityAnalysis | { tool: string; error: string }>,
  providerSpend: ProviderSpend[],
  planMode: PlanMode,
  gatewayUrl: string,
  range: TimeRange,
): Slide[] {
  const rangeLabel = RANGE_LABEL[range]; // "today" | "this week" | "this month"
  // ----- derived numbers (windowed) -----
  // The hero reports LOCAL CODING AGENTS ONLY (Claude Code, Codex, Cursor,
  // VS Code Copilot, OpenCode) — usage read from disk, zero setup.
  const localAgentsList = local?.agents ?? [];
  const localWin = localAgentsList.map((a) => agentWindow(a, range));
  const spendRaw = localWin.reduce((s, w) => s + w.cost, 0);
  const localTokRaw = localWin.reduce((s, w) => s + w.tokens, 0);

  // Reliability insights (agent-improvement slide) — computed but NOT shown on
  // the hero anymore; the hero is one number.
  const rel = mergedReliability(local);
  const g = rel ? grade(rel.score) : null;

  // 1) HERO — one number. The dollar amount is the API token-equivalent value
  // of every coding agent's usage in the window, with the token total under it.
  // No ring, no sparkline, no ranking — the number is the story.
  const today: Slide = {
    name: `${range === "today" ? "Today" : range === "week" ? "This week" : "This month"} · coding agents`,
    html: `
    <div class="hero-solo">
      <div class="money">${money(spendRaw)}</div>
      <div class="toks">${tk(localTokRaw)} tokens <span>${rangeLabel}</span></div>
      <div class="hero-note">API token-equivalent amount — what this coding-agent
        usage (Claude Code, Codex, Cursor, Copilot, OpenCode) would cost at API rates</div>
    </div>`,
  };

  // 2) MODELS — a strict drill-down of slide 1: the same coding agents, the
  // same window, split by model. Windowed off the (day, model) grain so the
  // rows always sum to the hero's dollar figure.
  const winModels = modelsInRange(localAgentsList, range).slice(0, 6);
  const mMax = Math.max(...winModels.map((m) => m.cost), 1);
  const agentColor = (a: string) =>
    a === "claude-code" ? "#d0782f" : a === "codex" ? "#10a37f" : a === "cursor" ? "#5b6ee1" : a === "opencode" ? "#8b5cf6" : brand(a).color;
  const modelsHtml =
    winModels.length === 0
      ? `<div class="stitle">By model <span class="sub">coding agents · ${rangeLabel}</span></div><div style="font-size:11px;color:var(--muted);padding:6px 0">No model usage found in this window</div>`
      : `<div class="stitle">By model <span class="sub">coding agents · ${rangeLabel}</span></div>` +
        winModels
          .map((m) => {
            const val = m.cost < 0.01 ? "&lt;$0.01" : `$${m.cost >= 100 ? Math.round(m.cost) : m.cost.toFixed(2)}`;
            return provRow(m.model, agentColor(m.agent), "◆", (m.cost / mMax) * 100, val, `${tk(m.tokens)} tok`);
          })
          .join("");

  // 3) LOCAL AGENTS — every coding agent read from disk. Copilot is listed
  // when installed (its tokens aren't persisted locally, so it shows honestly
  // as uncounted rather than silently missing).
  const agents = (local?.agents ?? []).filter((a) => a.available);
  const kind = planMode === "api" ? "spent" : "value";
  const AGENT_META: Record<string, { name: string; ico: string }> = {
    "claude-code": { name: "Claude Code", ico: `<div class="ico" style="background:linear-gradient(135deg,#f2c771,#e6b450);color:#0e0d0b">CC</div>` },
    codex: { name: "Codex", ico: `<div class="ico" style="background:linear-gradient(135deg,#10a37f,#0d8a6a)">CX</div>` },
    cursor: { name: "Cursor", ico: `<div class="ico" style="background:linear-gradient(135deg,#5b6ee1,#3d4fb8)">Cu</div>` },
    "vscode-copilot": { name: "VS Code Copilot", ico: `<div class="ico" style="background:linear-gradient(135deg,#2ea043,#1a6b2e)">GH</div>` },
    opencode: { name: "OpenCode", ico: `<div class="ico" style="background:linear-gradient(135deg,#8b5cf6,#6d3fd3)">OC</div>` },
  };
  const localHtml =
    agents.length === 0
      ? `<div class="stitle">Coding agents <span class="live-pill">● LIVE</span></div><div style="font-size:11px;color:var(--muted);padding:6px 0">No coding-agent usage found on disk</div>`
      : `<div class="stitle">Coding agents <span class="live-pill">● LIVE</span></div>` +
        agents
          .map((a) => {
            const meta = AGENT_META[a.agent] ?? { name: a.agent, ico: `<div class="ico" style="background:#8b8778">${a.agent.slice(0, 2).toUpperCase()}</div>` };
            const w = agentWindow(a, range);
            // Copilot: detected but no local token counts — say so instead of $0.
            const dollars =
              a.total_calls === 0 && a.note
                ? `<span style="font-size:10px;color:var(--muted)">not metered</span>`
                : `${money(w.cost).replace(/<[^>]+>/g, "")}<small>${kind}</small>`;
            const sub = a.total_calls === 0 && a.note ? "installed · tokens not exposed locally" : `${tk(w.tokens)} tok`;
            return `<div class="row">${meta.ico}<div class="rname">${meta.name}<small>${sub}</small></div><div class="rval">${dollars}</div></div>`;
          })
          .join("") +
        `<div class="projnote">${localAgentsNote(planMode)}</div>`;

  // Is Alpha (the gateway) connected with real fleet data?
  const connected = !!gatewayUrl && !!poll.fleet && (poll.fleet.workloads.length > 0 || poll.fleet.totals.requests > 0);
  const realized = poll.savings?.realizedMonthly ?? 0;
  const f = (v: number) => (v >= 1000 ? `$${(v / 1000).toFixed(1)}K` : `$${Math.round(v)}`);

  // 5) SAVINGS. Connected users ALWAYS see realized savings (a status report of
  // their own account) — never the prospect pitch, even when it's $0. Only
  // non-connected prospects see the projected "you could save" framing.
  let savingsHtml: string;
  if (connected) {
    const yr = realized * 12;
    const cap =
      realized > 0
        ? "Saved from your traces — and the corpus keeps compounding"
        : "Alpha is capturing your traces — savings grow as they build";
    savingsHtml = `
    <div class="save-hero">
      <div class="save-big">${f(realized)}<span style="font-size:20px;opacity:.7">/mo</span></div>
      <div class="save-cap">${cap}</div>
    </div>
    <div class="proj">
      <div><b>${f(realized)}</b><small>saved /mo</small></div>
      <div><b>${f(yr)}</b><small>saved /year</small></div>
      <div><b>${poll.fleet?.workloads.length ?? 0}</b><small>agents routed</small></div>
    </div>
    <div class="cta" id="tryalpha">Open your dashboard →</div>
    <div class="projnote">Realized savings · cost-per-success vs. baseline</div>`;
  } else {
    // Projection must be based on a stable DAILY spend, independent of the
    // selected view range — else switching to Week/Month would multiply a
    // weekly/monthly total by 365 and blow up. Derive a daily figure:
    //   today  -> spend as-is
    //   week   -> spend / 7
    //   month  -> spend / 30
    const dailySpend = spendRaw / (range === "week" ? 7 : range === "month" ? 30 : 1);
    const daily = dailySpend * 0.24;
    const yr = daily * 365;
    savingsHtml = `
    <div class="save-hero">
      <div class="save-big">${f(daily)}<span style="font-size:20px;opacity:.7">/day</span></div>
      <div class="save-cap">what your traces would save — and that's just the start</div>
    </div>
    <div class="proj">
      <div><b>${f(daily * 30)}</b><small>/month</small></div>
      <div><b>${f(yr)}</b><small>/year</small></div>
      <div><b>${f(yr * 3 * 1.15)}</b><small>3-yr compounded</small></div>
    </div>
    <div class="cta" id="tryalpha">Start compounding with thealpha.ai →</div>
    <div class="projnote">Projected from your real daily spend · illustrative</div>`;
  }

  // 6) FLEET — only when Alpha is connected.
  let fleetSlide: Slide | null = null;
  if (connected && poll.fleet) {
    const wl = poll.fleet.workloads.slice().sort((a, b) => b.windowSpend - a.windowSpend);
    const wlMax = Math.max(...wl.map((w) => w.windowSpend), 1);
    const anomByWl = new Set(poll.fleet.anomalies.map((a) => a.workloadId));
    const fleetHtml =
      wl.length === 0
        ? `<div class="stitle">Your Alpha fleet <span class="sub">spend · 24h</span></div><div style="font-size:11px;color:var(--muted);padding:6px 0">No agents yet</div>`
        : `<div class="stitle">Your Alpha fleet <span class="sub">spend · 24h</span></div>` +
          wl
            .slice(0, 5)
            .map((w) => {
              const dot = anomByWl.has(w.id) ? `<span style="color:var(--red)">●</span> ` : "";
              return provRow(w.name, "#e6b450", w.name.slice(0, 2).toUpperCase(), (w.windowSpend / wlMax) * 100, `${dot}$${w.windowSpend.toFixed(2)}`, `${w.requests} req`);
            })
            .join("");
    fleetSlide = { name: "Alpha fleet", list: true, html: fleetHtml };
  }

  // IMPROVE YOUR AGENT — actionable, not a vanity score. Two things you can act
  // on: recurring errors to fix at the root, and things you keep asking for that
  // should become a reusable skill. (score kept as a small footnote.)
  let reliabilitySlide: Slide | null = null;
  if (rel && g && (rel.errors_to_fix.length || rel.skill_candidates.length)) {
    const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
    const item = (dot: string, phrase: string, n: number) =>
      `<div class="imp-row"><span class="imp-dot" style="background:${dot}"></span><span class="imp-txt">${cap(esc(phrase))}</span><span class="imp-n">${n}×</span></div>`;

    const errors = rel.errors_to_fix.map(([p, n]) => item("var(--red)", p, n)).join("");
    // Skill candidates = workflows you keep asking for by hand, in two or more
    // sessions, with no skill doing them. n = how many times you asked.
    const skillItems = rel.skill_candidates
      .map(
        ([title, n]) =>
          `<div class="imp-row"><span class="imp-dot" style="background:var(--gold)"></span><span class="imp-txt">${cap(esc(title))}</span><span class="imp-n">${n}×</span></div>`,
      )
      .join("");

    reliabilitySlide = {
      name: "Improve your agent",
      list: true,
      html:
        (errors
          ? `<div class="imp-head">Errors your agent keeps hitting <span class="imp-sub">fix the cause</span></div>${errors}`
          : "") +
        (skillItems
          ? `<div class="imp-head"${errors ? ' style="margin-top:10px"' : ""}>${rel.skill_worthy_total} repeat ${rel.skill_worthy_total === 1 ? "workflow" : "workflows"} to turn into skills <span class="imp-sub">asked by hand</span></div>${skillItems}`
          : "") +
        `<div class="imp-foot">Reliability <b style="color:${g.color}">${rel.score}/100</b> · ${rel.high_friction} high-friction of ${rel.conversations} sessions</div>`,
    };
  }

  // Cost per TASK, windowed like everything else. This is the unit that matters:
  // a total tells you what you spent, this tells you what a unit of work costs.
  const stats = taskStats(tasksInRange((local?.agents ?? []).filter((a) => a.available), range));

  // COST PER TASK TYPE — observability slide. Exists ONLY when an observability
  // tool (LangSmith / Langfuse / …) is connected in Settings; traces are
  // fetched from the tool, never uploaded.
  let obsSlides: Slide[] = [];
  for (const o of observability) {
    if ("error" in o) {
      obsSlides.push({
        name: "Task types",
        list: true,
        html: `<div class="stitle">Cost per task type</div><div style="font-size:11px;color:var(--red);padding:6px 0">${esc(o.tool)}: ${esc(o.error)}</div>`,
      });
      continue;
    }
    const ttMax = Math.max(...o.taskTypes.map((t) => t.cost), 1);
    obsSlides.push({
      name: "Task types",
      list: true,
      html:
        `<div class="stitle">Cost per task type <span class="sub">${esc(o.label)} · ${rangeLabel}</span></div>` +
        (o.taskTypes.length === 0
          ? `<div style="font-size:11px;color:var(--muted);padding:6px 0">No traces with usage in this window</div>`
          : o.taskTypes
              .map((t) => {
                const val = t.cost < 0.01 ? "&lt;$0.01" : `$${t.cost >= 100 ? Math.round(t.cost) : t.cost.toFixed(2)}`;
                return provRow(t.name, "#8b5cf6", "◆", (t.cost / ttMax) * 100, val, `${t.runs} runs · ${tk(t.tokens)} tok`);
              })
              .join("")) +
        `<div class="projnote">${usd(o.totalCost)} across ${o.taskTypes.length} task types · computed at API rates</div>`,
    });
  }

  const base: Slide[] = [
    today,
    { name: "By model", list: true, html: modelsHtml },
    { name: "Agents", list: true, html: localHtml },
    costPerTaskSlide(stats, rangeLabel),
  ];
  const apiSpend = providerSpendSlide(providerSpend, range, rangeLabel);
  if (apiSpend) base.push(apiSpend);
  obsSlides = obsSlides.slice(0, 2); // one slide per connected tool, capped
  base.push(...obsSlides);
  if (reliabilitySlide) base.push(reliabilitySlide);
  if (fleetSlide) base.push(fleetSlide);
  base.push({ name: "Savings", html: savingsHtml });
  return base;
}

export function Carousel({ poll, local, observability, providerSpend, range, onRange, planMode, demo, gatewayUrl, onOpenConfig, onHide }: CarouselProps) {
  const [idx, setIdx] = useState(0);
  const [paused, setPaused] = useState(false);
  const slideRef = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setInterval>>();

  // Hero targets (windowed, local coding agents only), animated with a count-up.
  const spendTarget = (local?.agents ?? []).reduce((s, a) => s + agentWindow(a, range).cost, 0);
  const tokTarget = (local?.agents ?? []).reduce((s, a) => s + agentWindow(a, range).tokens, 0);
  const spendAnim = useCountUp(spendTarget);
  const tokAnim = useCountUp(tokTarget);

  // Connected requires a live gateway config AND real fleet data.
  const connected = !!gatewayUrl && !!poll.fleet && (poll.fleet.workloads.length > 0 || poll.fleet.totals.requests > 0);
  // Connected users go to their gateway's dashboard; prospects to the marketing site.
  const alphaTarget = connected ? dashboardUrl(gatewayUrl) : MARKETING_URL;

  const slides = buildSlides(poll, local, observability, providerSpend, planMode, gatewayUrl, range);
  const n = slides.length;
  const i = Math.min(idx, n - 1);
  const cur = slides[i];

  // Rebuild slide HTML only when the slide CHANGES (index or list layout) — not
  // on every count-up frame — so the sparkline animation plays once, not 60×/s.
  // Rebuild slide HTML when the slide changes OR its content changes (range
  // switch, new data) — but NOT on every count-up frame (that's patched below),
  // so the sparkline animation still plays once. cur.html captures range+data.
  useEffect(() => {
    const el = slideRef.current;
    if (!el) return;
    el.className = "slide" + (cur.list ? " list" : "");
    el.innerHTML = cur.html;
    const cta = el.querySelector("#tryalpha");
    if (cta) cta.addEventListener("click", () => openUrl(alphaTarget).catch(() => {}));
  }, [i, cur.html, cur.list, alphaTarget]);

  // During count-up, patch ONLY the hero money/tokens text nodes (hero slide),
  // leaving the sparkline and everything else untouched.
  useEffect(() => {
    if (i !== 0) return;
    const el = slideRef.current;
    if (!el) return;
    const moneyEl = el.querySelector(".money");
    const toksEl = el.querySelector(".toks");
    if (moneyEl) moneyEl.innerHTML = money(spendAnim);
    if (toksEl) toksEl.innerHTML = `${tk(tokAnim)} tokens <span>${RANGE_LABEL[range]}</span>`;
  }, [i, spendAnim, tokAnim, range]);

  useEffect(() => {
    if (paused) return;
    timer.current = setInterval(() => setIdx((x) => (x + 1) % n), 7000);
    return () => clearInterval(timer.current);
  }, [paused, n]);

  const startDrag = (e: React.MouseEvent) => {
    if (e.button === 0) getCurrentWindow().startDragging();
  };
  const stop = (e: React.MouseEvent) => e.stopPropagation();

  return (
    <div className="widget" onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)}>
      <div className="bar" onMouseDown={startDrag}>
        <span className="brand">
          <img
            className="logo"
            src={alphaLogo}
            alt="Alpha"
            draggable={false}
            style={{ cursor: "pointer" }}
            title={connected ? "Open your dashboard" : "thealpha.ai"}
            onClick={() => openUrl(alphaTarget).catch(() => {})}
          />
          <span className="dot" /> <span>{cur.name}</span>
          {demo && (
            <span style={{ fontSize: 8, fontWeight: 800, letterSpacing: ".06em", color: "#0e0d0b", background: "var(--brand)", borderRadius: 3, padding: "1px 4px" }}>DEMO</span>
          )}
        </span>
        <span className="actions">
          <span onClick={() => setIdx((x) => (x - 1 + n) % n)} onMouseDown={stop}>‹</span>
          <span onClick={() => setIdx((x) => (x + 1) % n)} onMouseDown={stop}>›</span>
          <span onClick={onOpenConfig} onMouseDown={stop}>⚙</span>
          <span onClick={onHide} onMouseDown={stop}>–</span>
          <span onClick={() => invoke("quit_app")} onMouseDown={stop}>×</span>
        </span>
      </div>

      <div className="range" onMouseDown={stop}>
        {(["today", "week", "month"] as TimeRange[]).map((r) => (
          <button key={r} className={range === r ? "on" : ""} onClick={() => onRange(r)}>
            {r === "today" ? "Today" : r === "week" ? "Week" : "Month"}
          </button>
        ))}
      </div>

      <div className="slides">
        <div className="slide" ref={slideRef} />
      </div>

      <div className="dots">
        {slides.map((_, di) => (
          <i key={di} className={di === i ? "on" : ""} onClick={() => setIdx(() => di)} />
        ))}
      </div>
    </div>
  );
}
