import type { PollState } from "../usePolling";
import type { ProviderResult } from "../providers/types";
import type { LocalAgents, PlanMode, TimeRange } from "../localAgents";
import type { TraceAnalysis } from "../trace";
import type { KeyUsage } from "../providers/types";
import { Carousel } from "./Carousel";

interface HudProps {
  poll: PollState;
  providers: ProviderResult[];
  local: LocalAgents | null;
  trace: TraceAnalysis | null;
  selectedKey: KeyUsage | null;
  range: TimeRange;
  onRange: (r: TimeRange) => void;
  planMode: PlanMode;
  clickThrough: boolean;
  demo: boolean;
  gatewayUrl: string;
  dailyBudget: number;
  onOpenConfig: () => void;
  onOpenProviders: () => void;
  onOpenTrace: () => void;
  onHide: () => void;
}

export function Hud(p: HudProps) {
  return (
    <Carousel
      poll={p.poll}
      providers={p.providers}
      local={p.local}
      trace={p.trace}
      selectedKey={p.selectedKey}
      range={p.range}
      onRange={p.onRange}
      planMode={p.planMode}
      demo={p.demo}
      gatewayUrl={p.gatewayUrl}
      dailyBudget={p.dailyBudget}
      onOpenConfig={p.onOpenConfig}
      onOpenProviders={p.onOpenProviders}
      onOpenTrace={p.onOpenTrace}
      onHide={p.onHide}
    />
  );
}
