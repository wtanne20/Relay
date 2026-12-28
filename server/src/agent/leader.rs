//! A project's task leader: a chat that plans and hands each small piece of
//! work to a fresh worker chat, so no single chat's context fills up.
//!
//! Small local models lose detail when they retell things, so accuracy here
//! rests on structure and checks rather than on the model's prose:
//!
//! - **Briefs are forms.** The leader calls `delegate` with fixed fields
//!   (goal, files, the user's exact words, constraints, checks). The tool's
//!   JSON schema lets llama-server constrain the arguments with a grammar,
//!   and Relay rejects a brief with a vague or missing field and says why,
//!   so the leader writes it again.
//! - **References, not retellings.** The worker gets the user's own words
//!   (Relay checks each quote is really in the leader chat) and the real
//!   files' contents, not the leader's paraphrase.
//! - **Results are artifacts.** The worker ends with a structured `report`
//!   (status, changed files, anything it is unsure of) and its changes are
//!   on disk.
//! - **Done is checked by Relay.** Each brief carries checks Relay runs
//!   itself (file exists, file contains, command succeeds, output contains).
//! - **A fresh verify step.** A tiny one-shot request compares the result
//!   with the user's words and answers pass or fail, as constrained JSON.
//! - **Ask, don't guess.** Workers ask with the notify tool's quick replies.
//! - **Hard stops.** At most [`MAX_DELEGATIONS`] workers per message to the
//!   leader, and the worker's own step limit.
//!
//! - **Plan first.** The leader calls `plan` with every step before any
//!   worker starts, so the user sees the whole list up front. Each
//!   `delegate` then fills in the next planned step.
//!
//! Workers run through the task queue one at a time, in the leader's
//! project (its folder, computer, rules and approvals).

use std::time::Duration;

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::{AgentManager, Event, run_tool};
use crate::db::{self, Project, Session};
use crate::tools::{self, ToolContext, ToolOutput};

pub const TOOL_NAME: &str = "delegate";
pub const PLAN_TOOL: &str = "plan";
pub const REPORT_TOOL: &str = "report";
pub const KIND_LEADER: &str = "leader";
pub const KIND_WORKER: &str = "worker";

/// Workers one message to the leader may start.
pub const MAX_DELEGATIONS: usize = 12;
const MAX_FILES: usize = 8;
const MAX_QUOTES: usize = 4;
const MAX_CONSTRAINTS: usize = 6;
const MAX_CHECKS: usize = 6;
const MIN_GOAL_CHARS: usize = 15;
/// A planned step is a short line; its delegate brief says the rest.
const MAX_PLAN_STEP_CHARS: usize = 200;
const MAX_GOAL_CHARS: usize = 600;
const MIN_QUOTE_CHARS: usize = 8;
const MAX_FIELD_CHARS: usize = 400;
/// Sentences a goal may have. One goal often takes a sentence for the
/// change, one for the behaviour and one for an edge case.
const MAX_GOAL_SENTENCES: usize = 3;
/// The grammar's caps sit well above the checks below. A grammar cap cuts
/// the model off mid-word, which silently garbles a goal or a quote; a
/// check over the limit instead says what to fix.
const GRAMMAR_SLACK: usize = 2;
const MAX_QUOTE_GRAMMAR: usize = 1500;
/// File text put straight into a worker's brief.
const FILE_CHARS: usize = 6_000;
const BRIEF_FILE_BUDGET: usize = 18_000;
/// Changed files shown to the verify step.
const VERIFY_FILES: usize = 4;
const VERIFY_FILE_CHARS: usize = 3_000;
const CHECK_DETAIL_CHARS: usize = 300;
const VERIFY_TIMEOUT: Duration = Duration::from_secs(180);

/// Tools a leader keeps: it reads to plan, and hands everything else on.
pub const LEADER_TOOLS: &[&str] = &[
    "list_dir",
    "read_file",
    "search_documents",
    "read_document",
    "web_search",
    "fetch_url",
    crate::notify::TOOL_NAME,
    PLAN_TOOL,
    TOOL_NAME,
];

// ---------- schema ----------

pub fn ensure_schema(c: &Connection) -> Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS delegations (
            id TEXT PRIMARY KEY,
            leader_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            worker_id TEXT,
            queue_id TEXT,
            brief TEXT NOT NULL,
            status TEXT NOT NULL,
            report TEXT,
            checks TEXT,
            verdict TEXT,
            error TEXT,
            created_at TEXT NOT NULL,
            finished_at TEXT
        );
        CREATE INDEX IF NOT EXISTS delegations_leader ON delegations(leader_id, created_at);
        CREATE INDEX IF NOT EXISTS delegations_worker ON delegations(worker_id);",
    )?;
    // started_at: when a worker was handed the step (a planned step is
    // made long before). planned: the row came from the leader's plan.
    for (col, def) in [("started_at", "TEXT"), ("planned", "INTEGER NOT NULL DEFAULT 0")] {
        let has: bool = c
            .prepare("SELECT 1 FROM pragma_table_info('delegations') WHERE name = ?1")?
            .exists([col])?;
        if !has {
            c.execute_batch(&format!("ALTER TABLE delegations ADD COLUMN {col} {def}"))?;
        }
    }
    Ok(())
}

// ---------- the brief ----------

/// One thing Relay checks itself once a worker is done.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Check {
    /// file_exists, file_contains, command_succeeds or
    /// command_output_contains.
    pub kind: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub path: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub text: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub command: String,
}

impl Check {
    pub fn is_command(&self) -> bool {
        self.kind.starts_with("command_")
    }

    /// How the check reads to a person or a model.
    pub fn describe(&self) -> String {
        match self.kind.as_str() {
            "file_exists" => format!("the file {} exists", self.path),
            "file_contains" => format!("the file {} contains \"{}\"", self.path, self.text),
            "command_succeeds" => format!("the command `{}` exits with code 0", self.command),
            "command_output_contains" => format!(
                "the output of `{}` contains \"{}\"",
                self.command, self.text
            ),
            other => format!("unknown check {other}"),
        }
    }
}

/// What the leader hands a worker.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Brief {
    pub goal: String,
    #[serde(default)]
    pub files: Vec<String>,
    #[serde(default)]
    pub user_words: Vec<String>,
    #[serde(default)]
    pub constraints: Vec<String>,
    #[serde(default)]
    pub done_when: Vec<Check>,
    /// An earlier step's number: its worker chat carries on with this work
    /// (it already knows the files and what it did). 0 starts a new worker
    /// on purpose; left out, Relay sends the brief back when it touches
    /// files an earlier step worked on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continue_step: Option<u32>,
}

/// The delegate tool, as the model sees it. The schema is strict (closed
/// objects, enums, length limits) so llama-server's grammar keeps the
/// arguments in shape even on a small model.
pub fn definition() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": TOOL_NAME,
            "description": "Hand ONE small, single-goal piece of work to a fresh worker chat and wait for its checked result. The worker sees only this brief (not this chat), so every field must stand on its own. Relay rejects vague briefs and says what to fix. Returns whether it passed Relay's checks and an independent review, the worker's report and the files it changed.",
            "parameters": {
                "type": "object",
                "additionalProperties": false,
                "required": ["goal", "files", "user_words", "constraints", "done_when"],
                "properties": {
                    "goal": {
                        "type": "string",
                        "minLength": MIN_GOAL_CHARS,
                        "maxLength": MAX_GOAL_CHARS * GRAMMAR_SLACK,
                        "description": "One concrete outcome in one to three sentences (at most 600 characters), e.g. 'Add a --verbose flag to cli.py that prints each file name as it is processed.' Name files and behaviour exactly; never refer to 'the above' or earlier messages."
                    },
                    "files": {
                        "type": "array",
                        "maxItems": MAX_FILES,
                        "items": {"type": "string", "maxLength": 200},
                        "description": "Existing files the worker needs, as paths relative to the project folder. Relay gives the worker their real contents. Empty if none exist yet."
                    },
                    "user_words": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": MAX_QUOTES,
                        "items": {"type": "string", "minLength": MIN_QUOTE_CHARS, "maxLength": MAX_QUOTE_GRAMMAR},
                        "description": "Exact sentences copied from the user's messages that this piece of work comes from. Copy them word for word; do not reword. To skip part of a long sentence, put ... where you cut. Relay checks them."
                    },
                    "constraints": {
                        "type": "array",
                        "maxItems": MAX_CONSTRAINTS,
                        "items": {"type": "string", "maxLength": MAX_FIELD_CHARS * GRAMMAR_SLACK},
                        "description": "Rules the worker must keep, e.g. 'Do not change the public API of parse()'. Empty if none."
                    },
                    "continue_step": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "To change, fix or extend what an earlier step did, that step's number (see 'Steps so far'): the same worker chat carries on, with its earlier work in context. 0 to start a new worker on purpose. Leave out for new work."
                    },
                    "done_when": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": MAX_CHECKS,
                        "description": "Checks Relay runs itself after the worker finishes. The work only counts as done when all pass. Prefer a command that tests the behaviour (a test, a build, running the script).",
                        "items": {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["kind"],
                            "properties": {
                                "kind": {"type": "string", "enum": ["file_exists", "file_contains", "command_succeeds", "command_output_contains"]},
                                "path": {"type": "string", "maxLength": 200, "description": "For file_exists and file_contains."},
                                "text": {"type": "string", "maxLength": 200, "description": "For file_contains and command_output_contains: exact text that must appear."},
                                "command": {"type": "string", "maxLength": 300, "description": "For command_succeeds and command_output_contains: runs in the project folder."}
                            }
                        }
                    }
                }
            }
        }
    })
}

/// The report tool a worker ends with.
pub fn report_definition() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": REPORT_TOOL,
            "description": "Finish your task: tell the task leader what happened. Call it once, at the end, then stop.",
            "parameters": {
                "type": "object",
                "additionalProperties": false,
                "required": ["status", "changed_files", "summary", "uncertain"],
                "properties": {
                    "status": {"type": "string", "enum": ["done", "partial", "blocked"], "description": "done: the goal is met. partial: some of it. blocked: you could not do it (say why in summary)."},
                    "changed_files": {"type": "array", "maxItems": 20, "items": {"type": "string", "maxLength": 200}, "description": "Every file you created or changed, relative to the project folder."},
                    "summary": {"type": "string", "maxLength": 500, "description": "What you did, in one to three plain sentences."},
                    "uncertain": {"type": "array", "maxItems": 5, "items": {"type": "string", "maxLength": 200}, "description": "Anything you guessed or are unsure about. Empty if nothing."}
                }
            }
        }
    })
}

/// What a worker says it did.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Report {
    pub status: String,
    #[serde(default)]
    pub changed_files: Vec<String>,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub uncertain: Vec<String>,
}

pub fn parse_report(arguments: &str) -> Result<Report, String> {
    let r: Report = serde_json::from_str(if arguments.trim().is_empty() { "{}" } else { arguments })
        .map_err(|e| format!("the report doesn't match the tool's fields ({e})"))?;
    if !matches!(r.status.as_str(), "done" | "partial" | "blocked") {
        return Err("status must be done, partial or blocked".into());
    }
    if r.summary.trim().is_empty() {
        return Err("say what you did in summary".into());
    }
    Ok(r)
}

/// The plan tool: every step of the request, before any worker starts.
pub fn plan_definition() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": PLAN_TOOL,
            "description": "Before any delegate call, list EVERY step of the user's request in order, one short goal each, so the user sees the whole plan first. Then delegate the steps one at a time, in this order. Call plan again only to change the steps not started yet: it replaces them.",
            "parameters": {
                "type": "object",
                "additionalProperties": false,
                "required": ["steps"],
                "properties": {
                    "steps": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": MAX_DELEGATIONS,
                        "items": {"type": "string", "minLength": MIN_GOAL_CHARS, "maxLength": MAX_PLAN_STEP_CHARS * GRAMMAR_SLACK},
                        "description": "The steps in the order they run, each one concrete outcome in one short sentence, e.g. 'Add a --verbose flag to cli.py'. One goal per step."
                    }
                }
            }
        }
    })
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Plan {
    #[serde(default)]
    pub steps: Vec<String>,
}

/// Checks a plan, returning every problem at once. `room` is how many
/// more workers this message may start.
pub fn validate_plan(plan: &Plan, room: usize) -> Vec<String> {
    let mut problems = Vec::new();
    if plan.steps.is_empty() {
        problems.push("steps: list at least one step.".into());
    }
    if plan.steps.len() > room {
        problems.push(if room == MAX_DELEGATIONS {
            format!("steps: {} steps, the limit is {MAX_DELEGATIONS}. Merge small steps, or do part of the request now and tell the user what's left.", plan.steps.len())
        } else {
            format!("steps: {} steps, but only {room} more workers can start for this message. Plan only what fits.", plan.steps.len())
        });
    }
    for (i, step) in plan.steps.iter().enumerate() {
        let n = i + 1;
        let t = step.trim();
        let chars = t.chars().count();
        if chars < MIN_GOAL_CHARS {
            problems.push(format!("step {n}: too short. Say its one outcome in a sentence (at least {MIN_GOAL_CHARS} characters)."));
        } else if chars > MAX_PLAN_STEP_CHARS {
            problems.push(format!("step {n}: {chars} characters, the limit is {MAX_PLAN_STEP_CHARS}. Keep it to one short line; the delegate brief carries the detail."));
        }
        if let Some(v) = vague_in(t) {
            problems.push(format!("step {n}: \"{v}\" is vague. Name what the step does."));
        }
    }
    problems
}

/// A delegation row's brief for a planned step: just its goal until the
/// leader delegates it.
fn planned_brief(goal: &str) -> Brief {
    Brief {
        goal: goal.trim().to_string(),
        files: vec![],
        user_words: vec![],
        constraints: vec![],
        done_when: vec![],
        continue_step: None,
    }
}

/// Phrases that point at context a worker can't see.
const VAGUE: &[&str] = &[
    "as discussed",
    "as mentioned",
    "as above",
    "the above",
    "see above",
    "mentioned earlier",
    "discussed earlier",
    "same as before",
    "like before",
    "previous message",
    "earlier message",
    "the user wants",
    "etc.",
    "and so on",
    "tbd",
    "<placeholder>",
    "<fill in",
    "<your ",
];

/// The first phrase in `text` that points at context nobody else sees.
fn vague_in(text: &str) -> Option<&'static str> {
    let lower = text.to_lowercase();
    VAGUE.iter().copied().find(|v| {
        if v.chars().all(char::is_alphanumeric) {
            lower.split(|c: char| !c.is_alphanumeric()).any(|w| w == *v)
        } else {
            lower.contains(*v)
        }
    })
}

fn normalize(s: &str) -> String {
    s.split_whitespace()
        .map(|w| {
            w.trim_matches(|c: char| !c.is_alphanumeric())
                .to_lowercase()
        })
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn safe_relative(path: &str) -> bool {
    let p = path.trim().replace('\\', "/");
    !p.is_empty()
        && !p.starts_with('/')
        && !p.starts_with('~')
        && !(p.len() > 1 && p.as_bytes()[1] == b':')
        && !p.split('/').any(|part| part == "..")
}

/// Counts sentences the way a reader would: a stop only ends a sentence when
/// a space or the end follows it, so dots in `cli.py`, `v1.0.21` or
/// `serde::de` never split one. "e.g." and "i.e." don't end one either, and
/// a "sentence" needs three words, so a trailing "(see notes)." is no extra.
fn sentences(s: &str) -> usize {
    const ABBREV: &[&str] = &["e.g.", "i.e.", "etc.", "vs.", "approx.", "incl.", "no."];
    let mut count = 0;
    let mut words = 0;
    for w in s.split_whitespace() {
        words += 1;
        let lower = w.to_lowercase();
        let stop = lower
            .trim_end_matches(['"', '\'', ')', ']', '`', '*'])
            .ends_with(['.', '!', '?'])
            && !ABBREV.iter().any(|a| lower.trim_start_matches(['(', '"', '\'']).starts_with(a));
        if stop {
            if words >= 3 {
                count += 1;
            }
            words = 0;
        }
    }
    if words >= 3 {
        count += 1;
    }
    count
}

/// Whether a quote is the user's words. "..." or "…" mark a cut: each
/// piece must appear, in order, in the same message.
fn quoted(quote: &str, said: &[String]) -> bool {
    let pieces: Vec<String> = quote
        .replace('…', "...")
        .split("...")
        .map(normalize)
        .filter(|p| !p.is_empty())
        .collect();
    !pieces.is_empty()
        && said.iter().any(|m| {
            let mut from = 0;
            pieces.iter().all(|p| match m[from..].find(p.as_str()) {
                Some(at) => {
                    from += at + p.len();
                    true
                }
                None => false,
            })
        })
}

/// Checks a brief against the leader chat's user messages. Returns every
/// problem at once, so the leader can fix them in one go.
pub fn validate(brief: &Brief, user_messages: &[String]) -> Vec<String> {
    let mut problems = Vec::new();
    let goal = brief.goal.trim();
    let goal_chars = goal.chars().count();
    if goal_chars < MIN_GOAL_CHARS {
        problems.push(format!(
            "goal: too short to act on. Say the one concrete outcome in a full sentence (at least {MIN_GOAL_CHARS} characters)."
        ));
    } else if goal_chars > MAX_GOAL_CHARS {
        problems.push(format!(
            "goal: {goal_chars} characters, the limit is {MAX_GOAL_CHARS}. Keep the one outcome and its exact names; move rules into constraints and file names into files, or split separate outcomes into later delegate calls."
        ));
    }
    let n = sentences(goal);
    if n > MAX_GOAL_SENTENCES {
        problems.push(format!(
            "goal: {n} sentences, the limit is {MAX_GOAL_SENTENCES}. Keep the one outcome; move rules into constraints, or split separate outcomes into later delegate calls."
        ));
    }
    let mut fields: Vec<(&str, &str)> = vec![("goal", goal)];
    fields.extend(brief.constraints.iter().map(|c| ("constraints", c.as_str())));
    for (field, text) in fields {
        if let Some(v) = vague_in(text) {
            problems.push(format!(
                "{field}: \"{v}\" points at something the worker can't see (it only gets this brief). Write it out."
            ));
        }
    }

    if brief.files.len() > MAX_FILES {
        problems.push(format!("files: at most {MAX_FILES}. Narrow the task."));
    }
    for f in &brief.files {
        if !safe_relative(f) {
            problems.push(format!(
                "files: \"{f}\" must be a path inside the project folder, relative to it."
            ));
        }
    }

    if brief.user_words.is_empty() {
        problems.push("user_words: copy at least one sentence from the user's messages, word for word, that this work comes from.".into());
    }
    if brief.user_words.len() > MAX_QUOTES {
        problems.push(format!("user_words: at most {MAX_QUOTES} quotes."));
    }
    let said: Vec<String> = user_messages.iter().map(|m| normalize(m)).collect();
    for q in &brief.user_words {
        let n = normalize(&q.replace('…', " ").replace("...", " "));
        if n.chars().count() < MIN_QUOTE_CHARS {
            problems.push(format!(
                "user_words: \"{q}\" is too short to stand on its own. Copy the whole sentence."
            ));
        } else if !quoted(q, &said) {
            problems.push(format!(
                "user_words: \"{q}\" isn't in the user's messages. Copy their words exactly instead of rewording them."
            ));
        }
    }

    if brief.constraints.len() > MAX_CONSTRAINTS {
        problems.push(format!("constraints: at most {MAX_CONSTRAINTS}."));
    }
    for c in &brief.constraints {
        if c.trim().is_empty() {
            problems.push("constraints: remove the empty entry.".into());
        } else if c.chars().count() > MAX_FIELD_CHARS {
            problems.push(format!(
                "constraints: one is {} characters, the limit is {MAX_FIELD_CHARS}. Split it into separate rules.",
                c.chars().count()
            ));
        }
    }

    if brief.done_when.is_empty() {
        problems.push("done_when: add at least one check Relay can run (prefer a command that tests the behaviour).".into());
    }
    if brief.done_when.len() > MAX_CHECKS {
        problems.push(format!("done_when: at most {MAX_CHECKS} checks."));
    }
    for (i, c) in brief.done_when.iter().enumerate() {
        let n = i + 1;
        let need = |what: &str, v: &str| v.trim().is_empty().then(|| format!("done_when {n} ({}): needs {what}.", c.kind));
        let missing = match c.kind.as_str() {
            "file_exists" => need("path", &c.path),
            "file_contains" => need("path", &c.path).or_else(|| need("text", &c.text)),
            "command_succeeds" => need("command", &c.command),
            "command_output_contains" => need("command", &c.command).or_else(|| need("text", &c.text)),
            other => Some(format!(
                "done_when {n}: unknown kind \"{other}\". Use file_exists, file_contains, command_succeeds or command_output_contains."
            )),
        };
        if let Some(m) = missing {
            problems.push(m);
            continue;
        }
        if !c.path.is_empty() && !safe_relative(&c.path) {
            problems.push(format!(
                "done_when {n}: \"{}\" must be a path inside the project folder.",
                c.path
            ));
        }
        if c.is_command()
            && let Some(why) = tools::guard::check_command_remote(&c.command)
        {
            problems.push(format!("done_when {n}: {why}"));
        }
    }
    problems
}

/// Whether delegating needs the user's OK first: only when a check runs a
/// command and commands are asked about.
pub fn needs_approval(mode: crate::config::ApprovalMode, arguments: &str) -> bool {
    let runs_commands = serde_json::from_str::<Brief>(arguments)
        .map(|b| b.done_when.iter().any(Check::is_command))
        .unwrap_or(false);
    runs_commands && super::needs_approval(mode, "run_command")
}

/// A file the worker gets: its path and real text (None when it is too long
/// to include, so the worker reads it itself).
pub struct BriefFile {
    pub path: String,
    pub text: Option<String>,
}

/// The first message of a worker chat.
pub fn worker_prompt(brief: &Brief, files: &[BriefFile], notify_on: bool) -> String {
    worker_prompt_for(brief, files, notify_on, false)
}

/// A worker's first message, or (`again`) more work for a worker chat that
/// did an earlier round of this step.
pub fn worker_prompt_for(brief: &Brief, files: &[BriefFile], notify_on: bool, again: bool) -> String {
    let mut s = String::from(if again {
        "# More work on this step (from the project's task leader)\nThis changes or builds on what you did earlier in this chat. The files below are as they are now; go by them, not by your memory of them.\n\n"
    } else {
        "# Your task (from the project's task leader)\n\n"
    });
    s.push_str(brief.goal.trim());
    s.push_str("\n\n## The user's own words\nThis task comes from what the user said. Their words decide what is right:\n");
    for q in &brief.user_words {
        s.push_str(&format!("> {}\n", q.trim().replace('\n', "\n> ")));
    }
    if !brief.constraints.is_empty() {
        s.push_str("\n## Rules\n");
        for c in &brief.constraints {
            s.push_str(&format!("- {}\n", c.trim()));
        }
    }
    if !files.is_empty() {
        s.push_str("\n## Files\n");
        for f in files {
            match &f.text {
                Some(t) => s.push_str(&format!("### {}\n```\n{}\n```\n", f.path, t.trim_end())),
                None => s.push_str(&format!(
                    "### {}\n(Too long to include: read the parts you need with read_file.)\n",
                    f.path
                )),
            }
        }
    }
    s.push_str("\n## Done when\nRelay checks these itself after you finish. Your work only counts when all of them pass:\n");
    for c in &brief.done_when {
        s.push_str(&format!("- {}\n", c.describe()));
    }
    s.push_str("\n## How to work\n- Do only this task. Don't start other work, even if you notice it.\n- Check your work against the list above before you finish (run the commands yourself).\n");
    if notify_on {
        s.push_str("- If something is unclear and a wrong guess would matter, ask the user with notify (kind question, with quick replies). Don't invent an answer.\n");
    } else {
        s.push_str("- If something is unclear and a wrong guess would matter, stop and report status blocked with the question in summary. Don't invent an answer.\n");
    }
    s.push_str("- Finish by calling report once: status, every file you changed, what you did, and anything you're unsure of.\n");
    s
}

pub const LEADER_HINT: &str = "\n# You are this project's task leader\n\
You plan and hand work to workers; you don't do the work yourself. Each worker is a fresh chat that sees only the brief you give it, so your own chat stays short.\n\
- First read what you need, then split the user's request into small steps with ONE goal each (one function, one file, one fix). Small steps are where workers are most accurate.\n\
- Call plan ONCE with every step, in order, before any delegate call. The user sees the whole list first, then watches the steps get done. If a result changes what's left, call plan again with just the steps still to do.\n\
- Then delegate the steps one at a time, in plan order: each delegate call takes the next planned step. Copy the user's exact sentences into user_words; never reword them. List the existing files the worker needs. Add done_when checks Relay can run, preferring a command that tests the behaviour (a test, a build, running the script).\n\
- To change, fix or extend work an earlier step did (also when the user comes back later asking for edits), set continue_step to that step's number. The same worker chat carries on with the context it already has, instead of a new chat starting from nothing. Relay sends a brief back when it touches a file an earlier step worked on without saying which.\n\
- Wait for each result before the next step. Trust what passed Relay's checks and review, not the worker's summary alone. When a step fails, read why, then try it again with a smaller or clearer brief and continue_step set to its number (a new delegate without it takes the next planned step). Don't send the same brief again.\n\
- If the request is unclear, ask the user (with notify, or in your reply) before delegating. Don't guess.\n\
- You can read files to plan, but you can't change them or run commands: workers do that.\n\
- When every step has passed (or you have to stop), answer the user: what was done, which steps passed, and anything that failed or is uncertain.\n";

pub const WORKER_HINT: &str = "\n# You are a worker\nA task leader gave you one task. Do just that task, check it, then call report once and stop. Your final reply can be one short line. If something your task doesn't ask you to fix blocks you (a download or site that fails, a login, a missing tool or file), don't look for ways around it: call report with status blocked, saying what is blocked and what is needed, so the leader can ask the user.\n";

// ---------- the verify step ----------

const VERIFY_SYSTEM: &str = "You review one finished piece of work for a user. Compare it with the user's own words and the goal. Answer pass only if the work does what was asked and nothing in the evidence contradicts it; otherwise fail. Be strict about what the user asked for, not about style.";

pub fn verify_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["verdict", "reason"],
        "properties": {
            "verdict": {"type": "string", "enum": ["pass", "fail"]},
            "reason": {"type": "string", "maxLength": 300}
        }
    })
}

/// The verify step's request: a fresh, tiny context, answered as
/// constrained JSON.
pub fn verify_request(
    model: &str,
    brief: &Brief,
    report: Option<&Report>,
    checks: &[CheckResult],
    files: &[(String, String)],
) -> Value {
    let mut u = String::from("## The user's words\n");
    for q in &brief.user_words {
        u.push_str(&format!("> {}\n", q.trim()));
    }
    u.push_str(&format!("\n## Goal\n{}\n", brief.goal.trim()));
    if !brief.constraints.is_empty() {
        u.push_str("\n## Rules\n");
        for c in &brief.constraints {
            u.push_str(&format!("- {c}\n"));
        }
    }
    u.push_str("\n## Relay's checks\n");
    for c in checks {
        u.push_str(&format!(
            "- {}: {}{}\n",
            c.check,
            if c.passed { "passed" } else { "FAILED" },
            if c.detail.is_empty() { String::new() } else { format!(" ({})", c.detail) }
        ));
    }
    match report {
        Some(r) => {
            u.push_str(&format!("\n## The worker's report\nstatus: {}\n{}\n", r.status, r.summary));
            for x in &r.uncertain {
                u.push_str(&format!("unsure: {x}\n"));
            }
        }
        None => u.push_str("\n## The worker's report\n(none: the worker didn't report)\n"),
    }
    if !files.is_empty() {
        u.push_str("\n## Changed files\n");
        for (path, text) in files {
            u.push_str(&format!("### {path}\n```\n{text}\n```\n"));
        }
    }
    u.push_str("\nDoes this work do what the user asked? Answer as JSON.");
    json!({
        "model": model,
        "messages": [
            {"role": "system", "content": VERIFY_SYSTEM},
            {"role": "user", "content": u}
        ],
        "stream": false,
        "temperature": 0.1,
        "max_tokens": 400,
        "chat_template_kwargs": {"enable_thinking": false},
        "response_format": {
            "type": "json_schema",
            "json_schema": {"name": "verdict", "strict": true, "schema": verify_schema()}
        }
    })
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Verdict {
    /// pass, fail, or unverified when the review couldn't run.
    pub verdict: String,
    pub reason: String,
}

/// Reads the verify step's answer, tolerating a fenced or chatty reply.
pub fn parse_verdict(raw: &str) -> Option<Verdict> {
    let start = raw.find('{')?;
    let end = raw.rfind('}')?;
    let v: Value = serde_json::from_str(raw.get(start..=end)?).ok()?;
    let verdict = v.get("verdict")?.as_str()?.trim().to_lowercase();
    if verdict != "pass" && verdict != "fail" {
        return None;
    }
    Some(Verdict {
        verdict,
        reason: v
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(300)
            .collect(),
    })
}

// ---------- results ----------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CheckResult {
    pub check: String,
    pub passed: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub detail: String,
}

/// A delegation as the app shows it.
#[derive(Debug, Clone, Serialize)]
pub struct Delegation {
    pub id: String,
    pub leader_id: String,
    pub worker_id: Option<String>,
    pub worker_title: Option<String>,
    pub brief: Brief,
    /// planned (no worker yet), queued, running, checking, verifying,
    /// passed, failed or stopped.
    pub status: String,
    pub report: Option<Report>,
    pub checks: Vec<CheckResult>,
    pub verdict: Option<Verdict>,
    pub error: Option<String>,
    pub created_at: String,
    /// When a worker was handed this round (None while only planned).
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    /// Whether this step came from the leader's plan.
    pub planned: bool,
    /// The step this is part of (1-based, one step per worker chat), and
    /// which round of work in that chat.
    pub step: usize,
    pub round: usize,
}

const SELECT: &str = "SELECT d.id, d.leader_id, d.worker_id, s.title, d.brief, d.status, d.report, d.checks, d.verdict, d.error, d.created_at, d.finished_at, d.started_at, d.planned
    FROM delegations d LEFT JOIN sessions s ON s.id = d.worker_id";

fn row(r: &rusqlite::Row) -> rusqlite::Result<Delegation> {
    let json_of = |i: usize| -> rusqlite::Result<Option<String>> { r.get(i) };
    Ok(Delegation {
        id: r.get(0)?,
        leader_id: r.get(1)?,
        worker_id: r.get(2)?,
        worker_title: r.get(3)?,
        brief: serde_json::from_str(&r.get::<_, String>(4)?).unwrap_or_else(|_| planned_brief("")),
        status: r.get(5)?,
        report: json_of(6)?.and_then(|j| serde_json::from_str(&j).ok()),
        checks: json_of(7)?.and_then(|j| serde_json::from_str(&j).ok()).unwrap_or_default(),
        verdict: json_of(8)?.and_then(|j| serde_json::from_str(&j).ok()),
        error: r.get(9)?,
        created_at: r.get(10)?,
        finished_at: r.get(11)?,
        started_at: r.get(12)?,
        planned: r.get::<_, i64>(13)? != 0,
        step: 0,
        round: 0,
    })
}

/// A leader's delegations, oldest first, numbered by step (one per worker
/// chat) and round.
pub fn list(c: &Connection, leader_id: &str) -> Result<Vec<Delegation>> {
    let mut st = c.prepare(&format!("{SELECT} WHERE d.leader_id = ?1 ORDER BY d.created_at, d.rowid"))?;
    let mut rows = st.query_map([leader_id], row)?.collect::<rusqlite::Result<Vec<_>>>()?;
    number(&mut rows);
    Ok(rows)
}

fn number(rows: &mut [Delegation]) {
    let mut workers: Vec<String> = Vec::new();
    let mut rounds: Vec<usize> = Vec::new();
    for d in rows.iter_mut() {
        let w = d.worker_id.clone().unwrap_or_else(|| d.id.clone());
        let i = match workers.iter().position(|x| *x == w) {
            Some(i) => i,
            None => {
                workers.push(w);
                rounds.push(0);
                workers.len() - 1
            }
        };
        rounds[i] += 1;
        d.step = i + 1;
        d.round = rounds[i];
    }
}

pub fn get(c: &Connection, id: &str) -> Result<Option<Delegation>> {
    let leader: Option<String> = c
        .query_row("SELECT leader_id FROM delegations WHERE id = ?1", [id], |r| r.get(0))
        .optional()?;
    let Some(leader) = leader else { return Ok(None) };
    Ok(list(c, &leader)?.into_iter().find(|d| d.id == id))
}

/// The latest round of the step a worker chat belongs to.
pub fn for_worker(c: &Connection, worker_id: &str) -> Result<Option<Delegation>> {
    let leader: Option<String> = c
        .query_row(
            "SELECT leader_id FROM delegations WHERE worker_id = ?1 LIMIT 1",
            [worker_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(leader) = leader else { return Ok(None) };
    Ok(list(c, &leader)?.into_iter().rev().find(|d| d.worker_id.as_deref() == Some(worker_id)))
}

/// Each step's latest round, by step.
pub fn latest_rounds(all: &[Delegation]) -> Vec<&Delegation> {
    let steps = all.iter().map(|d| d.step).max().unwrap_or(0);
    (1..=steps)
        .filter_map(|n| all.iter().rev().find(|d| d.step == n))
        .collect()
}

/// Files a step worked with: what its rounds changed, read and checked.
fn step_files(all: &[Delegation], step: usize) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for d in all.iter().filter(|d| d.step == step) {
        let paths = d
            .report
            .iter()
            .flat_map(|r| r.changed_files.iter().cloned())
            .chain(d.brief.files.iter().cloned())
            .chain(d.brief.done_when.iter().filter(|c| !c.path.is_empty()).map(|c| c.path.clone()));
        for p in paths {
            let p = norm_path(&p);
            if !p.is_empty() && !out.contains(&p) {
                out.push(p);
            }
        }
    }
    out
}

fn norm_path(p: &str) -> String {
    p.trim().replace('\\', "/").trim_start_matches("./").to_lowercase()
}

/// Which worker chat a brief goes to: Ok(Some(step)) carries on in that
/// step's chat, Ok(None) starts a new one, Err says why the brief is sent
/// back.
pub fn route(brief: &Brief, all: &[Delegation]) -> Result<Option<usize>, String> {
    let steps = all.iter().map(|d| d.step).max().unwrap_or(0);
    match brief.continue_step {
        Some(0) => Ok(None),
        Some(n) => {
            let n = n as usize;
            if n > steps {
                Err(if steps == 0 {
                    "continue_step: there are no earlier steps yet. Leave it out.".into()
                } else {
                    format!("continue_step: there is no step {n}; the steps so far are 1 to {steps}.")
                })
            } else {
                Ok(Some(n))
            }
        }
        None => {
            let mine: Vec<String> = brief
                .files
                .iter()
                .cloned()
                .chain(brief.done_when.iter().filter(|c| !c.path.is_empty()).map(|c| c.path.clone()))
                .map(|p| norm_path(&p))
                .collect();
            // The latest step that touched one of these files.
            for n in (1..=steps).rev() {
                let theirs = step_files(all, n);
                if let Some(f) = mine.iter().find(|f| theirs.contains(f)) {
                    return Err(format!(
                        "continue_step: step {n} already worked on {f}. To change or extend that work, set continue_step to {n} so the same worker chat carries on (it already has the context). Only if this is separate work, set continue_step to 0."
                    ));
                }
            }
            Ok(None)
        }
    }
}

/// The steps so far, for the leader's system prompt (it may have lost them
/// to compaction, and needs their numbers to carry on in their chats).
pub fn steps_summary(all: &[Delegation]) -> String {
    let latest = latest_rounds(all);
    if latest.is_empty() {
        return String::new();
    }
    let mut s = String::from("\n# Steps so far\nTo change, fix or extend one of these, call delegate with continue_step set to its number: its worker chat carries on with the context it already has. Start a new step only for separate work. Steps marked planned have no worker yet: delegate them in order (each delegate call takes the next one).\n");
    let skip = latest.len().saturating_sub(25);
    for d in latest.into_iter().skip(skip) {
        let files = step_files(all, d.step);
        let files = if files.is_empty() {
            String::new()
        } else {
            format!(" | files: {}", files.iter().take(6).cloned().collect::<Vec<_>>().join(", "))
        };
        let rounds = if d.round > 1 { format!(", {} rounds", d.round) } else { String::new() };
        s.push_str(&format!("- Step {} ({}{rounds}): {}{files}\n", d.step, d.status, clip(&d.brief.goal, 120)));
    }
    s
}

/// Worker chats a leader can tidy away: each step whose latest round
/// passed, when its chat still exists, is in the list (not archived yet)
/// and has nothing running or waiting in the task queue. Failed and
/// stopped steps stay, so the user can see what went wrong.
pub fn finished_workers(c: &Connection, leader_id: &str) -> Result<Vec<String>> {
    let all = list(c, leader_id)?;
    let mut out = Vec::new();
    for d in latest_rounds(&all) {
        let Some(w) = d.worker_id.as_deref() else { continue };
        if d.status != "passed" || out.iter().any(|x: &String| x == w) {
            continue;
        }
        let Some(s) = db::get_session(c, w)? else { continue };
        if s.archived || s.status == "running" {
            continue;
        }
        let waiting: i64 = c.query_row(
            "SELECT COUNT(*) FROM queue WHERE session_id = ?1 AND status IN ('queued', 'running')",
            [w],
            |r| r.get(0),
        )?;
        if waiting == 0 {
            out.push(w.to_string());
        }
    }
    Ok(out)
}

fn isactive(status: &str) -> bool {
    matches!(status, "queued" | "running" | "checking" | "verifying")
}

fn set_status(c: &Connection, id: &str, status: &str) -> Result<()> {
    c.execute("UPDATE delegations SET status = ?1 WHERE id = ?2", params![status, id])?;
    Ok(())
}

/// When the user last wrote to the leader ("" if never).
fn last_prompt(c: &Connection, leader_id: &str) -> Result<String> {
    Ok(c
        .query_row(
            "SELECT MAX(created_at) FROM messages WHERE session_id = ?1 AND role = 'user'",
            [leader_id],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .unwrap_or_default())
}

/// When the user sent the message that the latest steps answer: the
/// newest user message at or before the newest step was planned or
/// started ("" if none). The steps panel shows the steps from then on and
/// folds the older ones away, so a long chat's list doesn't keep growing.
/// A message with no work after it yet keeps the previous ask's steps.
pub fn current_ask(c: &Connection, leader_id: &str) -> Result<String> {
    Ok(c
        .query_row(
            "SELECT MAX(m.created_at) FROM messages m
             WHERE m.session_id = ?1 AND m.role = 'user' AND m.created_at <=
               (SELECT MAX(COALESCE(d.started_at, d.created_at)) FROM delegations d WHERE d.leader_id = ?1)",
            [leader_id],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .unwrap_or_default())
}

/// Workers started since the user's latest message to the leader.
fn started_since_last_prompt(c: &Connection, leader_id: &str) -> Result<usize> {
    let since = last_prompt(c, leader_id)?;
    let n: i64 = c.query_row(
        "SELECT COUNT(*) FROM delegations WHERE leader_id = ?1 AND status != 'planned' AND COALESCE(started_at, created_at) >= ?2",
        params![leader_id, since],
        |r| r.get(0),
    )?;
    Ok(n as usize)
}

/// Whether the leader has planned since the user's latest message.
fn planned_since_last_prompt(c: &Connection, leader_id: &str) -> Result<bool> {
    let since = last_prompt(c, leader_id)?;
    Ok(c
        .prepare("SELECT 1 FROM delegations WHERE leader_id = ?1 AND planned = 1 AND created_at >= ?2 LIMIT 1")?
        .exists(params![leader_id, since])?)
}

/// Saves a plan: the steps not started yet are replaced by these, in
/// order, after every step so far.
pub fn save_plan(c: &Connection, leader_id: &str, steps: &[String]) -> Result<()> {
    c.execute("DELETE FROM delegations WHERE leader_id = ?1 AND status = 'planned'", [leader_id])?;
    let now = db::now();
    for goal in steps {
        let brief = serde_json::to_string(&planned_brief(goal)).unwrap_or_default();
        c.execute(
            "INSERT INTO delegations (id, leader_id, brief, status, created_at, planned) VALUES (?1, ?2, ?3, 'planned', ?4, 1)",
            params![uuid::Uuid::new_v4().to_string(), leader_id, brief, now],
        )?;
    }
    Ok(())
}

/// Marks the planned steps of a leader that stopped before reaching them.
pub fn drop_plan(c: &Connection, leader_id: &str, why: &str) -> Result<usize> {
    Ok(c.execute(
        "UPDATE delegations SET status = 'stopped', error = ?2, finished_at = ?3 WHERE leader_id = ?1 AND status = 'planned'",
        params![leader_id, why, db::now()],
    )?)
}

/// The planned step a brief fills in: the one continue_step names when
/// that step has no worker yet, otherwise (for new work) the first one.
pub fn planned_target<'a>(brief: &Brief, all: &'a [Delegation]) -> Option<&'a Delegation> {
    let latest = latest_rounds(all);
    match brief.continue_step {
        Some(n) if n > 0 => latest.into_iter().find(|d| d.step == n as usize && d.status == "planned"),
        _ => latest.into_iter().find(|d| d.status == "planned"),
    }
}

fn clip(s: &str, max: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn worker_title(goal: &str) -> String {
    clip(goal.lines().next().unwrap_or(goal), 60)
}

/// Whether a check passed, from the tool output Relay got running it.
pub fn judge(check: &Check, out: &ToolOutput) -> CheckResult {
    let first_error = || clip(out.content.lines().next().unwrap_or(""), CHECK_DETAIL_CHARS);
    let (passed, detail) = match check.kind.as_str() {
        "file_exists" => (!out.is_error, if out.is_error { first_error() } else { String::new() }),
        "file_contains" => {
            if out.is_error {
                (false, first_error())
            } else if out.content.contains(&check.text) {
                (true, String::new())
            } else {
                (false, "the text isn't in the file".into())
            }
        }
        "command_succeeds" => (
            !out.is_error,
            if out.is_error { command_tail(&out.content) } else { String::new() },
        ),
        "command_output_contains" => {
            // The command's own output, not Relay's exit-code line.
            let body = out.content.split_once("--- stdout ---").map(|x| x.1).unwrap_or(&out.content);
            if body.contains(&check.text) {
                (true, String::new())
            } else {
                (false, format!("not in the output: {}", command_tail(&out.content)))
            }
        }
        _ => (false, "unknown check".into()),
    };
    CheckResult {
        check: check.describe(),
        passed,
        detail,
    }
}

/// The end of a command's output, where errors usually are.
fn command_tail(out: &str) -> String {
    let lines: Vec<&str> = out
        .lines()
        .filter(|l| !l.trim().is_empty() && !l.starts_with("--- std"))
        .collect();
    let tail = lines[lines.len().saturating_sub(4)..].join(" | ");
    let n = tail.chars().count();
    if n <= CHECK_DETAIL_CHARS {
        tail
    } else {
        format!("…{}", tail.chars().skip(n - CHECK_DETAIL_CHARS).collect::<String>())
    }
}

fn err(s: impl Into<String>) -> ToolOutput {
    ToolOutput {
        content: s.into(),
        is_error: true,
    }
}

fn tool_call(name: &str, args: Value) -> db::ToolCall {
    db::ToolCall {
        id: format!("relay-{}", uuid::Uuid::new_v4()),
        name: name.into(),
        arguments: args.to_string(),
    }
}

/// Where a leader's tools run: its project folder here, or on a linked
/// computer.
pub struct Place<'a> {
    pub ctx: Option<&'a ToolContext>,
    pub device: Option<&'a crate::device::DeviceClient>,
}

impl AgentManager {
    /// Leaders waiting for a worker right now (the task queue lets only
    /// their workers run meanwhile).
    pub fn delegating_leaders(&self) -> Vec<String> {
        super::lock(&self.delegating).iter().cloned().collect()
    }

    async fn place_tool(&self, place: &Place<'_>, call: &db::ToolCall, cancel: &CancellationToken) -> ToolOutput {
        run_tool(place.ctx, place.device, &self.knowledge, call, cancel, "").await
    }

    fn emit_delegation(&self, d: &Delegation) {
        self.emit(&d.leader_id, Event::Delegation { delegation: Box::new(d.clone()) });
    }

    async fn reload(&self, id: &str) -> Option<Delegation> {
        let id = id.to_string();
        self.db.call(move |c| get(c, &id)).await.ok().flatten()
    }

    async fn update_and_emit(&self, id: &str, status: &str) {
        let (i, st) = (id.to_string(), status.to_string());
        let _ = self.db.call(move |c| set_status(c, &i, &st)).await;
        if let Some(d) = self.reload(id).await {
            self.emit_delegation(&d);
        }
    }

    /// The report tool: saves a worker's structured result.
    pub(super) async fn report_call(&self, session: &Session, call: &db::ToolCall) -> ToolOutput {
        let report = match parse_report(&call.arguments) {
            Ok(r) => r,
            Err(e) => return err(format!("error: {e}. Call report again with all fields.")),
        };
        let (sid, json) = (session.id.clone(), serde_json::to_string(&report).unwrap_or_default());
        let saved = self
            .db
            .call(move |c| {
                // Only this round's: earlier rounds keep their own reports.
                Ok(c.execute(
                    "UPDATE delegations SET report = ?1 WHERE id = (SELECT id FROM delegations WHERE worker_id = ?2 ORDER BY created_at DESC, rowid DESC LIMIT 1)",
                    params![json, sid],
                )?)
            })
            .await;
        match saved {
            Ok(n) if n > 0 => ToolOutput {
                content: "Saved. Relay now checks your work. Finish with one short line.".into(),
                is_error: false,
            },
            Ok(_) => err("error: this chat isn't a worker of a task leader, so there's nothing to report to"),
            Err(e) => err(format!("error: could not save the report: {e:#}")),
        }
    }

    /// The plan tool: shows every step up front, before any worker starts.
    pub(super) async fn plan_call(&self, session: &Session, call: &db::ToolCall) -> ToolOutput {
        if session.kind != KIND_LEADER {
            return err("error: only a project's task leader can plan steps");
        }
        let plan: Plan = match serde_json::from_str(if call.arguments.trim().is_empty() { "{}" } else { &call.arguments }) {
            Ok(p) => p,
            Err(e) => return err(format!("Plan rejected: it doesn't match the plan tool's fields ({e}). Call plan again with steps.")),
        };
        let lid = session.id.clone();
        let started = match self.db.call(move |c| started_since_last_prompt(c, &lid)).await {
            Ok(n) => n,
            Err(e) => return err(format!("error: {e:#}")),
        };
        let problems = validate_plan(&plan, MAX_DELEGATIONS.saturating_sub(started));
        if !problems.is_empty() {
            return err(format!("Plan rejected. Fix these and call plan again:\n- {}", problems.join("\n- ")));
        }
        let (lid, steps) = (session.id.clone(), plan.steps.clone());
        let saved = self
            .db
            .call(move |c| {
                save_plan(c, &lid, &steps)?;
                list(c, &lid)
            })
            .await;
        let all = match saved {
            Ok(all) => all,
            Err(e) => return err(format!("error: could not save the plan: {e:#}")),
        };
        let planned: Vec<&Delegation> = latest_rounds(&all).into_iter().filter(|d| d.status == "planned").collect();
        for d in &planned {
            self.emit_delegation(d);
        }
        tracing::info!(leader = %session.id, steps = planned.len(), "planned");
        let first = planned.first().map(|d| d.step).unwrap_or(1);
        let result = json!({
            "planned": planned.iter().map(|d| json!({"step": d.step, "goal": d.brief.goal})).collect::<Vec<_>>(),
            "next": format!("The user can see these steps now. Delegate step {first} next, then the rest in order: each delegate call takes the next planned step."),
        });
        ToolOutput {
            content: serde_json::to_string_pretty(&result).unwrap_or_default(),
            is_error: false,
        }
    }

    /// The leader stopped (or failed) before reaching its planned steps.
    pub(super) async fn drop_plan(&self, leader_id: &str, why: &str) {
        let (lid, w) = (leader_id.to_string(), why.to_string());
        let lid2 = lid.clone();
        match self.db.call(move |c| drop_plan(c, &lid, &w)).await {
            Ok(0) => {}
            Ok(_) => {
                if let Ok(all) = self.db.call(move |c| list(c, &lid2)).await {
                    for d in all.iter().filter(|d| d.status == "stopped" && d.worker_id.is_none()) {
                        self.emit_delegation(d);
                    }
                }
            }
            Err(e) => tracing::error!(leader = %leader_id, "could not drop the plan: {e:#}"),
        }
    }

    /// The delegate tool: checks the brief, runs a worker through the task
    /// queue, checks its result and reviews it, and returns the outcome.
    pub(super) async fn delegate_call(
        &self,
        session: &Session,
        project: &Project,
        call: &db::ToolCall,
        place: Place<'_>,
        allow_all: bool,
        cancel: &CancellationToken,
    ) -> ToolOutput {
        if session.kind != KIND_LEADER {
            return err("error: only a project's task leader can delegate");
        }
        let brief: Brief = match serde_json::from_str(if call.arguments.trim().is_empty() { "{}" } else { &call.arguments }) {
            Ok(b) => b,
            Err(e) => {
                return err(format!(
                    "Brief rejected: it doesn't match the delegate tool's fields ({e}). Call delegate again with goal, files, user_words, constraints and done_when."
                ));
            }
        };
        let lid = session.id.clone();
        let (users, started, has_plan) = match self
            .db
            .call(move |c| {
                let users: Vec<String> = db::all_messages(c, &lid)?
                    .into_iter()
                    .filter(|m| m.role == "user")
                    .map(|m| m.content)
                    .collect();
                Ok((users, started_since_last_prompt(c, &lid)?, planned_since_last_prompt(c, &lid)?))
            })
            .await
        {
            Ok(x) => x,
            Err(e) => return err(format!("error: {e:#}")),
        };
        if started >= MAX_DELEGATIONS {
            return err(format!(
                "Stop: you've started {MAX_DELEGATIONS} workers for this message, the limit. Don't delegate again. Tell the user what passed, what didn't, and what you'd do next."
            ));
        }
        let mut problems = validate(&brief, &users);
        // The files must be real: the worker gets their contents.
        let mut files = Vec::new();
        let mut budget = BRIEF_FILE_BUDGET;
        if problems.is_empty() {
            for f in &brief.files {
                let out = self.place_tool(&place, &tool_call("read_file", json!({"path": f, "raw": true})), cancel).await;
                if out.is_error {
                    problems.push(format!(
                        "files: can't read \"{f}\" ({}). List only files that exist; the worker can create new ones.",
                        clip(&out.content, 120)
                    ));
                    continue;
                }
                let n = out.content.chars().count();
                let text = (n <= FILE_CHARS && n <= budget).then(|| {
                    budget -= n;
                    out.content
                });
                files.push(BriefFile { path: f.clone(), text });
            }
        }
        if !problems.is_empty() {
            return err(format!(
                "Brief rejected. Fix these and call delegate again:\n- {}",
                problems.join("\n- ")
            ));
        }

        // Edits to earlier work go back to the worker chat that did it.
        let lid = session.id.clone();
        let earlier = self.db.call(move |c| list(c, &lid)).await.unwrap_or_default();
        let reuse = match route(&brief, &earlier) {
            Ok(None) => None,
            Ok(Some(n)) => match latest_rounds(&earlier).into_iter().find(|d| d.step == n) {
                Some(d) if isactive(&d.status) => {
                    return err(format!("Brief rejected: step {n} is still running. Wait for its result."));
                }
                Some(d) => d.worker_id.clone().map(|w| (n, w)),
                None => None,
            },
            Err(why) => return err(format!("Brief rejected. Fix this and call delegate again:\n- {why}")),
        };
        // New work comes from a plan the user can see first. Carrying on an
        // earlier step's chat doesn't need one.
        if reuse.is_none() && !has_plan {
            return err(format!(
                "Plan first: call {PLAN_TOOL} with every step of this request, in order, one short goal each, so the user sees them all before any worker starts. Then delegate them one at a time."
            ));
        }
        let fills = if reuse.is_none() { planned_target(&brief, &earlier).map(|d| d.id.clone()) } else { None };

        // A worker chat in the same project, queued like any background task.
        let conf = self.cfg.get();
        let notify_on = conf.agent.tools.enabled(crate::notify::TOOL_NAME);
        // A step's chat may have been tidied away (deleted): a fresh worker
        // then gets the brief as new work.
        let prompt_again = worker_prompt_for(&brief, &files, notify_on, true);
        let prompt_new = worker_prompt_for(&brief, &files, notify_on, false);
        let id = fills.clone().unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let (pid, lid, did) = (project.id.clone(), session.id.clone(), id.clone());
        let title = worker_title(&brief.goal);
        let brief_json = serde_json::to_string(&brief).unwrap_or_default();
        let reuse_id = reuse.as_ref().map(|(_, w)| w.clone());
        let created = self
            .db
            .call(move |c| {
                let (w, prompt) = match reuse_id.as_deref().map(|w| db::get_session(c, w)).transpose()?.flatten() {
                    Some(w) => {
                        db::set_session_archived(c, &w.id, false)?;
                        (w, prompt_again)
                    }
                    None => (db::create_session_kind(c, &pid, &title, false, KIND_WORKER)?, prompt_new),
                };
                let title = w.title.clone();
                let item = crate::tasks::enqueue(
                    c,
                    &crate::tasks::NewItem {
                        leader_id: Some(lid.clone()),
                        project_id: pid,
                        session_id: Some(w.id.clone()),
                        schedule_id: None,
                        follow_up: false,
                        allow_all,
                        name: title,
                        prompt,
                    },
                )?;
                let now = db::now();
                if fills.is_some() {
                    c.execute(
                        "UPDATE delegations SET worker_id = ?2, queue_id = ?3, brief = ?4, status = 'queued', started_at = ?5 WHERE id = ?1",
                        params![did, w.id, item.id, brief_json, now],
                    )?;
                } else {
                    c.execute(
                        "INSERT INTO delegations (id, leader_id, worker_id, queue_id, brief, status, created_at, started_at) VALUES (?1, ?2, ?3, ?4, ?5, 'queued', ?6, ?6)",
                        params![did, lid, w.id, item.id, brief_json, now],
                    )?;
                }
                Ok((w.id, item.id))
            })
            .await;
        let (worker_id, queue_id) = match created {
            Ok(x) => x,
            Err(e) => return err(format!("error: could not start a worker: {e:#}")),
        };
        if let Some(d) = self.reload(&id).await {
            self.emit_delegation(&d);
        }
        tracing::info!(leader = %session.id, worker = %worker_id, again = reuse.is_some(), "delegated");

        // Wait for it while the queue runs it (the leader sits idle, so the
        // GPU still does one thing at a time).
        super::lock(&self.delegating).insert(session.id.clone());
        self.queue_poke.notify_one();
        let outcome = self.wait_for_worker(&id, &queue_id, &worker_id, cancel).await;
        super::lock(&self.delegating).remove(&session.id);
        self.queue_poke.notify_one();
        let (queue_status, queue_error) = match outcome {
            Some(x) => x,
            None => {
                self.finish(&id, "stopped", None, None, Some("the task leader was stopped")).await;
                return err("cancelled by user while the worker ran");
            }
        };

        // Relay's own checks, then a fresh review.
        self.update_and_emit(&id, "checking").await;
        let mut checks = Vec::new();
        for c in &brief.done_when {
            let call = match c.kind.as_str() {
                "file_exists" | "file_contains" => tool_call("read_file", json!({"path": c.path, "raw": true})),
                _ => tool_call("run_command", json!({"command": c.command})),
            };
            let out = self.place_tool(&place, &call, cancel).await;
            checks.push(judge(c, &out));
        }
        let report = self.reload(&id).await.and_then(|d| d.report);
        let worker_ok = queue_status == "done";
        let all_checks = checks.iter().all(|c| c.passed);
        let i = id.clone();
        let cj = serde_json::to_string(&checks).unwrap_or_default();
        let _ = self
            .db
            .call(move |c| Ok(c.execute("UPDATE delegations SET checks = ?1 WHERE id = ?2", params![cj, i])?))
            .await;

        let verdict = if worker_ok && !cancel.is_cancelled() {
            self.update_and_emit(&id, "verifying").await;
            let mut shown = Vec::new();
            for f in report.iter().flat_map(|r| r.changed_files.iter()).take(VERIFY_FILES) {
                let out = self.place_tool(&place, &tool_call("read_file", json!({"path": f, "raw": true})), cancel).await;
                if !out.is_error {
                    shown.push((f.clone(), clip(&out.content, VERIFY_FILE_CHARS)));
                }
            }
            Some(self.verify(&conf, &brief, report.as_ref(), &checks, &shown, cancel).await)
        } else {
            None
        };

        let reported_done = report.as_ref().is_some_and(|r| r.status == "done");
        let passed = worker_ok
            && reported_done
            && all_checks
            && verdict.as_ref().is_some_and(|v| v.verdict == "pass");
        let error = if !worker_ok {
            Some(match queue_error {
                Some(e) => format!("the worker ended with {queue_status}: {e}"),
                None => format!("the worker ended with {queue_status}"),
            })
        } else {
            None
        };
        self.finish(
            &id,
            if passed { "passed" } else { "failed" },
            Some(&checks),
            verdict.as_ref(),
            error.as_deref(),
        )
        .await;

        // A short, structured result keeps the leader's chat small.
        let mut problems = Vec::new();
        if let Some(e) = &error {
            problems.push(e.clone());
        }
        match &report {
            None if worker_ok => problems.push("the worker didn't call report".into()),
            Some(r) if r.status != "done" => problems.push(format!("the worker reported {}", r.status)),
            _ => {}
        }
        for c in checks.iter().filter(|c| !c.passed) {
            problems.push(format!("check failed: {}{}", c.check, if c.detail.is_empty() { String::new() } else { format!(" ({})", c.detail) }));
        }
        if let Some(v) = verdict.as_ref().filter(|v| v.verdict != "pass") {
            problems.push(format!("review {}: {}", v.verdict, v.reason));
        }
        let numbered = self.reload(&id).await;
        let lid = session.id.clone();
        let after = self.db.call(move |c| list(c, &lid)).await.unwrap_or_default();
        let up_next = latest_rounds(&after)
            .into_iter()
            .find(|d| d.status == "planned")
            .map(|d| json!({"step": d.step, "goal": d.brief.goal}));
        let next = match (passed, &up_next) {
            (true, Some(_)) => "This step is done and checked. Delegate the planned step in next_planned now.",
            (true, None) => "This step is done and checked. Every planned step has run: answer the user.",
            (false, _) => "This step is NOT done. Read the problems, then try again with a smaller or clearer brief and continue_step set to this step's number (don't resend the same brief), or ask the user if it needs their decision. If the plan no longer fits, call plan again with the steps still to do.",
        };
        let result = json!({
            "step": numbered.as_ref().map(|d| d.step),
            "round": numbered.as_ref().map(|d| d.round),
            "result": if passed { "passed" } else { "failed" },
            "worker_chat": worker_title(&brief.goal),
            "checks": checks.iter().map(|c| json!({"check": c.check, "passed": c.passed})).collect::<Vec<_>>(),
            "review": verdict.as_ref().map(|v| json!({"verdict": v.verdict, "reason": v.reason})),
            "report": report.as_ref().map(|r| json!({"status": r.status, "summary": r.summary, "changed_files": r.changed_files, "uncertain": r.uncertain})),
            "problems": problems,
            "next_planned": up_next,
            "next": next,
        });
        ToolOutput {
            content: serde_json::to_string_pretty(&result).unwrap_or_default(),
            // A failed step isn't a tool error: the leader should read it.
            is_error: false,
        }
    }

    /// Waits until the worker's queue item is finished. None when the
    /// leader is stopped (the worker is stopped or taken out of the line).
    async fn wait_for_worker(
        &self,
        id: &str,
        queue_id: &str,
        worker_id: &str,
        cancel: &CancellationToken,
    ) -> Option<(String, Option<String>)> {
        let mut shown_running = false;
        loop {
            let qid = queue_id.to_string();
            let item = self.db.call(move |c| crate::tasks::get_queue_item(c, &qid)).await.ok().flatten();
            match item {
                None => return Some(("stopped".into(), Some("it was taken out of the task list".into()))),
                Some(it) if it.status == "running" && !shown_running => {
                    shown_running = true;
                    self.update_and_emit(id, "running").await;
                }
                Some(it) if it.status != "queued" && it.status != "running" => {
                    return Some((it.status, it.error));
                }
                _ => {}
            }
            tokio::select! {
                _ = cancel.cancelled() => {
                    if self.is_running(worker_id) {
                        self.stop_worker(worker_id);
                    }
                    let qid = queue_id.to_string();
                    let _ = self
                        .db
                        .call(move |c| Ok(c.execute("DELETE FROM queue WHERE id = ?1 AND status = 'queued'", [qid])?))
                        .await;
                    return None;
                }
                _ = tokio::time::sleep(Duration::from_millis(500)) => {}
            }
        }
    }

    /// Once a leader has answered, puts away the chats of its passed steps
    /// as the settings say (archive or delete), so a project doesn't fill
    /// up with worker chats.
    pub(super) async fn tidy_workers(&self, leader_id: &str) {
        let mode = self.cfg.get().agent.finished_workers;
        if mode == crate::config::WorkerCleanup::Keep {
            return;
        }
        let lid = leader_id.to_string();
        let done = self
            .db
            .call(move |c| finished_workers(c, &lid))
            .await;
        let ids = match done {
            Ok(ids) => ids,
            Err(e) => {
                tracing::error!(leader = %leader_id, "could not list finished workers: {e:#}");
                return;
            }
        };
        for id in ids {
            if self.is_running(&id) {
                continue;
            }
            let w = id.clone();
            let res = self
                .db
                .call(move |c| match mode {
                    crate::config::WorkerCleanup::Delete => db::delete_session(c, &w),
                    _ => db::set_session_archived(c, &w, true),
                })
                .await;
            match res {
                Ok(_) => {
                    if mode == crate::config::WorkerCleanup::Delete {
                        self.forget(&id);
                    }
                    tracing::info!(leader = %leader_id, worker = %id, ?mode, "tidied a finished worker chat");
                }
                Err(e) => tracing::error!(worker = %id, "could not tidy a worker chat: {e:#}"),
            }
        }
    }

    fn stop_worker(&self, worker_id: &str) {
        if let Some(t) = super::lock(&self.running).get(worker_id) {
            t.cancel.cancel();
        }
    }

    async fn finish(
        &self,
        id: &str,
        status: &str,
        checks: Option<&[CheckResult]>,
        verdict: Option<&Verdict>,
        error: Option<&str>,
    ) {
        let (i, st) = (id.to_string(), status.to_string());
        let cj = checks.map(|c| serde_json::to_string(c).unwrap_or_default());
        let vj = verdict.map(|v| serde_json::to_string(v).unwrap_or_default());
        let e = error.map(str::to_string);
        let _ = self
            .db
            .call(move |c| {
                Ok(c.execute(
                    "UPDATE delegations SET status = ?1, checks = COALESCE(?2, checks), verdict = ?3, error = ?4, finished_at = ?5 WHERE id = ?6",
                    params![st, cj, vj, e, db::now(), i],
                )?)
            })
            .await;
        if let Some(d) = self.reload(id).await {
            self.emit_delegation(&d);
        }
    }

    async fn verify(
        &self,
        conf: &crate::config::Config,
        brief: &Brief,
        report: Option<&Report>,
        checks: &[CheckResult],
        files: &[(String, String)],
        cancel: &CancellationToken,
    ) -> Verdict {
        let body = verify_request(&conf.llama.model_name, brief, report, checks, files);
        let url = format!("{}/v1/chat/completions", self.model.base_url());
        let ask = async {
            let res = self.http.post(&url).json(&body).timeout(VERIFY_TIMEOUT).send().await?;
            let v: Value = res.error_for_status()?.json().await?;
            Ok::<_, anyhow::Error>(v["choices"][0]["message"]["content"].as_str().unwrap_or("").to_string())
        };
        let raw = tokio::select! {
            r = ask => r,
            _ = cancel.cancelled() => Err(anyhow::anyhow!("stopped")),
        };
        match raw {
            Ok(text) => parse_verdict(&text).unwrap_or(Verdict {
                verdict: "unverified".into(),
                reason: "the review's answer couldn't be read".into(),
            }),
            Err(e) => Verdict {
                verdict: "unverified".into(),
                reason: clip(&format!("the review couldn't run: {e:#}"), 200),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn brief() -> Brief {
        Brief {
            goal: "Add a --verbose flag to cli.py that prints each file name as it is processed.".into(),
            files: vec!["cli.py".into()],
            user_words: vec!["can you add a verbose flag that prints each file".into()],
            constraints: vec!["Keep the default output unchanged.".into()],
            done_when: vec![
                Check { kind: "command_output_contains".into(), path: String::new(), text: "a.txt".into(), command: "python cli.py --verbose".into() },
                Check { kind: "file_contains".into(), path: "cli.py".into(), text: "--verbose".into(), command: String::new() },
            ],
            continue_step: None,
        }
    }

    fn users() -> Vec<String> {
        vec!["Hi! Can you add a verbose flag that prints each file, please?".into()]
    }

    #[test]
    fn a_good_brief_passes() {
        assert_eq!(validate(&brief(), &users()), Vec::<String>::new());
    }

    #[test]
    fn realistic_long_briefs_pass() {
        // The kind of brief a local model writes: file names, versions,
        // generics and "e.g." in a goal that is long but still one outcome.
        let users = vec![
            "The settings page should remember the last tab I had open. Right now it always jumps back to General, which is annoying when I'm tweaking the model options over and over.".to_string(),
        ];
        let b = Brief {
            goal: "In mobile/src/app/settings.tsx, remember the last opened tab (e.g. Models) with saveFlag('relay.settingsTab') from lib/storage.ts and restore it on mount, falling back to General when nothing is stored. Keep the Vec<String> of tab ids in server/src/config.rs unchanged; this targets v1.0.21 only.".into(),
            files: vec!["mobile/src/app/settings.tsx".into(), "mobile/src/lib/storage.ts".into()],
            user_words: vec![
                "The settings page should remember the last tab I had open.".into(),
                "it always jumps back to General… when I'm tweaking the model options".into(),
            ],
            constraints: vec![
                "Do not add a TODO comment or new dependency; use the existing loadFlag and saveFlag helpers in mobile/src/lib/storage.ts, and wrap both calls so a storage error falls back to the General tab instead of crashing the screen.".into(),
            ],
            done_when: vec![Check {
                kind: "file_contains".into(),
                path: "mobile/src/app/settings.tsx".into(),
                text: "relay.settingsTab".into(),
                command: String::new(),
            }],
            continue_step: None,
        };
        assert_eq!(validate(&b, &users), Vec::<String>::new());
    }

    #[test]
    fn cut_quotes_must_still_be_the_users_words_in_order() {
        let mut b = brief();
        b.user_words = vec!["Can you add ... prints each file".into()];
        assert_eq!(validate(&b, &users()), Vec::<String>::new());
        b.user_words = vec!["prints each file ... Can you add".into()];
        assert!(validate(&b, &users()).iter().any(|x| x.contains("isn't in the user's messages")));
        b.user_words = vec!["Can you add ... a red button".into()];
        assert!(validate(&b, &users()).iter().any(|x| x.contains("isn't in the user's messages")));
    }

    #[test]
    fn dots_inside_names_are_not_sentences() {
        assert_eq!(sentences("Rename cli.py to main.py and bump v1.0.21 in Cargo.toml."), 1);
        assert_eq!(sentences("Use a helper, e.g. normalize() in leader.rs, for this. Keep tests green."), 2);
        assert_eq!(sentences("Fix it. Now. Please do it now. And then this one too."), 2);
    }

    #[test]
    fn over_long_goals_say_the_limit() {
        let mut b = brief();
        b.goal = "Add a verbose flag that prints names ".repeat(20);
        let p = validate(&b, &users());
        assert!(p.iter().any(|x| x.contains("the limit is 600")), "{p:?}");
    }

    #[test]
    fn quotes_must_be_the_users_words() {
        let mut b = brief();
        b.user_words = vec!["the user wants a flag for verbose output".into()];
        let p = validate(&b, &users());
        assert!(p.iter().any(|x| x.contains("isn't in the user's messages")), "{p:?}");
        b.user_words = vec![];
        assert!(validate(&b, &users()).iter().any(|x| x.starts_with("user_words")));
    }

    #[test]
    fn vague_or_large_goals_are_rejected() {
        let mut b = brief();
        b.goal = "Do it as discussed above.".into();
        let p = validate(&b, &users());
        assert!(p.iter().any(|x| x.contains("as discussed")), "{p:?}");
        b.goal = "Fix it".into();
        assert!(validate(&b, &users()).iter().any(|x| x.contains("too short")));
        b.goal = "Add the flag to the parser. Then print each file name. Then update the README with docs.".into();
        assert!(validate(&b, &users()).is_empty(), "three sentences are fine");
        b.goal = "Add the flag to the parser. Then print each file name. Then update the README with docs. Then bump the version number.".into();
        assert!(validate(&b, &users()).iter().any(|x| x.contains("4 sentences")));
        // "todo" only as a word, not inside "todos.py".
        b.goal = "Add a --verbose flag to todos.py that prints each file name.".into();
        assert!(validate(&b, &users()).is_empty());
    }

    #[test]
    fn checks_need_their_fields_and_safe_paths() {
        let mut b = brief();
        b.done_when = vec![];
        assert!(validate(&b, &users()).iter().any(|x| x.starts_with("done_when")));
        b.done_when = vec![
            Check { kind: "file_contains".into(), path: "a.py".into(), text: String::new(), command: String::new() },
            Check { kind: "file_exists".into(), path: "../secret".into(), text: String::new(), command: String::new() },
            Check { kind: "command_succeeds".into(), path: String::new(), text: String::new(), command: "shutdown /s".into() },
            Check { kind: "looks_good".into(), path: String::new(), text: String::new(), command: String::new() },
        ];
        let p = validate(&b, &users());
        assert_eq!(p.len(), 4, "{p:?}");
        b.done_when = brief().done_when;
        b.files = vec!["C:\\Windows\\win.ini".into(), "/etc/passwd".into()];
        assert_eq!(validate(&b, &users()).len(), 2);
    }

    #[test]
    fn worker_prompt_carries_real_words_and_files() {
        let files = vec![
            BriefFile { path: "cli.py".into(), text: Some("print('hi')\n".into()) },
            BriefFile { path: "big.py".into(), text: None },
        ];
        let p = worker_prompt(&brief(), &files, true);
        assert!(p.contains("> can you add a verbose flag that prints each file"));
        assert!(p.contains("### cli.py\n```\nprint('hi')\n```"));
        assert!(p.contains("Too long to include"));
        assert!(p.contains("the output of `python cli.py --verbose` contains \"a.txt\""));
        assert!(p.contains("notify"));
        assert!(worker_prompt(&brief(), &files, false).contains("status blocked"));
    }

    #[test]
    fn judges_checks() {
        let ok = |s: &str| ToolOutput { content: s.into(), is_error: false };
        let bad = |s: &str| ToolOutput { content: s.into(), is_error: true };
        let b = brief();
        let run = "exit_code: 0\n--- stdout ---\nreading a.txt\n--- stderr ---\n";
        assert!(judge(&b.done_when[0], &ok(run)).passed);
        assert!(!judge(&b.done_when[0], &ok("exit_code: 0\n--- stdout ---\nnothing\n--- stderr ---\n")).passed);
        assert!(judge(&b.done_when[1], &ok("parser.add_argument('--verbose')")).passed);
        assert!(!judge(&b.done_when[1], &bad("error: no such file")).passed);
        let cmd = Check { kind: "command_succeeds".into(), path: String::new(), text: String::new(), command: "pytest".into() };
        let r = judge(&cmd, &bad("exit_code: 1\n--- stdout ---\n1 failed\n--- stderr ---\nAssertionError"));
        assert!(!r.passed && r.detail.contains("AssertionError"), "{r:?}");
    }

    #[test]
    fn reads_verdicts_and_reports() {
        assert_eq!(parse_verdict("{\"verdict\":\"pass\",\"reason\":\"ok\"}").unwrap().verdict, "pass");
        assert_eq!(parse_verdict("```json\n{\"verdict\": \"FAIL\", \"reason\": \"no flag\"}\n```").unwrap().verdict, "fail");
        assert!(parse_verdict("looks fine to me").is_none());
        assert!(parse_verdict("{\"verdict\":\"maybe\"}").is_none());
        assert!(parse_report("{\"status\":\"done\",\"changed_files\":[\"a\"],\"summary\":\"did it\",\"uncertain\":[]}").is_ok());
        assert!(parse_report("{\"status\":\"great\",\"summary\":\"x\"}").is_err());
        assert!(parse_report("{\"status\":\"done\",\"summary\":\"\"}").is_err());
    }

    fn done(worker: &str, goal: &str, changed: &[&str]) -> Delegation {
        let mut b = brief();
        b.goal = goal.into();
        b.files = vec![];
        b.done_when = vec![];
        Delegation {
            id: uuid::Uuid::new_v4().to_string(),
            leader_id: "L".into(),
            worker_id: Some(worker.into()),
            worker_title: None,
            brief: b,
            status: "passed".into(),
            report: Some(Report {
                status: "done".into(),
                changed_files: changed.iter().map(|s| s.to_string()).collect(),
                summary: "ok".into(),
                uncertain: vec![],
            }),
            checks: vec![],
            verdict: None,
            error: None,
            created_at: String::new(),
            started_at: None,
            finished_at: None,
            planned: false,
            step: 0,
            round: 0,
        }
    }

    fn mem() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT);
             CREATE TABLE messages (session_id TEXT, role TEXT, content TEXT, created_at TEXT);
             INSERT INTO sessions VALUES ('L', 'Task leader'), ('W1', 'Worker one');",
        )
        .unwrap();
        ensure_schema(&c).unwrap();
        // Run twice: the added columns must not be added again.
        ensure_schema(&c).unwrap();
        c
    }

    fn statuses(all: &[Delegation]) -> Vec<(usize, String, String)> {
        all.iter().map(|d| (d.step, d.status.clone(), d.brief.goal.clone())).collect()
    }

    #[test]
    fn plans_are_checked() {
        let good = Plan { steps: vec!["Add a --verbose flag to cli.py".into(), "Document the flag in README.md".into()] };
        assert!(validate_plan(&good, MAX_DELEGATIONS).is_empty());
        assert_eq!(validate_plan(&Plan { steps: vec![] }, MAX_DELEGATIONS).len(), 1);
        let short = Plan { steps: vec!["fix".into()] };
        assert!(validate_plan(&short, MAX_DELEGATIONS)[0].contains("too short"));
        let vague = Plan { steps: vec!["Do the same as before for the tests".into()] };
        assert!(validate_plan(&vague, MAX_DELEGATIONS)[0].contains("vague"));
        let many = Plan { steps: (0..13).map(|i| format!("Write the test file number {i}")).collect() };
        assert!(validate_plan(&many, MAX_DELEGATIONS)[0].contains("the limit is 12"));
        assert!(validate_plan(&good, 1)[0].contains("only 1 more"));
    }

    #[test]
    fn the_current_ask_is_the_one_the_latest_steps_answer() {
        let c = mem();
        assert_eq!(current_ask(&c, "L").unwrap(), "");
        c.execute("INSERT INTO messages VALUES ('L', 'user', 'first', '2026-01-01T00:00:00Z')", []).unwrap();
        save_plan(&c, "L", &["Add a --verbose flag to cli.py".into()]).unwrap();
        c.execute("UPDATE delegations SET created_at = '2026-01-01T00:00:05Z'", []).unwrap();
        assert_eq!(current_ask(&c, "L").unwrap(), "2026-01-01T00:00:00Z");
        // A message with no work after it keeps showing the steps it follows.
        c.execute("INSERT INTO messages VALUES ('L', 'user', 'thanks', '2026-01-01T00:10:00Z')", []).unwrap();
        assert_eq!(current_ask(&c, "L").unwrap(), "2026-01-01T00:00:00Z");
        // Work after it makes it the current ask.
        c.execute("UPDATE delegations SET status = 'running', started_at = '2026-01-01T00:10:03Z'", []).unwrap();
        assert_eq!(current_ask(&c, "L").unwrap(), "2026-01-01T00:10:00Z");
    }

    #[test]
    fn a_plan_lists_every_step_before_any_worker() {
        let c = mem();
        c.execute("INSERT INTO messages VALUES ('L', 'user', 'do it', '2026-01-01T00:00:00Z')", []).unwrap();
        assert!(!planned_since_last_prompt(&c, "L").unwrap());
        save_plan(&c, "L", &["Add a --verbose flag to cli.py".into(), "Document the flag in README.md".into(), "Add a test for the verbose flag".into()]).unwrap();
        assert!(planned_since_last_prompt(&c, "L").unwrap());
        let all = list(&c, "L").unwrap();
        assert_eq!(
            statuses(&all),
            vec![
                (1, "planned".into(), "Add a --verbose flag to cli.py".into()),
                (2, "planned".into(), "Document the flag in README.md".into()),
                (3, "planned".into(), "Add a test for the verbose flag".into()),
            ]
        );
        assert!(all.iter().all(|d| d.planned && d.worker_id.is_none() && d.started_at.is_none()));
        // Planned steps aren't workers yet: they don't count to the limit.
        assert_eq!(started_since_last_prompt(&c, "L").unwrap(), 0);
        assert!(steps_summary(&all).contains("Step 2 (planned): Document the flag"));

        // New work takes the first planned step; continue_step can name another.
        let mut b = brief();
        assert_eq!(planned_target(&b, &all).map(|d| d.step), Some(1));
        b.continue_step = Some(3);
        assert_eq!(planned_target(&b, &all).map(|d| d.step), Some(3));

        // Step 1 starts: same row, same place in the list.
        let id = all[0].id.clone();
        c.execute(
            "UPDATE delegations SET worker_id = 'W1', status = 'passed', started_at = '2026-01-01T00:01:00Z' WHERE id = ?1",
            [&id],
        )
        .unwrap();
        assert_eq!(started_since_last_prompt(&c, "L").unwrap(), 1);
        let all = list(&c, "L").unwrap();
        assert_eq!(all[0].worker_title.as_deref(), Some("Worker one"));
        b.continue_step = None;
        assert_eq!(planned_target(&b, &all).map(|d| d.step), Some(2));

        // A new plan replaces only the steps not started yet.
        save_plan(&c, "L", &["Write the README section on flags".into()]).unwrap();
        let all = list(&c, "L").unwrap();
        assert_eq!(
            statuses(&all),
            vec![(1, "passed".into(), "Add a --verbose flag to cli.py".into()), (2, "planned".into(), "Write the README section on flags".into())]
        );

        // Stopping drops what's left.
        assert_eq!(drop_plan(&c, "L", "the task leader was stopped").unwrap(), 1);
        let all = list(&c, "L").unwrap();
        assert_eq!(all[1].status, "stopped");
        assert_eq!(all[1].error.as_deref(), Some("the task leader was stopped"));
        assert!(planned_target(&b, &all).is_none());
    }

    #[test]
    fn edits_go_back_to_the_step_that_did_the_work() {
        let mut all = vec![
            done("w1", "Add the parser", &["cli.py"]),
            done("w2", "Write the README", &["README.md"]),
            done("w1", "Fix the parser", &["cli.py", "tests/test_cli.py"]),
        ];
        number(&mut all);
        assert_eq!(all.iter().map(|d| (d.step, d.round)).collect::<Vec<_>>(), vec![(1, 1), (2, 1), (1, 2)]);
        assert_eq!(latest_rounds(&all).len(), 2);

        // Touching cli.py without saying which step: sent back, pointing at step 1.
        let b = brief();
        let why = route(&b, &all).unwrap_err();
        assert!(why.contains("step 1") && why.contains("cli.py"), "{why}");
        // Carry on in step 1's chat, or start fresh on purpose.
        let mut b = brief();
        b.continue_step = Some(1);
        assert_eq!(route(&b, &all), Ok(Some(1)));
        b.continue_step = Some(0);
        assert_eq!(route(&b, &all), Ok(None));
        b.continue_step = Some(7);
        assert!(route(&b, &all).unwrap_err().contains("1 to 2"));
        // New files: a new step.
        let mut b = brief();
        b.files = vec!["other.py".into()];
        b.done_when.retain(|c| c.path.is_empty());
        assert_eq!(route(&b, &all), Ok(None));
        // Paths match loosely (case, slashes, ./).
        let mut b = brief();
        b.files = vec!["./Tests\\test_cli.py".into()];
        b.done_when.clear();
        assert!(route(&b, &all).is_err());

        let summary = steps_summary(&all);
        assert!(summary.contains("- Step 1 (passed, 2 rounds): Fix the parser | files: cli.py, tests/test_cli.py"), "{summary}");
        assert!(summary.contains("- Step 2 (passed): Write the README | files: readme.md"), "{summary}");
        assert!(steps_summary(&[]).is_empty());
    }

    #[test]
    fn approval_only_for_command_checks() {
        use crate::config::ApprovalMode;
        let with_cmd = serde_json::to_string(&brief()).unwrap();
        let mut b = brief();
        b.done_when.remove(0);
        let files_only = serde_json::to_string(&b).unwrap();
        assert!(needs_approval(ApprovalMode::Commands, &with_cmd));
        assert!(!needs_approval(ApprovalMode::Commands, &files_only));
        assert!(!needs_approval(ApprovalMode::Never, &with_cmd));
    }

    #[test]
    fn verify_request_is_small_and_constrained() {
        let checks = vec![CheckResult { check: "x".into(), passed: true, detail: String::new() }];
        let body = verify_request("m", &brief(), None, &checks, &[("cli.py".into(), "code".into())]);
        assert_eq!(body["response_format"]["type"], "json_schema");
        assert_eq!(body["stream"], false);
        let user = body["messages"][1]["content"].as_str().unwrap();
        assert!(user.contains("> can you add a verbose flag"));
        assert!(user.contains("### cli.py"));
        assert!(user.contains("didn't report"));
    }
}
