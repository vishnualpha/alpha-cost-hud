// Pluggable direct-provider connectors. Each provider (Anthropic, OpenAI,
// OpenRouter, …) implements this interface. Keys live in the OS keychain; all
// calls go through Tauri's HTTP plugin (Rust-side) so there's no CORS problem,
// exactly like the gateway client. Modeled on how CostGoat/CodexBar connect:
// local API keys, no consumer OAuth (no cost API exists behind those logins).

export type ProviderId = "anthropic" | "openai" | "openrouter";

/**
 * Spend attributable to ONE API key.
 *
 * Neither provider exposes cost per key: Anthropic's `cost_report` groups only
 * by description/workspace, OpenAI's `costs` only by line_item/project. What
 * they DO expose per key is tokens, so `cost` here is computed — tokens priced
 * through the same `pricing.json` table the local agents use (Rust
 * `price_usage`). It will differ slightly from the provider's invoice, which is
 * why the UI labels it as computed rather than billed.
 */
export interface KeyUsage {
  provider: ProviderId;
  /** Provider's key id (Anthropic `apikey_…`, OpenAI `key_…`). */
  keyId: string;
  /** Human name from the key-listing endpoint; null if it couldn't be resolved. */
  name: string | null;
  tokens: number;
  cost: number;
  /** True if every model in this key's usage matched a pricing rule. */
  fullyPriced: boolean;
  byModel: Array<{ model: string; tokens: number; cost: number }>;
}

export interface ProviderResult {
  // Real connectors use ProviderId; demo/mock rows may carry any label string.
  provider: ProviderId | string;
  // Optional display name — overrides the connector lookup when set (demo rows).
  label?: string;
  // Spend for the current window (today, in USD). null if the provider only
  // exposes a credit balance, not per-window spend.
  spendToday: number | null;
  // Remaining prepaid credit balance in USD, if the provider exposes one.
  creditsRemaining: number | null;
  // Optional per-model split for the expanded panel.
  byModel?: Array<{ model: string; cost: number }>;
  // True if the call succeeded; on failure `error` explains why.
  ok: boolean;
  error?: string;
}

/**
 * One day's usage of one model on one API key — the raw grain we keep.
 *
 * Both providers return DAILY buckets (`bucket_width=1d`), so we hold onto the
 * bucket dates instead of pre-summing. That's what lets Today / Week / Month
 * window the numbers with no refetch: these are org-wide admin reports and each
 * refresh also walks the key list to resolve names, so re-requesting on every
 * toggle would be slow and rate-limit-prone.
 */
export interface KeyUsageRow {
  provider: ProviderId;
  keyId: string;
  name: string | null;
  /** UTC bucket date, YYYY-MM-DD. Provider buckets are UTC-day aligned. */
  day: string;
  model: string;
  tokens: number;
  cost: number;
  /** False when the model matched no pricing rule (default rate applied). */
  priced: boolean;
}

export interface KeyUsageResult {
  provider: ProviderId;
  rows: KeyUsageRow[];
  ok: boolean;
  error?: string;
}

export interface ProviderConnector {
  id: ProviderId;
  label: string;
  // Human hint for the key field (e.g. "Admin key — sk-ant-admin-…").
  keyHint: string;
  // Where to get the key.
  keyUrl: string;
  fetchUsage(apiKey: string, signal?: AbortSignal): Promise<ProviderResult>;
  /**
   * Per-API-key, per-DAY tokens for the last `days`, priced locally. Absent on
   * providers whose admin API can't break usage down by key (e.g. OpenRouter).
   */
  fetchKeyUsage?(apiKey: string, days: number, signal?: AbortSignal): Promise<KeyUsageResult>;
}
