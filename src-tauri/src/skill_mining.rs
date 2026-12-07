// Skill candidates: requests you keep making BY HAND across sessions.
//
// A skill is worth writing for a workflow you repeat, not for a one-off task.
// So the unit here is the user's own prompt (not the session title): every
// typed prompt is matched against a catalog of common workflows ("deploy",
// "commit & push", "run locally", ...), and short imperative prompts that
// recur verbatim-ish are picked up on top of the catalog.
//
// An ask is COVERED when a skill handled it: the prompt was a custom slash
// command, or the agent invoked the Skill tool before your next prompt. Only
// uncovered asks count. A workflow becomes a candidate when it was asked by
// hand at least twice, in at least two different sessions.

use std::collections::{HashMap, HashSet};

const MIN_ASKS: u64 = 2;
const MIN_SESSIONS: usize = 2;
// Longer prompts are specs / pasted briefs: one-off work, not a repeat ask.
const MAX_PROMPT_CHARS: usize = 600;
const MAX_SHOWN: usize = 3;

// (label, alternatives). An alternative matches when every stem in it is the
// prefix of some word in the prompt.
const WORKFLOWS: &[(&str, &[&[&str]])] = &[
    (
        "Deploy / ship to production",
        &[
            &["deploy"],
            &["publish", "app"],
            &["publish", "store"],
            &["publish", "site"],
            &["go", "live"],
            &["push", "prod"],
            &["ship", "prod"],
            &["upload", "s3"],
        ],
    ),
    (
        "Commit & push to git",
        &[
            &["push", "git"],
            &["push", "github"],
            &["push", "repo"],
            &["commit"],
            &["open", "pr"],
            &["create", "pr"],
            &["raise", "pr"],
            &["merge", "pr"],
            &["merge", "prs"],
            &["pull", "request"],
        ],
    ),
    (
        "Build & cut a release",
        &[
            &["build", "latest"],
            &["build", "version"],
            &["new", "version"],
            &["bump", "version"],
            &["cut", "release"],
            &["new", "release"],
            &["tag", "release"],
            &["release", "build"],
            &["release", "version"],
            &["run", "build"],
        ],
    ),
    (
        "Run the app locally",
        &[
            &["run", "local"],
            &["start", "local"],
            &["start", "server"],
            &["start", "everything"],
            &["start", "app"],
            &["run", "app"],
            &["dev", "server"],
            &["how", "run", "this"],
            &["check", "working", "app"],
        ],
    ),
    (
        "Test & verify the change",
        &[
            &["test", "it"],
            &["test", "local"],
            &["test", "everything"],
            &["test", "thorough"],
            &["test", "throughly"],
            &["run", "tests"],
            &["verify", "work"],
            &["end", "to", "end", "test"],
        ],
    ),
    (
        "Review code before merging",
        &[
            &["code", "review"],
            &["review", "code"],
            &["review", "pr"],
            &["review", "changes"],
            &["review", "diff"],
        ],
    ),
    (
        "Resume / catch up on a session",
        &[
            &["continue", "previous", "session"],
            &["continue", "session"],
            &["what", "status"],
            &["where", "left", "off"],
        ],
    ),
    (
        "Update docs / README",
        &[
            &["update", "readme"],
            &["update", "docs"],
            &["write", "docs"],
            &["document", "this"],
        ],
    ),
];

// Slash commands that are app controls, not skills.
const BUILTIN_COMMANDS: &[&str] = &[
    "model", "clear", "compact", "autocompact", "config", "help", "cost", "usage",
    "resume", "login", "logout", "status", "fast", "memory", "init", "exit", "quit",
    "context", "permissions", "mcp", "agents", "hooks", "doctor", "add-dir", "bug",
    "ide", "vim", "terminal-setup", "export", "rewind", "plugin", "effort", "theme",
    "tasks", "workflows", "statusline", "output-style", "privacy-settings",
    "release-notes", "upgrade", "feedback", "bashes", "todos", "stats",
];

// Injected blocks that ride along in a "user" turn but were never typed.
const INJECTED_TAGS: &[&str] = &[
    "system-reminder", "ide_opened_file", "ide_selection", "pasted_content",
    "local-command-stdout", "local-command-stderr", "local-command-caveat",
    "task-notification", "command-message", "command-args", "command-name",
    "command-contents", "environment_context", "agent-message",
];

// Whole-message markers for turns the harness wrote, not the user.
// Wrapper the harness puts around a prompt typed while the agent was busy.
const QUEUED_PREFIX: &str = "the user sent a new message while you were working:";

const SYNTHETIC_PREFIXES: &[&str] = &[
    "[request interrupted",
    "[image",
    "another claude session sent",
    "this session is being continued",
    "base directory for this skill",
    "caveat: the messages below",
    "[system notification",
];

const ACTION_VERBS: &[&str] = &[
    // Process verbs only. Edit verbs (add / fix / remove / update) describe
    // one-off product changes, which is exactly what a skill is NOT for.
    "build", "create", "setup", "generate", "write", "run", "start", "deploy",
    "push", "test", "merge", "pull", "review", "export", "import", "sync",
    "migrate", "install", "configure", "clean", "summarize", "summarise",
    "analyze", "analyse", "convert", "publish", "send", "draft", "schedule",
];

const STOPWORDS: &[&str] = &[
    "a", "an", "the", "to", "of", "in", "on", "for", "and", "or", "it", "this",
    "that", "is", "are", "be", "me", "my", "i", "you", "we", "so", "can", "do",
    "please", "pls", "now", "then", "also", "just", "all", "with", "at", "as",
    "how", "what", "will", "should", "need", "want", "lets", "let",
];

/// What a "user" transcript row turned out to be.
pub enum Prompt {
    /// Typed text, with injected blocks stripped.
    Typed(String),
    /// A custom slash command — the workflow is already a skill.
    SkillCommand,
    /// Nothing the user asked for (tool result, harness text, app command).
    None,
}

/// Classify a raw user turn (the joined text blocks, tags intact).
pub fn classify_prompt(raw: &str) -> Prompt {
    if let Some(cmd) = between(raw, "<command-name>", "</command-name>") {
        let name = cmd.trim().trim_start_matches('/').to_lowercase();
        return if name.is_empty() || BUILTIN_COMMANDS.contains(&name.as_str()) {
            Prompt::None
        } else {
            Prompt::SkillCommand
        };
    }
    let text = strip_injected(raw);
    let text = text.trim();
    if text.is_empty() {
        return Prompt::None;
    }
    let mut lower = text.to_lowercase();
    let mut text = text;
    if lower.starts_with(QUEUED_PREFIX) && text.is_char_boundary(QUEUED_PREFIX.len()) {
        // Keep the typed line only; the harness appends its own guidance after it.
        text = text[QUEUED_PREFIX.len()..].trim();
        text = text.split("\n\n").next().unwrap_or(text).trim();
        lower = text.to_lowercase();
        if text.is_empty() {
            return Prompt::None;
        }
    }
    if SYNTHETIC_PREFIXES.iter().any(|p| lower.starts_with(p)) {
        return Prompt::None;
    }
    Prompt::Typed(text.to_string())
}

fn between<'a>(s: &'a str, open: &str, close: &str) -> Option<&'a str> {
    let start = s.find(open)? + open.len();
    let end = s[start..].find(close)? + start;
    Some(&s[start..end])
}

// Remove `<tag ...>...</tag>` for every injected tag (unterminated → to end).
fn strip_injected(raw: &str) -> String {
    let mut text = raw.to_string();
    for tag in INJECTED_TAGS {
        let open = format!("<{tag}");
        let close = format!("</{tag}>");
        while let Some(start) = text.find(&open) {
            let end = text[start..]
                .find(&close)
                .map(|i| start + i + close.len())
                .unwrap_or(text.len());
            text.replace_range(start..end, " ");
        }
    }
    text
}

fn words(text: &str) -> Vec<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric() && c != '\'')
        .map(|w| w.replace('\'', ""))
        .filter(|w| !w.is_empty())
        .collect()
}

fn stem_hit(w: &str, stem: &str) -> bool {
    // Short stems ("pr", "it", "s3") must match whole words.
    if stem.len() <= 3 {
        w == stem
    } else {
        // Past tense ("i deployed it and now...") reports a result, not an ask.
        w.starts_with(stem) && !(w.len() > stem.len() && w.ends_with("ed"))
    }
}

// Stems must sit close together (any order) so that unrelated words in a long
// sentence don't add up to a workflow, and the ask must not be negated
// ("don't commit anything").
fn matches_alt(ws: &[String], alt: &[&str]) -> bool {
    // Tiny words ("it", "pr", "app") only mean something right next to the verb.
    let window = if alt.iter().any(|s| s.len() <= 3) { 3 } else { 5 };
    const NEGATIONS: &[&str] = &["dont", "not", "never", "no", "without"];
    let Some((first, rest)) = alt.split_first() else {
        return false;
    };
    ws.iter().enumerate().any(|(i, w)| {
        if !stem_hit(w, first) {
            return false;
        }
        let negated = ws[i.saturating_sub(2)..i]
            .iter()
            .any(|p| NEGATIONS.contains(&p.as_str()));
        if negated {
            return false;
        }
        let lo = i.saturating_sub(window);
        let hi = (i + window + 1).min(ws.len());
        rest.iter()
            .all(|stem| ws[lo..hi].iter().any(|w| stem_hit(w, stem)))
    })
}

// Key for a short imperative prompt outside the catalog, so the same ask in
// two sessions groups together. None if it isn't a short action request.
fn adhoc_key(ws: &[String]) -> Option<String> {
    if ws.len() < 3 || ws.len() > 12 {
        return None;
    }
    if !ws.iter().any(|w| ACTION_VERBS.contains(&w.as_str())) {
        return None;
    }
    let content: Vec<&str> = ws
        .iter()
        .map(|w| w.as_str())
        .filter(|w| !STOPWORDS.contains(w))
        .collect();
    (content.len() >= 3).then(|| content.join(" "))
}

#[derive(Default)]
struct Stat {
    label: String,
    asks: u64,
    sessions: HashSet<usize>,
}

#[derive(Default)]
pub struct SkillMiner {
    stats: HashMap<String, Stat>,
    // Asks from the current user turn, not yet known to be covered or not.
    pending: Vec<(String, String)>, // (key, label)
    session: usize,
    // Prompts already counted in this session: transcripts repeat lines, and a
    // re-sent prompt is still one ask.
    seen: HashSet<String>,
}

impl SkillMiner {
    /// A typed user prompt. Closes the previous turn as uncovered.
    pub fn on_prompt(&mut self, text: &str) {
        self.flush();
        if text.chars().count() > MAX_PROMPT_CHARS {
            return;
        }
        let ws = words(text);
        if !self.seen.insert(ws.join(" ")) {
            return;
        }
        let mut hit = false;
        for (label, alts) in WORKFLOWS {
            if alts.iter().any(|alt| matches_alt(&ws, alt)) {
                self.pending.push((format!("wf:{label}"), (*label).to_string()));
                hit = true;
            }
        }
        if !hit {
            if let Some(key) = adhoc_key(&ws) {
                let label: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
                self.pending.push((format!("adhoc:{key}"), label));
            }
        }
    }

    /// The user ran a custom slash command: a new turn, already skill-driven.
    pub fn on_skill_command(&mut self) {
        self.flush();
    }

    /// The agent invoked a skill while answering the current turn.
    pub fn on_skill_use(&mut self) {
        self.pending.clear();
    }

    pub fn end_session(&mut self) {
        self.flush();
        self.seen.clear();
        self.session += 1;
    }

    fn flush(&mut self) {
        for (key, label) in self.pending.drain(..) {
            let s = self.stats.entry(key).or_default();
            if s.label.is_empty() {
                s.label = label;
            }
            s.asks += 1;
            s.sessions.insert(self.session);
        }
    }

    /// (top candidates as (label, asks), total number of candidates).
    pub fn finish(mut self) -> (Vec<(String, u64)>, u64) {
        self.flush();
        let mut rows: Vec<Stat> = self
            .stats
            .into_values()
            .filter(|s| s.asks >= MIN_ASKS && s.sessions.len() >= MIN_SESSIONS)
            .collect();
        rows.sort_by(|a, b| {
            b.sessions
                .len()
                .cmp(&a.sessions.len())
                .then(b.asks.cmp(&a.asks))
                .then(a.label.cmp(&b.label))
        });
        let total = rows.len() as u64;
        let top = rows
            .into_iter()
            .take(MAX_SHOWN)
            .map(|s| (s.label, s.asks))
            .collect();
        (top, total)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(sessions: &[&[&str]]) -> (Vec<(String, u64)>, u64) {
        let mut m = SkillMiner::default();
        for s in sessions {
            for p in *s {
                match *p {
                    "<skill>" => m.on_skill_use(),
                    p => match classify_prompt(p) {
                        Prompt::Typed(t) => m.on_prompt(&t),
                        Prompt::SkillCommand => m.on_skill_command(),
                        Prompt::None => {}
                    },
                }
            }
            m.end_session();
        }
        m.finish()
    }

    #[test]
    fn one_off_task_is_not_a_candidate() {
        let (top, total) = run(&[&["Fix the login redirect bug", "deploy this to vercel"]]);
        assert!(top.is_empty());
        assert_eq!(total, 0);
    }

    #[test]
    fn repeat_in_one_session_is_not_enough() {
        let (top, _) = run(&[&["how to deploy this", "deploy it to vercel", "how to deploy this"]]);
        assert!(top.is_empty());
    }

    #[test]
    fn repeated_across_sessions_is_a_candidate() {
        let (top, total) = run(&[
            &["deploy this to vercel"],
            &["how to deploy this", "ok just deploy to vercel after that"],
        ]);
        assert_eq!(total, 1);
        assert_eq!(top[0], ("Deploy / ship to production".to_string(), 3));
    }

    #[test]
    fn one_prompt_can_hit_several_workflows() {
        let p = "test it locally and then push it to git and build latest version";
        let (top, total) = run(&[&[p], &[p]]);
        // test & verify, commit & push, build & release
        assert_eq!(total, 3);
        assert_eq!(top.len(), 3);
        assert!(top.iter().all(|(_, n)| *n == 2));
    }

    #[test]
    fn skill_use_covers_the_turn() {
        let (top, _) = run(&[
            &["deploy this", "<skill>"],
            &["deploy this", "<skill>"],
            &["deploy this"],
        ]);
        assert!(top.is_empty(), "only one uncovered ask: {top:?}");
    }

    #[test]
    fn slash_commands() {
        assert!(matches!(
            classify_prompt("<command-name>/model</command-name>"),
            Prompt::None
        ));
        assert!(matches!(
            classify_prompt("<command-message>ship</command-message><command-name>/ship</command-name>"),
            Prompt::SkillCommand
        ));
    }

    #[test]
    fn injected_text_is_not_a_prompt() {
        assert!(matches!(
            classify_prompt("<system-reminder>deploy the release and commit</system-reminder>"),
            Prompt::None
        ));
        assert!(matches!(classify_prompt("[Request interrupted by user]"), Prompt::None));
        match classify_prompt("<ide_opened_file>x.ts</ide_opened_file>run the build") {
            Prompt::Typed(t) => assert_eq!(t, "run the build"),
            _ => panic!("expected typed prompt"),
        }
    }

    #[test]
    fn scattered_words_and_negations_do_not_match() {
        let far = "push the hero section up a bit and also check why the footer link to our git repo page is broken";
        let neg = "dont commit anything i will do it manually";
        let (top, _) = run(&[&[far, neg], &[far, neg]]);
        assert!(top.is_empty(), "{top:?}");
    }

    #[test]
    fn duplicated_lines_count_once() {
        let (top, _) = run(&[&["deploy this", "deploy this"], &["deploy this", "deploy this"]]);
        assert_eq!(top[0].1, 2);
    }

    #[test]
    fn past_tense_and_queued_wrapper() {
        let (top, _) = run(&[&["i deployed it and the link is broken"], &["i deployed it, still 404"]]);
        assert!(top.is_empty(), "{top:?}");
        let q = "The user sent a new message while you were working:\nrun the build\n\nDeploy guidance text";
        match classify_prompt(q) {
            Prompt::Typed(t) => assert_eq!(t, "run the build"),
            _ => panic!("expected typed prompt"),
        }
    }

    #[test]
    fn long_specs_are_ignored() {
        let spec = format!("deploy {}", "word ".repeat(200));
        let (top, _) = run(&[&[spec.as_str()], &[spec.as_str()]]);
        assert!(top.is_empty());
    }

    #[test]
    fn adhoc_repeat_outside_the_catalog() {
        let (top, total) = run(&[
            &["generate the weekly cost report"],
            &["Generate the weekly cost report please"],
            &["yes"],
        ]);
        assert_eq!(total, 1);
        assert_eq!(top[0].1, 2);
        assert_eq!(top[0].0, "generate the weekly cost report");
    }

    #[test]
    fn chatter_is_not_adhoc() {
        let (top, _) = run(&[&["what is going on here"], &["what is going on here"]]);
        assert!(top.is_empty());
    }

    #[test]
    fn order_is_deterministic() {
        let s: &[&[&str]] = &[&["commit this", "run the build"], &["commit this", "run the build"]];
        assert_eq!(run(s), run(s));
    }
}
