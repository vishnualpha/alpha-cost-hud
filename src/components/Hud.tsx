import type { PollState } from "../usePolling";
import type { LocalAgents, PlanMode, TimeRange } from "../localAgents";
import type { ObservabilityAnalysis } from "../observability";
import type { ProviderSpend } from "../providers";
import { Carousel } from "./Carousel";

interface HudProps {
  poll: PollState;
  local: LocalAgents | null;
  /** Cost-per-task-type analyses; non-empty ONLY when an observability tool is connected. */
  observability: Array<ObservabilityAnalysis | { tool: string; error: string }>;
  /** Billed spend per provider; empty unless an admin key is saved. */
  providerSpend: ProviderSpend[];
  range: TimeRange;
  onRange: (r: TimeRange) => void;
  planMode: PlanMode;
  clickThrough: boolean;
  demo: boolean;
  gatewayUrl: string;
  dailyBudget: number;
  onOpenConfig: () => void;
  onHide: () => void;
}

export function Hud(p: HudProps) {
  return (
    <Carousel
      poll={p.poll}
      local={p.local}
      observability={p.observability}
      providerSpend={p.providerSpend}
      range={p.range}
      onRange={p.onRange}
      planMode={p.planMode}
      demo={p.demo}
      gatewayUrl={p.gatewayUrl}
      onOpenConfig={p.onOpenConfig}
      onHide={p.onHide}
    />
  );
}
