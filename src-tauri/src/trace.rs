//! Cost analysis for an uploaded agent / workflow trace.
//!
//! Coding IDEs give us a session per task for free (see `local_agents`). Every
//! other agent — a LangGraph workflow, a CrewAI run, an OTel-instrumented
//! service, a homegrown JSONL log — has to hand us its trace. This module takes
//! that file and answers the same three questions:
//!
//!   1. What did one **task** cost?
//!   2. How many **retries** did it take?
//!   3. What did those retries **cost**?
//!
//! There is no single trace standard, so the parser is shape-agnostic rather
//! than format-specific: it walks the JSON, normalizes key names (dropping
//! namespaces and case/underscore differences), and pulls token counts, model,
//! task id, step name, retry markers and error status from whatever shape it
//! finds. That covers OpenAI/Anthropic request logs, OpenTelemetry GenAI spans,
//! LangSmith/LangGraph exports and ad-hoc JSONL without a per-vendor adapter.
//!
//! Nothing is uploaded anywhere: the file is read from disk, in-process.

use crate::local_agents::{is_priced, pricing, ModelUsage};
use serde::Serialize;
use std::collections::HashMap;
use std::fs;

// Guards. A trace is a log file — it can be huge, and we run in a HUD.
const MAX_BYTES: u64 = 128 * 1024 * 1024;
const MAX_RECORDS: usize = 200_000;
const MAX_DEPTH: usize = 8;
const MAX_TASKS_OUT: usize = 50;

/// One task (a trace / run / conversation) inside the uploaded file.
#[derive(Serialize, Default, Clone, Debug)]
pub struct TraceTask {
    pub id: String,
    pub name: String,
    pub steps: u64,
    pub tokens: u64,
    pub cost: f64,
    pub retries: u64,
    pub retry_cost: f64,
    pub errors: u64,
    /// Ended without an error on its final step.
    pub completed: bool,
}

#[derive(Serialize, Default, Debug)]
pub struct TraceAnalysis {
    pub file: String,
    /// "jsonl" | "json-array" | "json-object"
    pub shape: String,
    /// Objects inspected vs. objects that carried usable usage/cost.
    pub records: u64,
    pub steps: u64,

    pub total_cost: f64,
    pub total_tokens: u64,

    pub task_count: u64,
    pub cost_per_task: f64,
    pub median_task_cost: f64,
    /// Tasks whose final step did not error.
    pub completed: u64,
    /// Total spend / completed tasks — what a task that actually LANDED costs,
    /// with the failed attempts you also paid for included.
    pub cost_per_outcome: f64,

    pub retries: u64,
    pub retried_tasks: u64,
    pub retry_cost: f64,
    /// retry_cost / total_cost, 0..1
    pub retry_share: f64,

    pub by_model: Vec<ModelUsage>,
    /// Most expensive tasks, capped.
    pub tasks: Vec<TraceTask>,

    /// "computed" (priced from tokens), "reported" (the trace carried costs),
    /// or "mixed".
    pub cost_source: String,
    pub warnings: Vec<String>,
}

// ---------------------------------------------------------------------------
// Key normalization: `gen_ai.usage.input_tokens`, `promptTokens` and
// `prompt_tokens` all have to resolve to the same thing.
// ---------------------------------------------------------------------------

fn norm(key: &str) -> String {
    key.rsplit('.')
        .next()
        .unwrap_or(key)
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

const K_INPUT: &[&str] = &[
    "inputtokens", "prompttokens", "tokensin", "inputtokencount",
    "prompttokencount", "ninput", "inputtokenscount",
];
const K_OUTPUT: &[&str] = &[
    "outputtokens", "completiontokens", "tokensout", "outputtokencount",
    "candidatestokencount", "noutput", "outputtokenscount",
];
const K_CACHE_READ: &[&str] = &[
    "cachereadinputtokens", "cachedinputtokens", "cachereadtokens", "cachedtokens",
    "cachedcontenttokencount", "cachereadtokenscount",
];
const K_CACHE_WRITE: &[&str] = &[
    "cachecreationinputtokens", "cachewriteinputtokens", "cachecreationtokens",
    "cachewritetokens",
];
const K_TOTAL: &[&str] = &["totaltokens", "totaltokencount", "tokens", "tokencount"];
const K_COST: &[&str] = &["cost", "totalcost", "costusd", "totalcostusd", "usd", "spend"];
const K_MODEL: &[&str] = &[
    "model", "modelname", "modelid", "requestmodel", "responsemodel",
    "llmmodelname", "deployment", "engine",
];
// Ordered: the widest grouping that identifies "one task" wins.
const K_TASK: &[&str] = &[
    "traceid", "workflowid", "sessionid", "conversationid", "threadid", "taskid",
    "jobid", "groupid", "parentrunid", "rootrunid", "runid", "requestid",
];
const K_NAME: &[&str] = &[
    "name", "spanname", "operationname", "operation", "toolname", "tool",
    "functionname", "function", "stepname", "step", "node", "event", "agent",
];
const K_RETRY_1BASED: &[&str] = &["attempt", "attemptnumber", "try", "trynumber"];
const K_RETRY_0BASED: &[&str] = &["retry", "isretry", "retrycount", "retries", "attempts", "numretries"];

// Arrays under these keys hold nested records, not scalar payload.
const K_CHILDREN: &[&str] = &[
    "spans", "steps", "events", "runs", "childruns", "children", "generations",
    "calls", "llmcalls", "observations", "records", "traces", "completions",
    "requests", "invocations", "subtasks", "actions", "turns",
    // OTel nests spans two levels deep under the resource/scope envelopes.
    "resourcespans", "scopespans",
];
// Top-level wrappers around the record list in a JSON object file.
const K_ROOT_LIST: &[&str] = &[
    "data", "items", "records", "spans", "traces", "events", "runs", "results",
    "logs", "resourcespans", "scopespans", "generations", "observations", "steps",
];

fn hit(key: &str, set: &[&str]) -> bool {
    let n = norm(key);
    set.contains(&n.as_str())
}

/// Depth-limited search for a numeric field, skipping nested record arrays.
fn find_num(v: &serde_json::Value, set: &[&str], depth: usize) -> Option<f64> {
    let obj = v.as_object()?;
    for (k, val) in obj {
        if hit(k, set) {
            if let Some(n) = as_f64(val) {
                return Some(n);
            }
        }
    }
    if depth == 0 {
        return None;
    }
    for (k, val) in obj {
        if hit(k, K_CHILDREN) || !val.is_object() {
            continue;
        }
        if let Some(n) = find_num(val, set, depth - 1) {
            return Some(n);
        }
    }
    None
}

fn find_str(v: &serde_json::Value, set: &[&str], depth: usize) -> Option<String> {
    let obj = v.as_object()?;
    for (k, val) in obj {
        if hit(k, set) {
            if let Some(s) = val.as_str() {
                let t = s.trim();
                if !t.is_empty() {
                    return Some(t.to_string());
                }
            }
        }
    }
    if depth == 0 {
        return None;
    }
    for (k, val) in obj {
        if hit(k, K_CHILDREN) || !val.is_object() {
            continue;
        }
        if let Some(s) = find_str(val, set, depth - 1) {
            return Some(s);
        }
    }
    None
}

/// Task id, preferring the widest grouping key present (K_TASK is ordered).
fn find_task_id(v: &serde_json::Value, depth: usize) -> Option<String> {
    for key in K_TASK {
        if let Some(s) = find_str(v, &[key], depth) {
            return Some(s);
        }
    }
    None
}

fn as_f64(v: &serde_json::Value) -> Option<f64> {
    match v {
        serde_json::Value::Number(n) => n.as_f64(),
        serde_json::Value::String(s) => s.trim().parse::<f64>().ok(),
        serde_json::Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        _ => None,
    }
}

const ERROR_WORDS: &[&str] = &[
    "error", "failed", "failure", "exception", "timeout", "timedout", "aborted",
    "cancelled", "canceled", "crash", "rejected", "fatal", "critical",
];

/// Did this step fail? Covers `error`, `is_error`, `status`/`status.code`,
/// HTTP-ish codes, `success`/`ok` false, and log levels.
fn step_errored(v: &serde_json::Value, depth: usize) -> bool {
    let Some(obj) = v.as_object() else { return false };
    for (k, val) in obj {
        let n = norm(k);
        match n.as_str() {
            "error" | "err" | "exception" | "errormessage" | "errortype" => {
                let empty = val.is_null()
                    || val == &serde_json::Value::Bool(false)
                    || val.as_str().map(|s| s.trim().is_empty()).unwrap_or(false)
                    || val.as_object().map(|o| o.is_empty()).unwrap_or(false);
                if !empty {
                    return true;
                }
            }
            "iserror" | "haserror" | "failed" => {
                if val.as_bool() == Some(true) {
                    return true;
                }
            }
            "success" | "ok" => {
                if val.as_bool() == Some(false) {
                    return true;
                }
            }
            "status" | "state" | "outcome" | "result" | "level" | "severity"
            | "statuscode" | "code" | "severitytext" => {
                if let Some(s) = val.as_str() {
                    let s = s.to_ascii_lowercase();
                    if ERROR_WORDS.iter().any(|w| s == *w) {
                        return true;
                    }
                } else if let Some(c) = val.as_i64() {
                    // HTTP-style codes only; OTel status code 2 == ERROR.
                    if (n == "statuscode" && (c >= 400 || c == 2)) || (n == "code" && c == 2) {
                        return true;
                    }
                }
            }
            _ => {}
        }
    }
    if depth == 0 {
        return false;
    }
    for (k, val) in obj {
        if hit(k, K_CHILDREN) || !val.is_object() {
            continue;
        }
        if step_errored(val, depth - 1) {
            return true;
        }
    }
    false
}

/// Explicit retry marker on the record itself (as opposed to retries we infer
/// from an error followed by the same step repeating).
fn explicit_retry(v: &serde_json::Value) -> bool {
    if let Some(n) = find_num(v, K_RETRY_1BASED, 2) {
        if n >= 2.0 {
            return true;
        }
    }
    if let Some(n) = find_num(v, K_RETRY_0BASED, 2) {
        if n >= 1.0 {
            return true;
        }
    }
    false
}

// ---------------------------------------------------------------------------
// Walk
// ---------------------------------------------------------------------------

struct Step {
    task: String,
    name: String,
    model: String,
    tokens: u64,
    cost: f64,
    reported_cost: bool,
    errored: bool,
    retry: bool,
}

#[derive(Default)]
struct Walker {
    steps: Vec<Step>,
    records: u64,
    unpriced: std::collections::BTreeSet<String>,
    truncated: bool,
}

impl Walker {
    /// Returns how many priced steps this subtree emitted, so a parent that
    /// merely aggregates its children isn't counted a second time.
    fn walk(
        &mut self,
        v: &serde_json::Value,
        task: Option<String>,
        depth: usize,
    ) -> usize {
        if self.records as usize >= MAX_RECORDS {
            self.truncated = true;
            return 0;
        }
        let Some(obj) = v.as_object() else { return 0 };
        self.records += 1;

        let task = find_task_id(v, 2).or(task);

        // Children first: leaf spans hold the real usage; parents usually roll
        // it up, and counting both would double the bill.
        let mut from_children = 0usize;
        if depth < MAX_DEPTH {
            for (k, val) in obj {
                if !hit(k, K_CHILDREN) {
                    continue;
                }
                match val {
                    serde_json::Value::Array(arr) => {
                        for item in arr {
                            if item.is_object() {
                                from_children += self.walk(item, task.clone(), depth + 1);
                            }
                        }
                    }
                    serde_json::Value::Object(_) => {
                        from_children += self.walk(val, task.clone(), depth + 1);
                    }
                    _ => {}
                }
            }
        }
        if from_children > 0 {
            return from_children;
        }

        // Leaf: price it if it carries usage or a reported cost.
        let num = |set: &[&str]| find_num(v, set, 3).unwrap_or(0.0).max(0.0) as u64;
        let inp = num(K_INPUT);
        let out = num(K_OUTPUT);
        let cr = num(K_CACHE_READ);
        let cw = num(K_CACHE_WRITE);
        let total = num(K_TOTAL);
        let reported = find_num(v, K_COST, 3).filter(|c| *c > 0.0);

        if inp == 0 && out == 0 && cr == 0 && cw == 0 && total == 0 && reported.is_none() {
            return 0;
        }

        let model = find_str(v, K_MODEL, 3).unwrap_or_else(|| "unknown".into());
        if !is_priced(&model) && reported.is_none() {
            self.unpriced.insert(model.clone());
        }

        // Some traces report input/output; some only a total. With only a total
        // we can't split the rate, so price it as input (the conservative read —
        // output costs more, so this never inflates the bill).
        let (inp, tokens) = if inp == 0 && out == 0 && cr == 0 && cw == 0 {
            (total, total)
        } else {
            (inp, inp + out + cr + cw)
        };

        let cost = match reported {
            Some(c) => c,
            None => {
                let (pin, pout, pcw, pcr) = pricing(&model);
                inp as f64 / 1e6 * pin
                    + out as f64 / 1e6 * pout
                    + cw as f64 / 1e6 * pcw
                    + cr as f64 / 1e6 * pcr
            }
        };

        self.steps.push(Step {
            task: task.unwrap_or_else(|| "(whole file)".into()),
            name: find_str(v, K_NAME, 2).unwrap_or_else(|| "step".into()),
            model,
            tokens,
            cost,
            reported_cost: reported.is_some(),
            errored: step_errored(v, 2),
            retry: explicit_retry(v),
        });
        1
    }
}

// ---------------------------------------------------------------------------
// File → records
// ---------------------------------------------------------------------------

/// Find the record list in a JSON object: a known wrapper key, else the largest
/// array of objects anywhere shallow in the document.
fn records_from_object(v: &serde_json::Value, depth: usize) -> Option<Vec<serde_json::Value>> {
    let obj = v.as_object()?;
    for (k, val) in obj {
        if hit(k, K_ROOT_LIST) {
            if let Some(arr) = val.as_array() {
                if arr.iter().any(|x| x.is_object()) {
                    return Some(arr.clone());
                }
            }
        }
    }
    let mut best: Option<Vec<serde_json::Value>> = None;
    for (_, val) in obj {
        if let Some(arr) = val.as_array() {
            if arr.iter().any(|x| x.is_object())
                && best.as_ref().map(|b| arr.len() > b.len()).unwrap_or(true)
            {
                best = Some(arr.clone());
            }
        }
    }
    if best.is_some() || depth == 0 {
        return best;
    }
    for (_, val) in obj {
        if val.is_object() {
            if let Some(r) = records_from_object(val, depth - 1) {
                return Some(r);
            }
        }
    }
    None
}

fn parse_file(text: &str) -> Result<(Vec<serde_json::Value>, String), String> {
    // JSONL first: the most common agent-log shape, and cheap to detect.
    let mut rows = Vec::new();
    let mut lines = 0usize;
    let mut bad = 0usize;
    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        lines += 1;
        match serde_json::from_str::<serde_json::Value>(t) {
            Ok(v) => rows.push(v),
            Err(_) => bad += 1,
        }
    }
    // Treat as JSONL only when it really is line-delimited: >1 record and
    // almost every line parsed on its own.
    if lines > 1 && rows.len() > 1 && bad * 4 < lines {
        return Ok((rows, "jsonl".into()));
    }

    let v: serde_json::Value = serde_json::from_str(text.trim())
        .map_err(|e| format!("not valid JSON or JSONL: {e}"))?;
    match v {
        serde_json::Value::Array(arr) => Ok((arr, "json-array".into())),
        serde_json::Value::Object(_) => match records_from_object(&v, 3) {
            Some(r) => Ok((r, "json-object".into())),
            // A single object with no record list is still one record.
            None => Ok((vec![v], "json-object".into())),
        },
        _ => Err("JSON root must be an object or array".into()),
    }
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn analyze_trace(path: String) -> Result<TraceAnalysis, String> {
    let meta = fs::metadata(&path).map_err(|e| format!("cannot read {path}: {e}"))?;
    if meta.len() > MAX_BYTES {
        return Err(format!(
            "file is {} MB — the limit is {} MB",
            meta.len() / 1_048_576,
            MAX_BYTES / 1_048_576
        ));
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("cannot read {path}: {e}"))?;
    let file = std::path::Path::new(&path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(&path)
        .to_string();
    analyze_text(&text, &file)
}

fn analyze_text(text: &str, file: &str) -> Result<TraceAnalysis, String> {
    let (records, shape) = parse_file(text)?;

    let mut w = Walker::default();
    for r in &records {
        if r.is_object() {
            w.walk(r, None, 0);
        }
    }

    let file = file.to_string();

    if w.steps.is_empty() {
        return Err(format!(
            "no token usage or cost found in {file} — checked {} records. \
             Traces need per-call token counts (input/output tokens) or a cost field.",
            w.records
        ));
    }

    // ---- retries ----
    // Explicit markers win. Otherwise: once a step in a task errors, the next
    // step in that task repeating the same name+model is the retry.
    let mut armed: HashMap<String, (String, String)> = HashMap::new();
    let mut steps = w.steps;
    for s in steps.iter_mut() {
        if !s.retry {
            if let Some((n, m)) = armed.get(&s.task) {
                if *n == s.name && *m == s.model {
                    s.retry = true;
                    armed.remove(&s.task);
                }
            }
        }
        if s.errored {
            armed.insert(s.task.clone(), (s.name.clone(), s.model.clone()));
        }
    }

    // ---- aggregate ----
    let mut tasks: Vec<TraceTask> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    let mut models: HashMap<String, ModelUsage> = HashMap::new();
    let mut reported = 0u64;
    let mut computed = 0u64;

    for s in &steps {
        let i = *index.entry(s.task.clone()).or_insert_with(|| {
            tasks.push(TraceTask {
                id: s.task.clone(),
                name: s.name.clone(),
                completed: true,
                ..Default::default()
            });
            tasks.len() - 1
        });
        let t = &mut tasks[i];
        t.steps += 1;
        t.tokens += s.tokens;
        t.cost += s.cost;
        if s.retry {
            t.retries += 1;
            t.retry_cost += s.cost;
        }
        if s.errored {
            t.errors += 1;
        }
        // A task is complete if its LAST step didn't error.
        t.completed = !s.errored;

        let m = models.entry(s.model.clone()).or_insert_with(|| ModelUsage {
            model: s.model.clone(),
            ..Default::default()
        });
        m.tokens += s.tokens;
        m.cost += s.cost;
        m.calls += 1;

        if s.reported_cost {
            reported += 1;
        } else {
            computed += 1;
        }
    }

    let total_cost: f64 = tasks.iter().map(|t| t.cost).sum();
    let total_tokens: u64 = tasks.iter().map(|t| t.tokens).sum();
    let retry_cost: f64 = tasks.iter().map(|t| t.retry_cost).sum();
    let retries: u64 = tasks.iter().map(|t| t.retries).sum();
    let retried_tasks = tasks.iter().filter(|t| t.retries > 0).count() as u64;
    let completed = tasks.iter().filter(|t| t.completed).count() as u64;
    let n = tasks.len() as u64;

    let mut costs: Vec<f64> = tasks.iter().map(|t| t.cost).collect();
    costs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let median = if costs.is_empty() {
        0.0
    } else if costs.len() % 2 == 1 {
        costs[costs.len() / 2]
    } else {
        (costs[costs.len() / 2 - 1] + costs[costs.len() / 2]) / 2.0
    };

    let mut warnings = Vec::new();
    if n == 1 && tasks[0].id == "(whole file)" {
        warnings.push(
            "No trace/session id found — the whole file was treated as one task.".into(),
        );
    }
    if !w.unpriced.is_empty() {
        let list: Vec<&str> = w.unpriced.iter().take(3).map(|s| s.as_str()).collect();
        warnings.push(format!(
            "No pricing rule for {} — charged at the default rate. Add it to pricing.json.",
            list.join(", ")
        ));
    }
    if w.truncated {
        warnings.push(format!("Stopped after {MAX_RECORDS} records — totals are partial."));
    }
    if retries == 0 {
        warnings.push(
            "No retries detected. Retries come from an explicit attempt/retry field, or a \
             failed step followed by the same step repeating."
                .into(),
        );
    }

    let mut by_model: Vec<ModelUsage> = models.into_values().collect();
    by_model.sort_by(|a, b| b.cost.partial_cmp(&a.cost).unwrap_or(std::cmp::Ordering::Equal));
    by_model.truncate(8);

    tasks.sort_by(|a, b| b.cost.partial_cmp(&a.cost).unwrap_or(std::cmp::Ordering::Equal));
    let steps_total = steps.len() as u64;
    tasks.truncate(MAX_TASKS_OUT);

    Ok(TraceAnalysis {
        file,
        shape,
        records: w.records,
        steps: steps_total,
        total_cost,
        total_tokens,
        task_count: n,
        cost_per_task: if n > 0 { total_cost / n as f64 } else { 0.0 },
        median_task_cost: median,
        completed,
        cost_per_outcome: if completed > 0 {
            total_cost / completed as f64
        } else {
            0.0
        },
        retries,
        retried_tasks,
        retry_cost,
        retry_share: if total_cost > 0.0 {
            retry_cost / total_cost
        } else {
            0.0
        },
        by_model,
        tasks,
        cost_source: if reported > 0 && computed > 0 {
            "mixed".into()
        } else if reported > 0 {
            "reported".into()
        } else {
            "computed".into()
        },
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // A homegrown JSONL agent log: OpenAI-style usage, explicit attempt field,
    // two tasks, one of which fails then succeeds on the retry.
    const JSONL: &str = r#"
{"trace_id":"t1","name":"plan","model":"gpt-4o","usage":{"prompt_tokens":1000,"completion_tokens":500},"status":"ok"}
{"trace_id":"t1","name":"search","model":"gpt-4o","usage":{"prompt_tokens":2000,"completion_tokens":100},"status":"error"}
{"trace_id":"t1","name":"search","model":"gpt-4o","usage":{"prompt_tokens":2000,"completion_tokens":100},"status":"ok"}
{"trace_id":"t2","name":"plan","model":"gpt-4o","usage":{"prompt_tokens":1000,"completion_tokens":500},"attempt":1}
{"trace_id":"t2","name":"write","model":"gpt-4o","usage":{"prompt_tokens":800,"completion_tokens":900},"attempt":2}
{"trace_id":"t2","name":"write","model":"gpt-4o","usage":{"prompt_tokens":800,"completion_tokens":900},"status":"failed"}
"#;

    #[test]
    fn jsonl_tasks_retries_and_outcomes() {
        let a = analyze_text(JSONL, "agent.jsonl").unwrap();
        assert_eq!(a.shape, "jsonl");
        assert_eq!(a.task_count, 2);
        assert_eq!(a.steps, 6);
        // t1: the repeated `search` after the error. t2: `attempt:2`.
        assert_eq!(a.retries, 2);
        assert_eq!(a.retried_tasks, 2);
        // t1 ends ok, t2 ends failed.
        assert_eq!(a.completed, 1);
        assert!(a.cost_per_outcome > a.cost_per_task);
        assert!(a.retry_cost > 0.0 && a.retry_cost < a.total_cost);
        assert_eq!(a.cost_source, "computed");
    }

    #[test]
    fn otel_gen_ai_spans_are_priced() {
        let otel = r#"{"resourceSpans":[{"scopeSpans":[{"spans":[
          {"name":"chat","traceId":"abc","attributes":{"gen_ai.request.model":"claude-sonnet-4-5",
            "gen_ai.usage.input_tokens":10000,"gen_ai.usage.output_tokens":2000},"status":{"code":1}},
          {"name":"chat","traceId":"abc","attributes":{"gen_ai.request.model":"claude-sonnet-4-5",
            "gen_ai.usage.input_tokens":10000,"gen_ai.usage.output_tokens":2000},"status":{"code":2}}
        ]}]}]}"#;
        let a = analyze_text(otel, "otel.json").unwrap();
        assert_eq!(a.task_count, 1);
        assert_eq!(a.steps, 2);
        assert!(a.total_cost > 0.0);
        // Last span errored, so the task did not complete.
        assert_eq!(a.completed, 0);
        assert_eq!(a.cost_per_outcome, 0.0);
    }

    #[test]
    fn nested_children_are_not_double_counted() {
        // A parent run rolls up its children's usage; only leaves must count.
        let nested = r#"{"runs":[{"run_id":"r1","name":"workflow",
          "usage":{"input_tokens":999999,"output_tokens":999999},
          "child_runs":[
            {"name":"a","model":"gpt-4o","usage":{"input_tokens":1000,"output_tokens":1000}},
            {"name":"b","model":"gpt-4o","usage":{"input_tokens":1000,"output_tokens":1000}}
          ]}]}"#;
        let a = analyze_text(nested, "runs.json").unwrap();
        assert_eq!(a.steps, 2, "parent rollup must not be counted");
        assert_eq!(a.task_count, 1);
        let (pin, pout, _, _) = pricing("gpt-4o");
        let expect = 2.0 * (1000.0 / 1e6 * pin + 1000.0 / 1e6 * pout);
        assert!((a.total_cost - expect).abs() < 1e-9, "got {}", a.total_cost);
    }

    #[test]
    fn reported_cost_wins_over_computed() {
        let j = r#"[{"session_id":"s","model":"mystery-model-9","total_tokens":100,"cost":4.25}]"#;
        let a = analyze_text(j, "x.json").unwrap();
        assert_eq!(a.cost_source, "reported");
        assert!((a.total_cost - 4.25).abs() < 1e-9);
    }

    #[test]
    fn unknown_model_warns_about_default_pricing() {
        let j = r#"[{"session_id":"s","model":"mystery-model-9","usage":{"input_tokens":100,"output_tokens":10}}]"#;
        let a = analyze_text(j, "x.json").unwrap();
        assert!(a.warnings.iter().any(|w| w.contains("mystery-model-9")), "{:?}", a.warnings);
    }

    #[test]
    fn a_trace_without_usage_is_a_clear_error() {
        let j = r#"[{"name":"hello"},{"name":"world"}]"#;
        let err = analyze_text(j, "x.json").unwrap_err();
        assert!(err.contains("no token usage or cost"), "{err}");
    }

    #[test]
    fn no_grouping_key_means_one_task() {
        let j = "{\"model\":\"gpt-4o\",\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5}}";
        let a = analyze_text(j, "x.json").unwrap();
        assert_eq!(a.task_count, 1);
        assert!(a.warnings.iter().any(|w| w.contains("one task")));
    }
}
