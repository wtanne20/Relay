//! The agent's `notify` tool: notifications the agent writes itself, on
//! top of the ones Relay sends when a chat finishes.
//!
//! - **update**: how a long task is going, optionally with a progress
//!   percentage. A chat's updates replace each other on the phone.
//! - **question**: asks the user something, with up to three quick replies
//!   (and room to type an answer). The agent waits for the answer, which
//!   comes back as the tool's result.
//! - **done**: what the task did, sent when it ends in place of Relay's own
//!   "Done" notification.
//!
//! Like Relay's other notices these stay on the PC (the phone checks in
//! for them); only the title and status go through a
//! push service.

use std::time::Duration;

use anyhow::{Result, bail};
use serde::Serialize;
use serde_json::{Value, json};

pub const TOOL_NAME: &str = "notify";

/// At most this many quick replies (Android shows three buttons).
pub const MAX_REPLIES: usize = 3;
pub const MAX_REPLY_CHARS: usize = 30;
pub const MAX_TITLE_CHARS: usize = 60;
pub const MAX_MESSAGE_CHARS: usize = 300;
/// How long a question waits for an answer when the agent doesn't say.
pub const DEFAULT_WAIT_MINUTES: u64 = 30;
pub const MAX_WAIT_MINUTES: u64 = 24 * 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Update,
    Question,
    Done,
}

impl Kind {
    /// The notice status this kind is stored under.
    pub fn status(self) -> &'static str {
        match self {
            Kind::Update => "update",
            Kind::Question => "question",
            Kind::Done => "done",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct NotifyArgs {
    pub kind: Kind,
    /// A short headline; the chat's (or task's) name when empty.
    pub title: Option<String>,
    pub message: String,
    /// 0 to 100, for updates.
    pub progress: Option<u8>,
    pub replies: Vec<String>,
    /// How long a question waits for an answer.
    pub wait: Duration,
}

/// Reads and tidies the tool's arguments. Quick replies make it a
/// question whatever `kind` says.
pub fn parse(arguments: &str) -> Result<NotifyArgs> {
    let v: Value = serde_json::from_str(if arguments.trim().is_empty() {
        "{}"
    } else {
        arguments
    })
    .map_err(|e| anyhow::anyhow!("arguments are not valid JSON ({e})"))?;
    let message = clip(
        v.get("message").and_then(Value::as_str).unwrap_or(""),
        MAX_MESSAGE_CHARS,
    );
    if message.is_empty() {
        bail!("'message' is required: one or two short sentences for the notification");
    }
    let title = Some(clip(
        v.get("title").and_then(Value::as_str).unwrap_or(""),
        MAX_TITLE_CHARS,
    ))
    .filter(|t| !t.is_empty());
    let mut replies: Vec<String> = Vec::new();
    for r in v
        .get("replies")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let r = clip(r.as_str().unwrap_or(""), MAX_REPLY_CHARS);
        if !r.is_empty() && !replies.iter().any(|x| x.eq_ignore_ascii_case(&r)) {
            replies.push(r);
        }
    }
    if replies.len() > MAX_REPLIES {
        bail!("at most {MAX_REPLIES} quick replies fit on a notification");
    }
    let kind = match v.get("kind").and_then(Value::as_str).unwrap_or("update") {
        _ if !replies.is_empty() => Kind::Question,
        "question" => Kind::Question,
        "done" => Kind::Done,
        "update" | "progress" | "" => Kind::Update,
        other => bail!("unknown kind '{other}': use update, question or done"),
    };
    let progress = match v.get("progress") {
        Some(p) if kind == Kind::Update => p.as_f64().map(|p| p.clamp(0.0, 100.0).round() as u8),
        _ => None,
    };
    let minutes = v
        .get("wait_minutes")
        .and_then(Value::as_f64)
        .map(|m| m.clamp(1.0, MAX_WAIT_MINUTES as f64) as u64)
        .unwrap_or(DEFAULT_WAIT_MINUTES);
    Ok(NotifyArgs {
        kind,
        title,
        message,
        progress,
        replies,
        wait: Duration::from_secs(minutes * 60),
    })
}

/// One line, whitespace folded, cut at a word with "…" past `max` chars.
fn clip(s: &str, max: usize) -> String {
    let flat = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max {
        return flat;
    }
    let cut: String = flat.chars().take(max - 1).collect();
    let cut = match cut.rfind(' ') {
        Some(i) if i > max / 2 => &cut[..i],
        _ => cut.as_str(),
    };
    format!("{}…", cut.trim_end_matches([',', ';', ':', ' ', '.']))
}

/// A question waiting for the user's answer.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PendingQuestion {
    /// The tool call's id; answers name it.
    pub id: String,
    pub title: String,
    pub message: String,
    pub replies: Vec<String>,
    pub asked_at: String,
    /// When the agent stops waiting and carries on without an answer.
    pub until: String,
}

/// What the model is told about the tool.
pub fn definition() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": TOOL_NAME,
            "description": "Send the user a notification on their phone and PC. kind 'update' reports progress on a long task (add progress 0-100 when you can estimate it). kind 'question' asks something you need to know to go on, with up to 3 short quick replies; you wait for the answer and get it back as this tool's result (they may also type their own). kind 'done' says the whole task is finished and what came of it; it is sent when your turn ends. Use it for tasks that take a while or run in the background, not for every step or quick answers.",
            "parameters": {
                "type": "object",
                "properties": {
                    "kind": {
                        "type": "string",
                        "enum": ["update", "question", "done"],
                        "description": "update (default), question or done"
                    },
                    "message": {
                        "type": "string",
                        "description": "One or two short sentences, the notification's text"
                    },
                    "title": {
                        "type": "string",
                        "description": "Optional short headline (a few words). Defaults to the chat's name"
                    },
                    "progress": {
                        "type": "number",
                        "description": "update only: percent done, 0-100"
                    },
                    "replies": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "question only: up to 3 quick replies of a word or two, like [\"Yes\", \"No\"]"
                    },
                    "wait_minutes": {
                        "type": "number",
                        "description": "question only: how long to wait for an answer before carrying on (default 30)"
                    }
                },
                "required": ["message"]
            }
        }
    })
}

pub const HINT: &str = "\n# Notifications\nThe notify tool reaches the user on their phone and PC even when Relay isn't open. In tasks that take more than a few minutes, or run on a schedule, send an update now and then (with progress when you can tell), ask with kind 'question' and quick replies when you can't go on without a decision, and finish with kind 'done' and a one-line result. Whenever the user asks you to let them know, notify them or ping them, use this tool for it. Don't use it in quick back-and-forth chats, and don't send an update after every step.\n";

/// The tool's result for the model when the user answered.
pub fn answered(answer: &str) -> String {
    format!("The user answered: {answer}")
}

/// The tool's result for the model when nobody answered in time.
pub fn unanswered(minutes: u64) -> String {
    format!(
        "No answer after {minutes} minute{}. Carry on with your best judgment and say what you chose, or stop here if it isn't safe to guess.",
        if minutes == 1 { "" } else { "s" }
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_with_progress() {
        let a = parse(r#"{"message":"Copied 40 of 100 files","progress":40.4}"#).expect("parse");
        assert_eq!(a.kind, Kind::Update);
        assert_eq!(a.progress, Some(40));
        assert_eq!(a.title, None);
        assert!(a.replies.is_empty());
    }

    #[test]
    fn replies_make_a_question() {
        let a = parse(
            r#"{"message":"Delete the 3 old backups?","replies":["Yes","No","yes"],"progress":5}"#,
        )
        .expect("parse");
        assert_eq!(a.kind, Kind::Question);
        assert_eq!(a.replies, vec!["Yes", "No"]);
        assert_eq!(a.progress, None);
        assert_eq!(a.wait, Duration::from_secs(DEFAULT_WAIT_MINUTES * 60));
    }

    #[test]
    fn limits() {
        assert!(parse(r#"{"message":"  "}"#).is_err());
        assert!(parse(r#"{"message":"x","replies":["a","b","c","d"]}"#).is_err());
        assert!(parse(r#"{"message":"x","kind":"shout"}"#).is_err());
        let a = parse(r#"{"message":"x","kind":"question","wait_minutes":100000,"progress":250}"#)
            .expect("parse");
        assert_eq!(a.wait, Duration::from_secs(MAX_WAIT_MINUTES * 60));
        let a = parse(r#"{"message":"x","progress":250}"#).expect("parse");
        assert_eq!(a.progress, Some(100));
        let long = format!(
            r#"{{"message":"{}","title":"{}"}}"#,
            "word ".repeat(100),
            "t ".repeat(50)
        );
        let a = parse(&long).expect("parse");
        assert!(a.message.chars().count() <= MAX_MESSAGE_CHARS && a.message.ends_with('…'));
        assert!(a.title.expect("title").chars().count() <= MAX_TITLE_CHARS);
    }

    #[test]
    fn done() {
        let a = parse(r#"{"kind":"done","title":"Backup","message":"Backed up 12 files."}"#)
            .expect("parse");
        assert_eq!(a.kind, Kind::Done);
        assert_eq!(a.title.as_deref(), Some("Backup"));
        assert_eq!(a.kind.status(), "done");
    }
}
