// Per-API-key usage across every connected provider.
//
// Providers report tokens per key but never cost per key (see connectors.ts), so
// the cost here is computed locally from pricing.json.
//
// We fetch the widest window (30 days, daily buckets) and window it client-side
// for Today / Week / Month, so the range toggle costs no network round trip and
// feels instant — that's why the raw rows stay at day grain.

import { useEffect, useState, useCallback } from "react";
import { CONNECTOR_LIST } from "./providers/connectors";
import { getProviderKey } from "./config";
import type { KeyUsage, KeyUsageRow, KeyUsageResult } from "./providers/types";
import { RANGE_DAYS, type TimeRange } from "./localAgents";

// Usage endpoints are polled every minute. Key NAMES are cached separately in
// connectors.ts on a much slower clock, so a minute poll costs one request per
// provider rather than also re-walking every key/project list.
const POLL_MS = 60_000;
/** Widest window the UI can ask for; everything narrower is a client-side slice. */
export const KEY_USAGE_DAYS = RANGE_DAYS.month;

export interface KeyUsageState {
  rows: KeyUsageRow[];
  errors: KeyUsageResult[];
  loading: boolean;
  refresh: () => void;
}

export function useKeyUsage(): KeyUsageState {
  const [rows, setRows] = useState<KeyUsageRow[]>([]);
  const [errors, setErrors] = useState<KeyUsageResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);
  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      if (document.hidden) {
        timer = setTimeout(tick, POLL_MS);
        return;
      }
      setLoading(true);
      const all: KeyUsageRow[] = [];
      const failed: KeyUsageResult[] = [];
      for (const c of CONNECTOR_LIST) {
        if (!c.fetchKeyUsage) continue; // provider can't break usage down by key
        const key = await getProviderKey(c.id).catch(() => null);
        if (!key) continue;
        try {
          const r = await c.fetchKeyUsage(key, KEY_USAGE_DAYS, ctrl.signal);
          if (r.ok) all.push(...r.rows);
          else failed.push(r);
        } catch {
          // best-effort; a provider that errors just contributes nothing
        }
      }
      if (!cancelled) {
        setRows(all);
        setErrors(failed);
        setLoading(false);
        timer = setTimeout(tick, POLL_MS);
      }
    };

    tick();
    return () => {
      cancelled = true;
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [nonce]);

  return { rows, errors, loading, refresh };
}

/** Today in UTC — provider buckets are UTC-day aligned, so window in UTC too. */
function todayUTC(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Oldest day included in a range, inclusive. */
function rangeStartUTC(range: TimeRange, today: string): string {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - (RANGE_DAYS[range] - 1));
  return d.toISOString().slice(0, 10);
}

/**
 * Collapse the day-grain rows into one KeyUsage per key, for the selected
 * range. Pure — this runs on every Today/Week/Month toggle, no network.
 */
export function aggregateKeys(rows: KeyUsageRow[], range: TimeRange): KeyUsage[] {
  const today = todayUTC();
  const from = rangeStartUTC(range, today);
  const byKey = new Map<string, KeyUsage>();

  for (const r of rows) {
    if (r.day < from || r.day > today) continue;
    let k = byKey.get(r.keyId);
    if (!k) {
      k = {
        provider: r.provider,
        keyId: r.keyId,
        name: r.name,
        tokens: 0,
        cost: 0,
        fullyPriced: true,
        byModel: [],
      };
      byKey.set(r.keyId, k);
    }
    k.tokens += r.tokens;
    k.cost += r.cost;
    if (!r.priced) k.fullyPriced = false;
    const m = k.byModel.find((x) => x.model === r.model);
    if (m) {
      m.tokens += r.tokens;
      m.cost += r.cost;
    } else {
      k.byModel.push({ model: r.model, tokens: r.tokens, cost: r.cost });
    }
  }

  const keys = [...byKey.values()].sort((a, b) => b.cost - a.cost);
  for (const k of keys) k.byModel.sort((a, b) => b.cost - a.cost);
  return keys;
}
