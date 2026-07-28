import { useState, useEffect, useCallback } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { analyzeTrace, pickTraceFile, type TraceAnalysis } from "../trace";
import alphaLogo from "../assets/alpha-logo.png";

interface TraceScreenProps {
  analysis: TraceAnalysis | null;
  onAnalyzed: (a: TraceAnalysis | null) => void;
  onClose: () => void;
}

const money = (v: number) =>
  v >= 100 ? `$${Math.round(v).toLocaleString()}` : v > 0 && v < 0.01 ? "<$0.01" : `$${v.toFixed(2)}`;

const num = (v: number) => v.toLocaleString();

export function TraceScreen({ analysis, onAnalyzed, onClose }: TraceScreenProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);

  const run = useCallback(
    async (path: string) => {
      setBusy(true);
      setError("");
      try {
        onAnalyzed(await analyzeTrace(path));
      } catch (e) {
        setError(typeof e === "string" ? e : e instanceof Error ? e.message : "could not read that file");
      } finally {
        setBusy(false);
      }
    },
    [onAnalyzed],
  );

  // Drop a trace straight onto the HUD.
  useEffect(() => {
    const un = getCurrentWebview().onDragDropEvent((e) => {
      if (e.payload.type === "over") setDragging(true);
      else if (e.payload.type === "leave") setDragging(false);
      else if (e.payload.type === "drop") {
        setDragging(false);
        const path = e.payload.paths[0];
        if (path) run(path);
      }
    });
    return () => {
      un.then((f) => f()).catch(() => {});
    };
  }, [run]);

  const choose = async () => {
    const path = await pickTraceFile().catch(() => null);
    if (path) run(path);
  };

  return (
    <div className="config">
      <div
        className="config-bar"
        onMouseDown={(e) => e.button === 0 && getCurrentWindow().startDragging()}
      >
        <span className="hud-title">
          <img className="hud-logo" src={alphaLogo} alt="Alpha" draggable={false} />
          Cost per task · trace
        </span>
        {/* The bar starts a window drag on mousedown. Without stopping
            propagation here, Windows enters its native modal move loop on
            mousedown and swallows the mouseup — so onClick never fires and this
            button silently does nothing. (macOS only drags once the mouse
            moves, which is why it works there and not on Windows.) */}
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
        <div
          className={`dropzone${dragging ? " on" : ""}${busy ? " busy" : ""}`}
          onClick={busy ? undefined : choose}
        >
          {busy ? (
            <span>Reading trace…</span>
          ) : (
            <>
              <b>Drop an agent trace here</b>
              <span>or click to choose · .json / .jsonl / .ndjson</span>
            </>
          )}
        </div>

        {error && <span className="hint err">{error}</span>}

        {analysis && (
          <>
            <div className="trace-file">
              <b>{analysis.file}</b>
              <span>
                {analysis.shape} · {num(analysis.records)} records · {num(analysis.steps)} priced
                steps · costs {analysis.cost_source}
              </span>
            </div>

            <div className="proj">
              <div className="wide">
                <b className="pair">
                  {money(analysis.cost_per_task)}
                  {Math.abs(analysis.cost_per_task - analysis.cost_per_outcome) >= 0.005 && (
                    <>
                      <span>/</span>
                      {money(analysis.cost_per_outcome)}
                    </>
                  )}
                </b>
                <small>per task / outcome</small>
              </div>
              <div>
                <b>{num(analysis.retries)}</b>
                <small>retries</small>
              </div>
              <div>
                <b>{Math.round(analysis.retry_share * 100)}%</b>
                <small>retry cost</small>
              </div>
            </div>

            <div className="trace-facts">
              <span>
                <b>{num(analysis.task_count)}</b> tasks · <b>{num(analysis.completed)}</b> completed
              </span>
              <span>
                Retries hit <b>{num(analysis.retried_tasks)}</b> of them and cost{" "}
                <b>{money(analysis.retry_cost)}</b>
              </span>
              <span>
                <b>{money(analysis.total_cost)}</b> total · {num(analysis.total_tokens)} tokens
              </span>
            </div>

            {analysis.tasks.length > 0 && (
              <>
                <div className="imp-head">
                  Most expensive tasks <span className="imp-sub">retries ×</span>
                </div>
                {analysis.tasks.slice(0, 6).map((t) => (
                  <div className="imp-row" key={t.id}>
                    <span
                      className="imp-dot"
                      style={{ background: t.completed ? "var(--green)" : "var(--red)" }}
                    />
                    <span className="imp-txt">{t.name === t.id ? t.id : `${t.name} · ${t.id}`}</span>
                    {t.retries > 0 && <span className="imp-n">{t.retries}×</span>}
                    <span className="imp-cost">{money(t.cost)}</span>
                  </div>
                ))}
              </>
            )}

            {analysis.by_model.length > 0 && (
              <>
                <div className="imp-head" style={{ marginTop: 10 }}>
                  By model <span className="imp-sub">calls</span>
                </div>
                {analysis.by_model.slice(0, 5).map((m) => (
                  <div className="imp-row" key={m.model}>
                    <span className="imp-dot" style={{ background: "var(--gold)" }} />
                    <span className="imp-txt">{m.model}</span>
                    <span className="imp-n">{num(m.calls)}</span>
                    <span className="imp-cost">{money(m.cost)}</span>
                  </div>
                ))}
              </>
            )}

            {analysis.warnings.map((w) => (
              <p className="providers-note" key={w}>
                {w}
              </p>
            ))}

            <button
              className="btn ghost disconnect"
              onClick={() => {
                onAnalyzed(null);
                setError("");
              }}
            >
              Clear analysis
            </button>
          </>
        )}

        {!analysis && !error && (
          <p className="providers-note">
            Any trace with per-call <b>token counts</b> (or a cost field) works — OpenAI /
            Anthropic request logs, OpenTelemetry GenAI spans, LangSmith or LangGraph exports,
            or your own JSONL. Tasks are grouped by whatever id the trace carries
            (<b>trace_id</b>, <b>session_id</b>, <b>run_id</b>…). A <b>retry</b> is an explicit
            attempt/retry field, or a failed step followed by the same step repeating.
          </p>
        )}
        <p className="providers-note">
          The file is read on this machine and never uploaded. Only the numbers above are saved.
        </p>
      </div>
    </div>
  );
}
