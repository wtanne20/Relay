//! Project memory: short notes the agent saves with the `remember` tool
//! (how to build and test, where things live, gotchas, the user's stated
//! preferences), kept with the project in Relay's database and put in the
//! system prompt of every later chat in that project. The user can read and
//! edit them next to the project's instructions.

use anyhow::{Result, bail};
use serde_json::{Value, json};

pub const TOOL_NAME: &str = "remember";
/// Most memory kept for one project, in bytes. Big enough for a few dozen
/// notes, small enough to stay a cheap part of every prompt.
pub const MAX_BYTES: usize = 6000;
/// Longest single note.
const MAX_NOTE: usize = 400;

pub fn definition() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": TOOL_NAME,
            "description": "Save a short note about this project for your future chats here (they start with these notes). Use it for lasting facts that took effort to learn: how to build, test or run the project, where important code lives, a gotcha you hit, or a preference the user stated. Not for things obvious from the code or only relevant to the current task. To fix or remove an outdated note, pass its text in replaces (and an empty note to remove it).",
            "parameters": {
                "type": "object",
                "properties": {
                    "note": {"type": "string", "description": "One short line, e.g. 'Run tests with: cargo test -p server (needs the mock model running)'."},
                    "replaces": {"type": "string", "description": "Optional: text of an existing note to replace (or remove, with an empty note)."}
                },
                "required": ["note"]
            }
        }
    })
}

/// Told to the model when the tool is on.
pub const HINT: &str = "\n# Project memory\nWhen you learn something about this project that a later chat would need (how to build or test it, where key code is, a gotcha, a preference the user stated), save it with remember in one short line. If a note in the project memory turns out to be wrong, fix it with remember's replaces.\n";

/// The system prompt's section for a project's memory, if it has any.
pub fn prompt_section(memory: &str) -> Option<String> {
    let m = memory.trim();
    if m.is_empty() {
        return None;
    }
    Some(format!(
        "\n# Project memory\nNotes saved in earlier chats in this project (by you with remember, or by the user). They were true when written; check before relying on one that matters.\n{m}\n"
    ))
}

/// Applies a remember call to `memory`: returns the new memory and what to
/// tell the model.
pub fn apply(memory: &str, arguments: &str) -> Result<(String, String)> {
    let args: Value = serde_json::from_str(if arguments.trim().is_empty() {
        "{}"
    } else {
        arguments
    })
    .map_err(|e| anyhow::anyhow!("arguments are not valid JSON ({e})"))?;
    let note = args
        .get("note")
        .and_then(Value::as_str)
        .unwrap_or("")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let note = note.trim_start_matches(['-', '*', ' ']).to_string();
    if note.chars().count() > MAX_NOTE {
        bail!(
            "the note is too long ({} characters, at most {MAX_NOTE}); keep it to one short line",
            note.chars().count()
        );
    }
    let replaces = args
        .get("replaces")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|r| !r.is_empty());
    let mut lines: Vec<String> = memory
        .lines()
        .map(str::to_string)
        .filter(|l| !l.trim().is_empty())
        .collect();
    let reply = match replaces {
        Some(r) => {
            let hits: Vec<usize> = lines
                .iter()
                .enumerate()
                .filter(|(_, l)| l.contains(r))
                .map(|(i, _)| i)
                .collect();
            match hits.as_slice() {
                [] => bail!(
                    "no note in the project memory contains {r:?}; the memory is:\n{}",
                    show(&lines)
                ),
                [i] => {
                    if note.is_empty() {
                        lines.remove(*i);
                        "removed the note".to_string()
                    } else {
                        lines[*i] = format!("- {note}");
                        "updated the note".to_string()
                    }
                }
                _ => bail!(
                    "{} notes contain {r:?}; give more of the note's text",
                    hits.len()
                ),
            }
        }
        None => {
            if note.is_empty() {
                bail!("the note is empty");
            }
            let line = format!("- {note}");
            if lines
                .iter()
                .any(|l| l.trim().eq_ignore_ascii_case(line.trim()))
            {
                return Ok((memory.to_string(), "already in the project memory".into()));
            }
            lines.push(line);
            "saved to the project memory".to_string()
        }
    };
    let out = lines.join("\n");
    if out.len() > MAX_BYTES {
        bail!(
            "the project memory is full ({} of {MAX_BYTES} bytes). Remove or shorten outdated notes first with replaces; the memory is:\n{}",
            memory.len(),
            show(&lines[..lines.len().saturating_sub(usize::from(replaces.is_none()))])
        );
    }
    Ok((out, reply))
}

fn show(lines: &[String]) -> String {
    if lines.is_empty() {
        "(empty)".into()
    } else {
        lines.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn add_update_remove() {
        let (m, r) = apply("", r#"{"note": "Build with cargo build"}"#).unwrap();
        assert_eq!(m, "- Build with cargo build");
        assert_eq!(r, "saved to the project memory");
        let (m, _) = apply(&m, r#"{"note": "- Tests: cargo test"}"#).unwrap();
        assert_eq!(m, "- Build with cargo build\n- Tests: cargo test");
        let (same, r) = apply(&m, r#"{"note": "Tests: cargo test"}"#).unwrap();
        assert_eq!(same, m);
        assert!(r.contains("already"));
        let (m, _) = apply(
            &m,
            r#"{"note": "Build with cargo build --release", "replaces": "cargo build"}"#,
        )
        .unwrap();
        assert_eq!(m, "- Build with cargo build --release\n- Tests: cargo test");
        let (m, r) = apply(&m, r#"{"note": "", "replaces": "Tests"}"#).unwrap();
        assert_eq!(m, "- Build with cargo build --release");
        assert_eq!(r, "removed the note");
        assert!(apply(&m, r#"{"note": "x", "replaces": "nope"}"#).is_err());
        assert!(apply(&m, r#"{"note": ""}"#).is_err());
    }

    #[test]
    fn stays_small() {
        let long = "x".repeat(MAX_NOTE + 1);
        assert!(apply("", &json!({"note": long}).to_string()).is_err());
        let mut m = String::new();
        let mut i = 0;
        let err = loop {
            match apply(
                &m,
                &json!({"note": format!("note {i} {}", "y".repeat(300))}).to_string(),
            ) {
                Ok((next, _)) => m = next,
                Err(e) => break e.to_string(),
            }
            i += 1;
        };
        assert!(err.contains("memory is full"), "{err}");
        assert!(m.len() <= MAX_BYTES);
        assert!(prompt_section("  ").is_none());
        assert!(prompt_section("- a").unwrap().contains("- a"));
    }
}
