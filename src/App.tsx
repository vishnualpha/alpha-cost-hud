import { useEffect, useState, useCallback } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import {
  loadSettings,
  saveSettings,
  getApiKey,
  saveApiKey,
  clearApiKey,
  toGatewayConfig,
  getProviderKey,
  type Settings,
  type ObservabilityConfig,
} from "./config";
import type { GatewayConfig } from "./gateway";
import { usePolling } from "./usePolling";
import { useLocalAgents } from "./useLocalAgents";
import { type TimeRange } from "./localAgents";
import { Hud } from "./components/Hud";
import { ConfigScreen } from "./components/ConfigScreen";
import {
  fetchObservabilityAnalyses,
  type ObservabilityAnalysis,
} from "./observability";
import { fetchProviderSpend, type ProviderId, type ProviderSpend } from "./providers";
import { MOCK_POLL, MOCK_LOCAL, MOCK_PROVIDER_SPEND } from "./mockData";

export function App() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [apiKey, setApiKey] = useState<string | null>(null);
  const [config, setConfig] = useState<GatewayConfig | null>(null);
  const [showConfig, setShowConfig] = useState(false);
  // Lifted out of the carousel: the providers screen scopes its per-key list by
  // the same Today/Week/Month range.
  const [range, setRange] = useState<TimeRange>("today");
  const [obs, setObs] = useState<Array<ObservabilityAnalysis | { tool: string; error: string }>>([]);

  // Load persisted settings + keychain key on boot.
  useEffect(() => {
    (async () => {
      const s = await loadSettings();
      const k = await getApiKey();
      setSettings(s);
      setApiKey(k);
      const cfg = toGatewayConfig(s, k);
      setConfig(cfg);
      // Always land on the HUD. It works with zero setup (reads local coding
      // agents from disk), so a new user sees their real data immediately.
      // Connecting Alpha is opt-in via the ⚙ gear.
      // IMPORTANT: never restore click-through on boot. If it were on, the whole
      // window would ignore mouse events and you couldn't click the toggle to
      // turn it back off — a lockout with no recovery. Always start interactive;
      // click-through is a per-session toggle only. Force it OFF here.
      await invoke("set_click_through", { ignore: false }).catch(() => {});
      if (s.clickThrough) {
        // Heal any persisted "on" state so it doesn't come back next launch.
        await saveSettings({ ...s, clickThrough: false }).catch(() => {});
        setSettings((prev) => (prev ? { ...prev, clickThrough: false } : prev));
      }
    })();
  }, []);

  const realPoll = usePolling(config);
  const realLocal = useLocalAgents();

  // Observability analyses: fetched only when a tool is connected, on a slow
  // clock (these APIs are slow + rate-limited, and task mixes change slowly).
  const connectedObs = (settings?.observability ?? []).filter((o) => o.connected);
  useEffect(() => {
    if (connectedObs.length === 0) {
      setObs([]);
      return;
    }
    let cancelled = false;
    const run = async () => {
      if (document.hidden) return;
      const days = range === "today" ? 1 : range === "week" ? 7 : 30;
      const out = await fetchObservabilityAnalyses(connectedObs, days).catch(() => []);
      if (!cancelled) setObs(out);
    };
    run();
    const t = setInterval(run, 5 * 60_000); // every 5 min
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [JSON.stringify(connectedObs), range]);

  // Billed provider spend (admin keys). Always the full 30 days at day grain,
  // so the range toggle never refetches; these are org-wide reports, so poll
  // slowly.
  const [spend, setSpend] = useState<ProviderSpend[]>([]);
  const providerIds = (settings?.providers ?? []).join(",");
  useEffect(() => {
    const ids = providerIds ? (providerIds.split(",") as ProviderId[]) : [];
    if (ids.length === 0) {
      setSpend([]);
      return;
    }
    let cancelled = false;
    const run = async () => {
      if (document.hidden) return;
      const out = await Promise.all(
        ids.map(async (id): Promise<ProviderSpend> => {
          const key = await getProviderKey(id).catch(() => null);
          if (!key) {
            return { provider: id, ok: false, error: "key missing from keychain", rows: [], creditsRemaining: null, excludesToday: false };
          }
          return fetchProviderSpend(id, key);
        }),
      );
      if (!cancelled) setSpend(out);
    };
    run();
    const t = setInterval(run, 5 * 60_000);
    const onVisible = () => !document.hidden && run();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [providerIds]);

  const demo = settings?.demoMode ?? false;
  const poll = demo ? { ...MOCK_POLL, lastUpdated: Date.now() } : realPoll;
  const local = demo ? MOCK_LOCAL : realLocal.data;

  const handleSave = useCallback(
    async (next: Settings, nextKey: string) => {
      await saveSettings(next);
      await saveApiKey(nextKey);
      await invoke("set_click_through", { ignore: next.clickThrough }).catch(() => {});
      setSettings(next);
      setApiKey(nextKey);
      setConfig(toGatewayConfig(next, nextKey));
      setShowConfig(false);
    },
    [],
  );

  const toggleDemo = useCallback(
    async (on: boolean) => {
      if (!settings) return;
      const next = { ...settings, demoMode: on };
      await saveSettings(next);
      setSettings(next);
      if (on) setShowConfig(false); // demo needs no gateway — go straight to HUD
    },
    [settings],
  );

  const setPlan = useCallback(
    async (plan: Settings["planMode"]) => {
      if (!settings) return;
      const next = { ...settings, planMode: plan };
      await saveSettings(next);
      setSettings(next);
    },
    [settings],
  );

  const setBudget = useCallback(
    async (budget: number) => {
      if (!settings) return;
      const next = { ...settings, dailyBudget: budget };
      await saveSettings(next);
      setSettings(next);
    },
    [settings],
  );

  const setProviders = useCallback(
    async (providers: string[]) => {
      if (!settings) return;
      const next = { ...settings, providers };
      await saveSettings(next);
      setSettings(next);
    },
    [settings],
  );

  const setObservability = useCallback(
    async (tools: ObservabilityConfig[]) => {
      if (!settings) return;
      const next = { ...settings, observability: tools };
      await saveSettings(next);
      setSettings(next);
    },
    [settings],
  );

  const disconnect = useCallback(async () => {
    if (!settings) return;
    // Clear the gateway connection: key from keychain, URL/workspace from store.
    await clearApiKey().catch(() => {});
    const next = { ...settings, baseUrl: "", workspaceId: "", workspaceName: "" };
    await saveSettings(next);
    setSettings(next);
    setApiKey(null);
    setConfig(null);
    setShowConfig(false); // return to the HUD (works with local data, no gateway needed)
  }, [settings]);

  if (!settings) return null; // brief boot flash avoided

  if (showConfig) {
    return (
      <ConfigScreen
        settings={settings}
        apiKey={apiKey ?? ""}
        onSave={handleSave}
        onToggleDemo={toggleDemo}
        onSetPlan={setPlan}
        onSetBudget={setBudget}
        onSetObservability={setObservability}
        onSetProviders={setProviders}
        onDisconnect={disconnect}
        onCancel={() => setShowConfig(false)}
      />
    );
  }

  return (
    <Hud
      poll={poll}
      local={local}
      observability={connectedObs.length > 0 ? obs : []}
      providerSpend={demo ? MOCK_PROVIDER_SPEND : spend}
      range={range}
      onRange={setRange}
      planMode={settings.planMode}
      clickThrough={settings.clickThrough}
      demo={demo}
      gatewayUrl={config?.baseUrl ?? ""}
      dailyBudget={settings.dailyBudget}
      onOpenConfig={() => setShowConfig(true)}
      onHide={() => getCurrentWindow().hide()}
    />
  );
}
