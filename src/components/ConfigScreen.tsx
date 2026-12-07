import { useState, useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open as openUrl } from "@tauri-apps/plugin-shell";
import type { Settings, ObservabilityConfig } from "../config";
import {
  getObservabilityKey,
  saveObservabilityKey,
  clearObservabilityKey,
  getProviderKey,
  saveProviderKey,
  clearProviderKey,
} from "../config";
import { PROVIDERS, fetchProviderSpend, type ProviderInfo } from "../providers";
import { login, fetchWorkspacesWithToken, mintKey, type Workspace } from "../gateway";
import alphaLogo from "../assets/alpha-logo.png";

const DEFAULT_URL = "https://api.thealpha.ai";

interface ConfigScreenProps {
  settings: Settings;
  apiKey: string;
  onSave: (settings: Settings, apiKey: string) => Promise<void>;
  onToggleDemo: (on: boolean) => void;
  onSetPlan: (plan: Settings["planMode"]) => void;
  onSetBudget: (budget: number) => void;
  onSetObservability: (tools: ObservabilityConfig[]) => void;
  onSetProviders: (ids: string[]) => void;
  onDisconnect: () => void;
  onCancel?: () => void;
}

type Step = "login" | "workspace";

export function ConfigScreen({
  settings,
  apiKey,
  onSave,
  onToggleDemo,
  onSetPlan,
  onSetBudget,
  onSetObservability,
  onSetProviders,
  onDisconnect,
  onCancel,
}: ConfigScreenProps) {
  const [step, setStep] = useState<Step>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [baseUrl, setBaseUrl] = useState(settings.baseUrl || DEFAULT_URL);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [token, setToken] = useState<string | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspaceId, setWorkspaceId] = useState("");

  const connected = !!settings.workspaceId && !!apiKey;

  const doLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !email.trim() || !password) return;
    setBusy(true);
    setError(null);
    try {
      const url = baseUrl.trim().replace(/\/+$/, "");
      const tok = await login(url, email.trim(), password);
      const ws = await fetchWorkspacesWithToken(url, tok);
      if (ws.length === 0) throw new Error("No workspaces on this account");
      setToken(tok);
      setWorkspaces(ws);
      setWorkspaceId(ws[0].id);
      setBaseUrl(url);
      setPassword(""); // never keep the password around
      setStep("workspace");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Login failed");
    } finally {
      setBusy(false);
    }
  };

  const doConnect = async () => {
    if (busy || !token || !workspaceId) return;
    setBusy(true);
    setError(null);
    try {
      const key = await mintKey(baseUrl, token);
      const name = workspaces.find((w) => w.id === workspaceId)?.name ?? "";
      await onSave(
        { ...settings, baseUrl, workspaceId, workspaceName: name },
        key,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create key");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="config">
      <div
        className="config-bar"
        onMouseDown={(e) => e.button === 0 && getCurrentWindow().startDragging()}
      >
        <span className="hud-title">
          <img className="hud-logo" src={alphaLogo} alt="Alpha" draggable={false} />
          {step === "login" ? "Connect Alpha" : "Choose workspace"}
        </span>
        <button
          className="icon-btn"
          title="Back to HUD"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => onCancel?.()}
        >
          ×
        </button>
      </div>

      {step === "login" ? (
        <form className="config-body" onSubmit={doLogin}>
          {connected && (
            <div className="connected-banner">
              ● Connected to <b>{settings.workspaceName}</b>
            </div>
          )}
          <p className="providers-intro">
            Sign in with your Alpha account — we&apos;ll set up the connection for you.
          </p>
          <label>
            Email
            <input
              type="email"
              placeholder="you@company.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoFocus
            />
          </label>
          <label>
            Password
            <input
              type="password"
              placeholder="••••••••"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          <details className="adv">
            <summary>Advanced</summary>
            <label>
              Gateway URL
              <input type="url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
            </label>
          </details>

          {error && <span className="hint err">{error}</span>}

          <PlanRow settings={settings} onSetPlan={onSetPlan} />
          <BudgetRow settings={settings} onSetBudget={onSetBudget} />
          <ProviderKeysRow settings={settings} onSetProviders={onSetProviders} />
          <ObservabilityRow settings={settings} onSetObservability={onSetObservability} />
          <DemoRow settings={settings} onToggleDemo={onToggleDemo} />

          <div className="config-actions">
            {connected && (
              <button type="button" className="btn ghost disconnect" onClick={onDisconnect}>
                Disconnect
              </button>
            )}
            <button type="submit" className="btn" disabled={busy || !email.trim() || !password}>
              {busy ? "Signing in…" : "Sign in"}
            </button>
          </div>
        </form>
      ) : (
        <div className="config-body">
          <p className="providers-intro">Which workspace should the HUD track?</p>
          <label>
            Workspace
            <select value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)}>
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
          {error && <span className="hint err">{error}</span>}
          <div className="config-actions">
            <button type="button" className="btn ghost" onClick={() => setStep("login")}>
              Back
            </button>
            <button type="button" className="btn" disabled={busy || !workspaceId} onClick={doConnect}>
              {busy ? "Connecting…" : "Connect"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function BudgetRow({
  settings,
  onSetBudget,
}: {
  settings: Settings;
  onSetBudget: (b: number) => void;
}) {
  return (
    <label>
      Daily budget (USD)
      <input
        type="number"
        min="0"
        step="1"
        placeholder="e.g. 20 — leave empty for none"
        value={settings.dailyBudget || ""}
        onChange={(e) => onSetBudget(Math.max(0, Number(e.target.value) || 0))}
      />
      <span className="hint">
        Tracks a real under-budget streak from your actual daily spend.
      </span>
    </label>
  );
}

function PlanRow({
  settings,
  onSetPlan,
}: {
  settings: Settings;
  onSetPlan: (p: Settings["planMode"]) => void;
}) {
  return (
    <label>
      How you pay for Claude Code / Codex
      <select
        value={settings.planMode}
        onChange={(e) => onSetPlan(e.target.value as Settings["planMode"])}
      >
        <option value="subscription">Subscription — show API-equivalent value</option>
        <option value="api">Pay-as-you-go API — show real spend</option>
      </select>
      <span className="hint">On a subscription the token cost is equivalent API value, not a bill.</span>
    </label>
  );
}

// Supported observability tools. Cost per task type is read from the connected
// tool's trace API — no trace files are uploaded, ever.
const OBS_TOOLS: Array<{ id: string; label: string; keyHint: string; url: string; needsUrl: boolean }> = [
  {
    id: "langfuse",
    label: "Langfuse",
    keyHint: "Public + secret key — pk-lf-… sk-lf-… (paste both)",
    url: "https://cloud.langfuse.com",
    needsUrl: true,
  },
  {
    id: "langsmith",
    label: "LangSmith",
    keyHint: "API key — lsv2_pt_…",
    url: "https://smith.langchain.com/settings",
    needsUrl: false,
  },
];

function ObservabilityRow({
  settings,
  onSetObservability,
}: {
  settings: Settings;
  onSetObservability: (tools: ObservabilityConfig[]) => void;
}) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [urlDrafts, setUrlDrafts] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});

  // Nothing to preload — presence is expressed by settings.observability itself.
  useEffect(() => {}, []);

  const save = async (t: (typeof OBS_TOOLS)[number], key: string, label: string, fallbackUrl: string) => {
    const url = urlDrafts[t.id] ?? fallbackUrl;
    const trimmed = key.trim();
    if (!trimmed) return;
    try {
      await saveObservabilityKey(t.id, trimmed);
      const readBack = await getObservabilityKey(t.id);
      if (readBack !== trimmed) throw new Error("key did not persist to keychain");
      const next = (settings.observability ?? []).filter((o) => o.id !== t.id);
      next.push({
        id: t.id,
        baseUrl: t.needsUrl ? url.trim().replace(/\/+$/, "") : "",
        label: label.trim() || t.label,
        connected: true,
      });
      onSetObservability(next);
      setDrafts((d) => ({ ...d, [t.id]: "" }));
      setErrors((e) => ({ ...e, [t.id]: "" }));
    } catch (err) {
      setErrors((e) => ({
        ...e,
        [t.id]: err instanceof Error ? err.message : "failed to save key",
      }));
    }
  };

  const remove = async (t: (typeof OBS_TOOLS)[number]) => {
    await clearObservabilityKey(t.id).catch(() => {});
    onSetObservability((settings.observability ?? []).filter((o) => o.id !== t.id));
    setErrors((e) => ({ ...e, [t.id]: "" }));
  };

  return (
    <div className="trace-row">
      <span>
        <b>Cost per task type</b>
        <small>
          Connect an observability tool (LangSmith, Langfuse) and the HUD shows cost per
          task type from its traces — nothing is uploaded.
        </small>
      </span>
      <div className="obs-tools">
        {OBS_TOOLS.map((t) => {
          const cfg = (settings.observability ?? []).find((o) => o.id === t.id);
          return (
            <div key={t.id} className="provider-item">
              <div className="provider-head">
                <span className="provider-name">{t.label}</span>
                {cfg?.connected ? (
                  <span className="provider-connected">● connected</span>
                ) : (
                  <button
                    type="button"
                    className="provider-getkey"
                    onClick={() => openUrl(t.url).catch(() => {})}
                  >
                    get key ↗
                  </button>
                )}
              </div>
              {cfg?.connected ? (
                <div className="provider-row">
                  <span className="provider-masked">connected · {cfg.label}</span>
                  <button type="button" className="btn ghost small" onClick={() => remove(t)}>
                    Remove
                  </button>
                </div>
              ) : (
                <div className="provider-row">
                  <input
                    type="password"
                    placeholder={t.keyHint}
                    value={drafts[t.id] ?? ""}
                    onChange={(e) => setDrafts((d) => ({ ...d, [t.id]: e.target.value }))}
                  />
                  <button
                    type="button"
                    className="btn small"
                    disabled={!(drafts[t.id] ?? "").trim()}
                    onClick={() => save(t, drafts[t.id] ?? "", t.label, t.url)}
                  >
                    Save
                  </button>
                </div>
              )}
              {t.needsUrl && !cfg?.connected && (
                <input
                  type="url"
                  placeholder="Langfuse URL — https://cloud.langfuse.com (or self-host)"
                  value={urlDrafts[t.id] ?? "https://cloud.langfuse.com"}
                  onChange={(e) => setUrlDrafts((d) => ({ ...d, [t.id]: e.target.value }))}
                />
              )}
              {errors[t.id] && <span className="hint err">{errors[t.id]}</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Admin keys for direct provider spend. A key is only kept if the provider's
// cost API accepts it, so a wrong key type fails here instead of silently
// showing an empty slide.
function ProviderKeysRow({
  settings,
  onSetProviders,
}: {
  settings: Settings;
  onSetProviders: (ids: string[]) => void;
}) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const saved = settings.providers ?? [];

  const setError = (id: string, msg: string) => setErrors((e) => ({ ...e, [id]: msg }));

  const save = async (p: ProviderInfo) => {
    const key = (drafts[p.id] ?? "").trim();
    if (!key || busy) return;
    if (!key.startsWith(p.keyPrefix)) {
      setError(p.id, p.wrongKey);
      return;
    }
    setBusy(p.id);
    setError(p.id, "");
    try {
      const check = await fetchProviderSpend(p.id, key);
      if (!check.ok) throw new Error(check.error ?? "the provider rejected the key");
      await saveProviderKey(p.id, key);
      if ((await getProviderKey(p.id)) !== key) throw new Error("key did not persist to keychain");
      onSetProviders([...saved.filter((id) => id !== p.id), p.id]);
      setDrafts((d) => ({ ...d, [p.id]: "" }));
    } catch (err) {
      setError(p.id, err instanceof Error ? err.message : "failed to save key");
    } finally {
      setBusy(null);
    }
  };

  const remove = async (p: ProviderInfo) => {
    await clearProviderKey(p.id).catch(() => {});
    onSetProviders(saved.filter((id) => id !== p.id));
    setError(p.id, "");
  };

  return (
    <div className="trace-row">
      <span>
        <b>Provider API spend</b>
        <small>
          Add an admin key and the HUD shows what each provider billed you, by model.
          Keys stay in your OS keychain.
        </small>
      </span>
      <div className="obs-tools">
        {PROVIDERS.map((p) => {
          const on = saved.includes(p.id);
          return (
            <div key={p.id} className="provider-item">
              <div className="provider-head">
                <span className="provider-name">{p.label}</span>
                {on ? (
                  <span className="provider-connected">● connected</span>
                ) : (
                  <button
                    type="button"
                    className="provider-getkey"
                    onClick={() => openUrl(p.keyUrl).catch(() => {})}
                  >
                    get key ↗
                  </button>
                )}
              </div>
              {on ? (
                <div className="provider-row">
                  <span className="provider-masked">admin key saved</span>
                  <button type="button" className="btn ghost small" onClick={() => remove(p)}>
                    Remove
                  </button>
                </div>
              ) : (
                <div className="provider-row">
                  <input
                    type="password"
                    placeholder={p.keyHint}
                    value={drafts[p.id] ?? ""}
                    onChange={(e) => setDrafts((d) => ({ ...d, [p.id]: e.target.value }))}
                  />
                  <button
                    type="button"
                    className="btn small"
                    disabled={!(drafts[p.id] ?? "").trim() || busy !== null}
                    onClick={() => save(p)}
                  >
                    {busy === p.id ? "Checking…" : "Save"}
                  </button>
                </div>
              )}
              {errors[p.id] && <span className="hint err">{errors[p.id]}</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function DemoRow({
  settings,
  onToggleDemo,
}: {
  settings: Settings;
  onToggleDemo: (on: boolean) => void;
}) {
  return (
    <label className="demo-toggle">
      <input type="checkbox" checked={settings.demoMode} onChange={(e) => onToggleDemo(e.target.checked)} />
      <span>
        Demo mode
        <span className="hint">Show sample data — no account needed</span>
      </span>
    </label>
  );
}
