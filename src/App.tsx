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
  type Settings,
} from "./config";
import type { GatewayConfig } from "./gateway";
import { usePolling } from "./usePolling";
import { useProviders } from "./useProviders";
import { useLocalAgents } from "./useLocalAgents";
import { useKeyUsage, aggregateKeys } from "./useKeyUsage";
import { RANGE_LABEL, type TimeRange } from "./localAgents";
import { Hud } from "./components/Hud";
import { ConfigScreen } from "./components/ConfigScreen";
import { ProvidersScreen } from "./components/ProvidersScreen";
import { TraceScreen } from "./components/TraceScreen";
import { loadTraceAnalysis, saveTraceAnalysis, type TraceAnalysis } from "./trace";
import { MOCK_POLL, MOCK_PROVIDERS, MOCK_LOCAL, MOCK_TRACE } from "./mockData";

export function App() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [apiKey, setApiKey] = useState<string | null>(null);
  const [config, setConfig] = useState<GatewayConfig | null>(null);
  const [showConfig, setShowConfig] = useState(false);
  const [showProviders, setShowProviders] = useState(false);
  const [showTrace, setShowTrace] = useState(false);
  // Lifted out of the carousel: the providers screen scopes its per-key list by
  // the same Today/Week/Month range.
  const [range, setRange] = useState<TimeRange>("today");
  const [trace, setTrace] = useState<TraceAnalysis | null>(null);

  // Load persisted settings + keychain key on boot.
  useEffect(() => {
    (async () => {
      const s = await loadSettings();
      const k = await getApiKey();
      setSettings(s);
      setApiKey(k);
      // Restore the last trace analysis so its slide survives a restart.
      setTrace(await loadTraceAnalysis().catch(() => null));
      const cfg = toGatewayConfig(s, k);
      setConfig(cfg);
      // Always land on the HUD. It works with zero setup (reads local Claude
      // Code / Codex usage from disk), so a new user sees their real data
      // immediately. Connecting Alpha / providers is opt-in via the ⚙ gear.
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
  const realProviders = useProviders();
  const realLocal = useLocalAgents();
  // Per-API-key rows are fetched once at day grain (widest window) and windowed
  // client-side, so the range toggle costs no network round trip.
  const keyUsage = useKeyUsage();
  // Two aggregations, deliberately: `keys` is range-scoped for the HUD, while
  // the PICKER lists every key seen in the fetched window. Scoping the picker to
  // the range made it unusable — on "Today" a key with no usage yet simply had
  // no row, so there was nothing to select.
  const keys = aggregateKeys(keyUsage.rows, range);
  const allKeys = aggregateKeys(keyUsage.rows, "month");

  // In demo mode, feed the UI mock data. Otherwise show REAL data, falling back
  // to sample ONLY for the visual slides that would otherwise look empty
  // (providers, model breakdown) — but NEVER fake the fleet/savings, since those
  // gate the "Alpha connected" experience (real fleet slide + realized savings).
  // Demo mode → all mock data. Otherwise → REAL data only, with honest empty
  // states (no fake sample data leaking into a real session).
  const demo = settings?.demoMode ?? false;
  const poll = demo ? { ...MOCK_POLL, lastUpdated: Date.now() } : realPoll;
  const providers = demo ? MOCK_PROVIDERS : realProviders.results;
  const local = demo ? MOCK_LOCAL : realLocal.data;
  // Demo shows a sample trace only when the user hasn't analyzed a real one.
  const shownTrace = demo ? trace ?? MOCK_TRACE : trace;

  // The key the HUD reports on. A stale id (key deleted, or no usage in the
  // window) falls back to "all keys" rather than showing an empty HUD.
  const selectedKey = keys.find((k) => k.keyId === settings?.selectedKeyId) ?? null;

  const setSelectedKey = useCallback(
    async (keyId: string | null) => {
      if (!settings) return;
      const next = { ...settings, selectedKeyId: keyId };
      await saveSettings(next);
      setSettings(next);
    },
    [settings],
  );

  const handleTrace = useCallback(async (a: TraceAnalysis | null) => {
    setTrace(a);
    await saveTraceAnalysis(a).catch(() => {});
  }, []);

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
        onOpenTrace={() => {
          setShowConfig(false);
          setShowTrace(true);
        }}
        onDisconnect={disconnect}
        onCancel={() => setShowConfig(false)}
      />
    );
  }

  if (showProviders) {
    return (
      <ProvidersScreen
        keys={keys}
        allKeys={allKeys}
        keyErrors={keyUsage.errors}
        rangeLabel={RANGE_LABEL[range]}
        keysLoading={keyUsage.loading}
        selectedKeyId={settings.selectedKeyId}
        onSelectKey={setSelectedKey}
        onClose={() => {
          setShowProviders(false);
          realProviders.refresh(); // re-poll after key changes
          keyUsage.refresh();
        }}
      />
    );
  }

  if (showTrace) {
    return (
      <TraceScreen
        analysis={trace}
        onAnalyzed={handleTrace}
        onClose={() => setShowTrace(false)}
      />
    );
  }

  return (
    <Hud
      poll={poll}
      providers={providers}
      local={local}
      trace={shownTrace}
      selectedKey={selectedKey}
      range={range}
      onRange={setRange}
      planMode={settings.planMode}
      clickThrough={settings.clickThrough}
      demo={demo}
      gatewayUrl={config?.baseUrl ?? ""}
      dailyBudget={settings.dailyBudget}
      onOpenConfig={() => setShowConfig(true)}
      onOpenProviders={() => setShowProviders(true)}
      onOpenTrace={() => setShowTrace(true)}
      onHide={() => getCurrentWindow().hide()}
    />
  );
}
