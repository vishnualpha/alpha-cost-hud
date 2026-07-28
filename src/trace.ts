// Cost analysis for an uploaded agent / workflow trace.
//
// Coding IDEs hand us a session per task for free. Everything else — a
// LangGraph workflow, a CrewAI run, an OTel-instrumented service, a homegrown
// JSONL log — has to hand us its trace, and this is that path. The parsing all
// happens in Rust (see src-tauri/src/trace.rs); the file is read from disk
// in-process and NOTHING is uploaded anywhere.

import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { appStore } from "./config";
import type { ModelUsage } from "./localAgents";

export interface TraceTask {
  id: string;
  name: string;
  steps: number;
  tokens: number;
  cost: number;
  retries: number;
  retry_cost: number;
  errors: number;
  completed: boolean;
}

export interface TraceAnalysis {
  file: string;
  shape: string; // "jsonl" | "json-array" | "json-object"
  records: number;
  steps: number;

  total_cost: number;
  total_tokens: number;

  task_count: number;
  cost_per_task: number;
  median_task_cost: number;
  completed: number;
  cost_per_outcome: number;

  retries: number;
  retried_tasks: number;
  retry_cost: number;
  retry_share: number; // 0..1

  by_model: ModelUsage[];
  tasks: TraceTask[];

  cost_source: "computed" | "reported" | "mixed";
  warnings: string[];
}

/** Native file picker. Returns null if the user cancelled. */
export async function pickTraceFile(): Promise<string | null> {
  const picked = await open({
    multiple: false,
    directory: false,
    title: "Choose an agent trace",
    filters: [{ name: "Trace", extensions: ["json", "jsonl", "ndjson", "log", "txt"] }],
  });
  return typeof picked === "string" ? picked : null;
}

export async function analyzeTrace(path: string): Promise<TraceAnalysis> {
  return invoke<TraceAnalysis>("analyze_trace", { path });
}

// ---- Persistence ----
// The last analysis is kept so its carousel slide survives a restart. Only the
// derived numbers are stored — never the trace file itself.

const KEY = "lastTrace";

export async function loadTraceAnalysis(): Promise<TraceAnalysis | null> {
  const s = await appStore();
  return (await s.get<TraceAnalysis>(KEY)) ?? null;
}

export async function saveTraceAnalysis(a: TraceAnalysis | null): Promise<void> {
  const s = await appStore();
  if (a) await s.set(KEY, a);
  else await s.delete(KEY);
}
