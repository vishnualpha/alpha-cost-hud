# Alpha Cost HUD

An always-on-top desktop widget that shows what your LLM usage actually costs —
your local coding agents, your providers, all in one place. Built with
[Tauri](https://tauri.app) (Rust + web), it's ~6 MB and sips memory, so you can
leave it running all day.

<p align="center">
  <img src="docs/demo.gif" alt="Alpha Cost HUD in action" width="480" />
</p>

> Your keys and data never leave your device. It reads local logs and calls
> provider APIs directly from your machine — nothing is sent anywhere.

## What it shows

A compact carousel that auto-advances through:

- **Today / Week / Month** — total spend + tokens across every source you connect
- **By provider** — spend per provider (OpenAI, Anthropic, OpenRouter, …)
- **Top models** — your heaviest models, aggregated across all sources
- **Local coding agents** — **Claude Code** and **Codex** cost, read straight
  from disk (`~/.claude`, `~/.codex`). Zero setup, no API key. Because these are
  usually flat-fee subscriptions, the number is shown as *API-equivalent value*
  (what the tokens would cost at pay-as-you-go rates).
- **Cost per task** — what one *unit of work* costs, plus how much of that was
  **rework**. See [below](#cost-per-task-and-what-retries-cost).
- **Savings** — what smarter routing could save

### Where the numbers come from

| Source | How | Needs |
|---|---|---|
| Claude Code | reads `~/.claude/projects/**/*.jsonl` token usage | nothing |
| Codex | reads `~/.codex/sessions/**/rollout-*.jsonl` | nothing |
| OpenRouter | `GET /api/v1/credits` | any API key |
| OpenAI | `GET /v1/organization/costs` | **admin** key (`sk-admin-…`) |
| Anthropic | `GET /v1/organizations/cost_report` | **admin** key (`sk-ant-admin-…`) |
| Alpha | `GET /v1/metrics/fleet` | account login |

**Why some providers need an admin key:** a normal API key lets you *make* calls
but can't *read* your past spend — that's the provider's own limitation, not
ours. OpenAI and Anthropic only expose cost to an org admin key. The reliable,
zero-setup sources are your **local agents**, which log every request to disk.

## Cost per task — and what retries cost

A daily total tells you what you spent. It doesn't tell you whether that was
cheap. For that you need the cost of **one unit of work**, and how much of it
you paid twice for.

|  | What it means |
|---|---|
| **Cost per task** | Mean spend per task. |
| **Cost per outcome** | Total spend ÷ tasks that actually *landed*. Always ≥ cost per task — the gap is what you paid for work that didn't finish. |
| **Retries** | Times you had to *correct* the agent. |
| **Retry cost** | What the agent spent working on those corrections — the price of not getting it right the first time. |

### In a coding IDE, a task is a session

Claude Code and Codex already write one transcript per session, so no setup is
needed — the HUD reads them the same way it reads cost.

- A **retry** is a re-prompt that carries a correction cue (*"that's broken"*,
  *"fix the…"*, *"still failing"*). A plain follow-up — *"now do the next
  thing"* — is new work, not a retry. This distinction matters: a long coding
  session is *mostly* re-prompts, so counting all of them would report ~100%
  rework and tell you nothing.
- **Retry cost** is the spend from a correction until your next non-correction
  prompt.
- A task **landed** if the agent had the last word and you weren't still
  correcting it.

These are heuristics read out of a transcript, not a ground-truth label. They're
useful as a trend and a relative comparison ("this week's rework doubled"),
not as an invoice line.

### For everything else, hand it a trace

Any other agent or workflow — LangGraph, CrewAI, an OTel-instrumented service,
your own JSONL — gets the same numbers from its trace. Open the ⚙ gear →
**Analyze a trace**, then drop the file on the window or pick it.

- **Formats**: JSON, JSON Lines, or a JSON object wrapping a record list. There
  are no per-vendor adapters — the parser walks the JSON and normalizes key
  names, so OpenAI/Anthropic request logs, OpenTelemetry GenAI spans, and
  LangSmith/LangGraph exports all work as-is.
- **Needs**: per-call token counts (`input_tokens`/`prompt_tokens`,
  `output_tokens`/`completion_tokens`, `gen_ai.usage.*`, …) or a `cost` field.
  A reported cost always wins over a computed one.
- **Tasks** are grouped by whatever id the trace carries — `trace_id`,
  `session_id`, `conversation_id`, `run_id`, and friends. With no such id, the
  whole file is treated as one task (and the HUD says so).
- **Retries** come from an explicit `retry`/`attempt` field, or from a failed
  step followed by the same step repeating.
- Nested traces are handled: when a parent span rolls up its children's usage,
  only the leaves are counted, so the bill isn't doubled.

The file is read on your machine, in-process. Nothing is uploaded, and only the
computed numbers are saved.

## Privacy

- **API keys** are stored in your **OS keychain** (encrypted), never on disk in
  plaintext, never transmitted anywhere except directly to the provider you
  entered them for.
- **Local agent data** is read from files already on your machine and never
  leaves it.
- Non-secret settings (gateway URL, chosen workspace, preferences) live in a
  local config file.

This is open source specifically so you can verify all of the above.

## Pricing

Local coding agents (Claude Code, Codex) on a subscription pay a flat fee, so
the HUD computes **API-equivalent value** — your token usage priced at
pay-as-you-go rates. Those per-model rates live in
[`src-tauri/pricing.json`](src-tauri/pricing.json), matched by model-ID prefix.

- **New model or price change?** Edit `pricing.json` and open a PR — no Rust
  needed. More-specific prefixes (`gpt-4o-mini`) must come before less-specific
  ones (`gpt-4o`); the first matching rule wins.
- **Override locally without rebuilding:** drop a `pricing.json` with the same
  shape at `~/.config/alpha-cost-hud/pricing.json`. It fully replaces the
  bundled table on next launch. A malformed file is ignored (bundled defaults
  win), so a bad edit can't zero out your costs.

## Install

Grab the installer for your platform from
[Releases](https://github.com/vishnualpha/alpha-cost-hud/releases/latest):

| Platform | File | First-launch note |
|---|---|---|
| **macOS** (Apple Silicon + Intel) | `.dmg` | Drag to Applications, then **right-click → Open** |
| **Windows** | `.msi` or `.exe` | On the SmartScreen prompt: **More info → Run anyway** |
| **Linux** | `.AppImage` or `.deb` | AppImage: `chmod +x` then run; or `sudo dpkg -i` the `.deb` |

**These are unsigned builds** — this is an open-source tool, so we don't ship
code-signing certificates. Your OS will warn about an "unidentified developer";
the steps above get past it. If you'd rather not trust a binary, the source is
right here — [build it yourself](#build-from-source).

## Build from source

Requires [Node](https://nodejs.org) and the
[Rust toolchain](https://rustup.rs) (Tauri prerequisites:
https://tauri.app/start/prerequisites/).

```bash
npm install
npm run tauri dev      # run in development
npm run tauri build    # produce a release build + installer
```

## About Alpha

Alpha ([thealpha.ai](https://thealpha.ai)) is the **agent operating layer** —
one layer between your agents and every model. It gives you cost control
(per-agent budgets, spend that doesn't run 3–4× over forecast), reliability
visibility (end-to-end run tracing — cost, latency, tokens, failures), and
**intelligence ownership**: the traces, memory, and fine-tuning your agents
generate stay in *your* workspace. Priced by agents, not seats. Always BYOK.

> **Ownership is the alpha.**

This HUD is a free, standalone companion — it works with zero setup on your local
data. Connecting Alpha turns every request into a trace you own and adds realized
savings plus a per-agent fleet view.

## License

[MIT](./LICENSE)
