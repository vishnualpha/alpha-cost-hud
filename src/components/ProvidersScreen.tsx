import { useState, useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open as openUrl } from "@tauri-apps/plugin-shell";
import { getProviderKey, saveProviderKey, clearProviderKey } from "../config";
import { CONNECTOR_LIST } from "../providers/connectors";
import type { KeyUsage } from "../providers/types";
import alphaLogo from "../assets/alpha-logo.png";

interface ProvidersScreenProps {
  onClose: () => void;
  keys: KeyUsage[];
  keysLoading: boolean;
  selectedKeyId: string | null;
  onSelectKey: (keyId: string | null) => void;
  /** Active Today/Week/Month range — the key costs below are scoped to it. */
  rangeLabel: string;
}

const keyMoney = (v: number) =>
  v >= 100 ? `$${Math.round(v).toLocaleString()}` : v > 0 && v < 0.01 ? "<$0.01" : `$${v.toFixed(2)}`;

export function ProvidersScreen({
  onClose,
  keys,
  keysLoading,
  selectedKeyId,
  onSelectKey,
  rangeLabel,
}: ProvidersScreenProps) {
  // Track a draft key per provider + whether one is already stored.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [stored, setStored] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    (async () => {
      const present: Record<string, boolean> = {};
      for (const c of CONNECTOR_LIST) {
        present[c.id] = !!(await getProviderKey(c.id).catch(() => null));
      }
      setStored(present);
    })();
  }, []);

  const save = async (id: string) => {
    const key = (drafts[id] ?? "").trim();
    if (!key) return;
    setErrors((e) => ({ ...e, [id]: "" }));
    try {
      await saveProviderKey(id, key);
      // Verify it actually round-tripped to the keychain — don't claim success
      // on a silent failure.
      const readBack = await getProviderKey(id);
      if (readBack !== key) throw new Error("key did not persist to keychain");
      setStored((s) => ({ ...s, [id]: true }));
      setDrafts((d) => ({ ...d, [id]: "" }));
    } catch (err) {
      setErrors((e) => ({
        ...e,
        [id]: err instanceof Error ? err.message : "failed to save key",
      }));
    }
  };

  const remove = async (id: string) => {
    await clearProviderKey(id).catch(() => {});
    setStored((s) => ({ ...s, [id]: false }));
    setErrors((e) => ({ ...e, [id]: "" }));
  };

  return (
    <div className="config">
      <div
        className="config-bar"
        onMouseDown={(e) => e.button === 0 && getCurrentWindow().startDragging()}
      >
        <span className="hud-title">
          <img className="hud-logo" src={alphaLogo} alt="Alpha" draggable={false} />
          Direct providers
        </span>
        {/* Must stop propagation: the bar starts a window drag on mousedown,
            and on Windows that native move loop eats the mouseup, so onClick
            would never fire. Same guard as the config screen's close button. */}
        <button
          className="icon-btn"
          title="Done"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={onClose}
        >
          ✓
        </button>
      </div>

      <div className="config-body">
        <p className="providers-intro">
          Track spend directly from a provider. Keys stay in your OS keychain and
          never leave your device.
        </p>
        {(keys.length > 0 || keysLoading) && (
          <>
            <div className="imp-head">
              Report on <span className="imp-sub">{rangeLabel}</span>
            </div>
            <div
              className={`keyrow${selectedKeyId === null ? " on" : ""}`}
              onClick={() => onSelectKey(null)}
            >
              <span className="keyradio">{selectedKeyId === null ? "\u25c9" : "\u25cb"}</span>
              <span className="keyname">
                All API keys
                <small>{keys.length} key{keys.length === 1 ? "" : "s"} with usage</small>
              </span>
              <span className="keycost">{keyMoney(keys.reduce((a, k) => a + k.cost, 0))}</span>
            </div>
            {keys.map((k) => (
              <div
                key={k.keyId}
                className={`keyrow${selectedKeyId === k.keyId ? " on" : ""}`}
                onClick={() => onSelectKey(k.keyId)}
              >
                <span className="keyradio">{selectedKeyId === k.keyId ? "\u25c9" : "\u25cb"}</span>
                <span className="keyname">
                  {k.name ?? k.keyId}
                  <small>
                    {k.provider} · {k.byModel[0]?.model ?? "—"}
                    {k.fullyPriced ? "" : " · unpriced model"}
                  </small>
                </span>
                <span className="keycost">{keyMoney(k.cost)}</span>
              </div>
            ))}
            <p className="providers-note">
              Providers report <b>tokens</b> per key but not cost — no provider&apos;s cost
              endpoint can group by API key. These are computed from those tokens at
              <b> pricing.json</b> rates, so they track your bill closely but won&apos;t match
              it to the cent.
            </p>
          </>
        )}

        <p className="providers-note">
          Most providers only expose spend to an <b>admin/org key</b> — a normal
          key can make calls but can&apos;t read past cost. For full, reliable cost
          tracking, use your <b>local agents</b> (Claude Code / Codex, read from
          disk) or route traffic through <b>Alpha</b>.
        </p>

        {CONNECTOR_LIST.map((c) => (
          <div key={c.id} className="provider-item">
            <div className="provider-head">
              <span className="provider-name">{c.label}</span>
              {stored[c.id] ? (
                <span className="provider-connected">● connected</span>
              ) : (
                <button
                  className="provider-getkey"
                  onClick={() => openUrl(c.keyUrl).catch(() => {})}
                >
                  get key ↗
                </button>
              )}
            </div>
            {stored[c.id] ? (
              <div className="provider-row">
                <span className="provider-masked">key saved ••••••••</span>
                <button className="btn ghost small" onClick={() => remove(c.id)}>
                  Remove
                </button>
              </div>
            ) : (
              <div className="provider-row">
                <input
                  type="password"
                  placeholder={c.keyHint}
                  value={drafts[c.id] ?? ""}
                  onChange={(e) =>
                    setDrafts((d) => ({ ...d, [c.id]: e.target.value }))
                  }
                />
                <button
                  className="btn small"
                  disabled={!(drafts[c.id] ?? "").trim()}
                  onClick={() => save(c.id)}
                >
                  Save
                </button>
              </div>
            )}
            {errors[c.id] && <span className="hint err">{errors[c.id]}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}
