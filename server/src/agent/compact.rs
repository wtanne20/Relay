//! Keeps long sessions going: when the prompt nears the model's context
//! size, older messages are folded into a summary the model writes itself.
//! Every message stays stored and shown; only the prompt gets shorter.

use serde_json::{Value, json};

use crate::config::Config;
use crate::db::Message;

/// Compact once the prompt passes this share of the room (the context
/// less what's kept free for the reply).
pub const TRIGGER: f64 = 0.75;
/// After summarizing, the prompt comes down to about this share of the
/// room, so the agent gets real work done before the next summary. Without
/// this gap a prompt with a big system prompt and tool list landed right
/// back at the trigger and was summarized again on every step.
pub const AFTER: f64 = 0.5;
/// Clearing old tool results is enough, and nothing is summarized, when it
/// brings the prompt under this share of the room.
pub const AFTER_CLEARING: f64 = 0.6;
/// Recent messages kept word for word after compacting, at the least, as a
/// share of the context.
pub const MIN_KEEP: f64 = 0.08;
/// The newest tool results kept whole when older ones are cleared.
pub const KEEP_RESULTS: usize = 3;
/// Tool results this short aren't worth clearing.
const SMALL_RESULT: usize = 800;
/// What's left of a cleared tool result: its start, so the model still
/// knows what it was.
const CLEARED_HEAD: usize = 300;
/// What's kept when llama-server already refused the prompt as too long.
pub const KEEP_AFTER_OVERFLOW: f64 = 0.12;
/// Starting guess for tokens per byte of request JSON, until llama-server
/// reports a real count.
pub const START_TOKENS_PER_BYTE: f64 = 0.3;
/// Most of the context one attached file's text may take in the prompt.
/// The rest of a longer file stays saved for the agent to read in parts.
const FILE_SHARE: f64 = 0.12;
/// Most of the context one tool result may take in the prompt. A result
/// bigger than this crowded out everything else in a small context and
/// sent the prompt straight back over the summarizing line.
const RESULT_SHARE: f64 = 0.08;
/// A new request in a chat whose earlier messages take more than this
/// share of the room starts by folding them into the summary, so each
/// request starts with room to work instead of carrying every earlier task.
pub const FRESH_START: f64 = 0.3;

const SUMMARY_PROMPT: &str = "You keep the running summary of a long working session between a user and an AI agent. Older messages are being dropped from the agent's memory, and this summary is all it will have of them, so it must be able to carry on from it alone.\n\n\
Write the updated summary in Markdown with these sections:\n\
## Goal\nWhat the user wants overall, and what they asked for most recently.\n\
## Decisions and preferences\nChoices made, and the user's preferences, rules and constraints. Quote the user where the exact words matter.\n\
## Work done\nFiles created or changed (with paths), commands run and what they showed, key names, APIs, versions and settings.\n\
## Current state\nWhere things stand now, including anything broken, failing or unverified.\n\
## Next steps\nWhat's left to do, in order.\n\n\
Keep facts exact: paths, names, numbers and error messages. Merge the summary so far with the new messages, drop chit-chat and anything that was later undone or replaced, and keep it concise without losing anything the agent will need. Make sure the Goal agrees with the rest. Reply with the summary only.";

/// The latest summary in a history, and the messages after the point it
/// covers (summaries themselves left out).
pub fn view(history: &[Message]) -> (Option<&Message>, Vec<&Message>) {
    let summary = history
        .iter()
        .rev()
        .find(|m| m.role == "summary" && m.covers_upto.is_some());
    let upto = summary.and_then(|s| s.covers_upto).unwrap_or(i64::MIN);
    let rest = history
        .iter()
        .filter(|m| m.role != "summary" && m.id > upto)
        .collect();
    (summary, rest)
}

/// What the summary adds to the system prompt. The user's latest request is
/// repeated word for word when it's no longer among the kept messages.
pub fn system_section(summary: &Message, history: &[Message], kept: &[&Message]) -> String {
    let mut s = format!(
        "\n# Earlier in this conversation\nOlder messages were summarized to fit your context. The summary below replaces them; the messages after it are the most recent ones, word for word.\n\n{}\n",
        summary.content.trim()
    );
    let latest = history.iter().rev().find(|m| m.role == "user");
    if let Some(u) = latest
        && !kept.iter().any(|k| k.id == u.id)
    {
        s.push_str("\n# The user's latest request, word for word\n");
        s.push_str(&cut(&u.content, 8000));
        s.push('\n');
    }
    s
}

/// Size of a request in bytes of JSON, which is what the estimate scales.
/// Pictures count as this many bytes, whatever their size: the model sees
/// them as a fixed number of tiles, not as their base64 text.
pub const PICTURE_BYTES: usize = 6000;

pub fn prompt_bytes(body: &Value) -> usize {
    let len = |v: &Value| serde_json::to_string(v).map(|s| s.len()).unwrap_or(0);
    let pictures: usize = body["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| m["content"].as_array())
        .flatten()
        .filter_map(|p| p.pointer("/image_url/url").and_then(Value::as_str))
        .map(|u| u.len().saturating_sub(PICTURE_BYTES))
        .sum();
    (len(&body["messages"]) + body.get("tools").map(len).unwrap_or(0)).saturating_sub(pictures)
}

/// Size of the parts of a prompt that don't change from step to step: the
/// system prompt (without any summary) and the tool list.
pub fn fixed_bytes(system: &str, tools: &Value) -> usize {
    system.len()
        + tools
            .as_array()
            .filter(|a| !a.is_empty())
            .and_then(|a| serde_json::to_string(a).ok())
            .map(|s| s.len())
            .unwrap_or(0)
}

/// Tokens of recent messages to keep word for word when summarizing, so the
/// prompt ends up near `AFTER` of the room: what's left once the fixed part
/// and the longest summary are counted.
pub fn keep_tokens(ctx: u64, room: f64, fixed_tokens: f64) -> f64 {
    let summary = summary_tokens(ctx) as f64;
    (room * AFTER - fixed_tokens - summary).max(ctx as f64 * MIN_KEEP)
}

/// Characters of one attached file's text given to the model inline.
pub fn file_chars(ctx: u64) -> usize {
    ((ctx as f64 * FILE_SHARE / START_TOKENS_PER_BYTE) as usize).clamp(4000, crate::files::MAX_TEXT)
}

/// Characters of one tool result given to the model.
pub fn result_chars(ctx: u64) -> usize {
    ((ctx as f64 * RESULT_SHARE / START_TOKENS_PER_BYTE) as usize).max(6000)
}

/// `text` cut to about `max` characters: its start and its end (where a
/// log's errors usually are), with `note` saying what was left out between.
pub fn excerpt(text: &str, max: usize, note: &str) -> String {
    let n = text.chars().count();
    if n <= max {
        return text.to_string();
    }
    let head = max * 2 / 3;
    let tail = max - head;
    let start: String = text.chars().take(head).collect();
    let end: String = text.chars().skip(n - tail).collect();
    format!(
        "{start}\n[... {} characters left out here. {note}]\n{end}",
        n - head - tail
    )
}

/// Shortens tool results longer than `max` characters in the prompt, the
/// same way every time so the prompt's start stays reusable. They stay
/// stored and shown in full.
pub fn cap_results(history: &mut [Message], max: usize) {
    for m in history
        .iter_mut()
        .filter(|m| m.role == "tool" && m.content.len() > max)
    {
        if m.content.chars().count() > max {
            m.content = excerpt(
                &m.content,
                max,
                "Read a narrower part (read_file start_line/end_line, search_files, or a command that filters its output) if you need it",
            );
        }
    }
}

/// The newest tool result to clear so only the last `KEEP_RESULTS` big ones
/// stay whole. None when there's nothing more to clear.
pub fn clear_point(rest: &[&Message]) -> Option<i64> {
    rest.iter()
        .filter(|m| m.role == "tool" && m.content.len() > SMALL_RESULT)
        .rev()
        .nth(KEEP_RESULTS)
        .map(|m| m.id)
}

/// Shortens the big tool results up to and including message `upto` in the
/// prompt: the model has read them already, and an old file listing or
/// build log mostly takes up room. They stay stored and shown in full. The
/// point only moves when the prompt gets full, so the start of the prompt
/// stays the same between steps and llama-server can reuse what it read.
pub fn clear_results(history: &mut [Message], upto: i64) {
    // The thinking behind those older steps goes too: it's sent back only
    // for the request being worked on, and on a long one it can take more
    // room than the results.
    for m in history
        .iter_mut()
        .filter(|m| m.role == "assistant" && m.id <= upto)
    {
        m.reasoning = None;
    }
    for m in history
        .iter_mut()
        .filter(|m| m.role == "tool" && m.id <= upto && m.content.len() > SMALL_RESULT)
    {
        let mut end = CLEARED_HEAD;
        while !m.content.is_char_boundary(end) {
            end -= 1;
        }
        m.content = format!(
            "{}\n[... cleared to save context: {} more characters of this older result. You have read it: go on from what you learned. If you need one detail again, read just those lines (read_file start_line/end_line) or find it with search_files, not the whole thing.]",
            m.content[..end].trim_end(),
            m.content[end..].chars().count()
        );
    }
}

/// Where to split `rest` so the kept part fits in `keep_bytes`: the start of
/// a user or assistant message, so tool results stay with their call. At
/// least one message is summarized and the newest turn is always kept.
/// None when there's nothing that can be summarized.
pub fn choose_cut(rest: &[&Message], keep_bytes: usize, file_chars: usize) -> Option<usize> {
    let starts: Vec<usize> = (1..rest.len())
        .filter(|&i| rest[i].role != "tool")
        .collect();
    let last = *starts.last()?;
    let mut size = 0usize;
    let mut best = last;
    for i in (1..rest.len()).rev() {
        size += message_bytes(rest[i], file_chars);
        if size > keep_bytes {
            break;
        }
        if rest[i].role != "tool" {
            best = i;
        }
    }
    Some(best.min(last))
}

/// Where to split `rest` when a new request arrives: everything before
/// the previous reply (kept word for word, so a follow-up about it still
/// works) and the new request is summarized. None when nothing is before
/// them.
pub fn fresh_cut(rest: &[&Message]) -> Option<usize> {
    let user = rest.iter().rposition(|m| m.role == "user")?;
    let cut = match user.checked_sub(1).map(|i| rest[i]) {
        Some(prev)
            if prev.role == "assistant"
                && prev.tool_calls.is_empty()
                && !prev.content.trim().is_empty() =>
        {
            user - 1
        }
        _ => user,
    };
    (cut > 0).then_some(cut)
}

/// A message's size in the prompt, counting its attached files' text up
/// to what's given inline.
fn message_bytes(m: &Message, file_chars: usize) -> usize {
    m.content.len()
        + m.reasoning.as_deref().map_or(0, str::len)
        + m.files
            .iter()
            .map(|f| f.chars.min(file_chars) + 200)
            .sum::<usize>()
        + m.tool_calls
            .iter()
            .map(|c| c.name.len() + c.arguments.len() + 40)
            .sum::<usize>()
        + 40
}

/// One message as plain text for the summarizer. Long parts are cut: the
/// summary needs what happened, not every byte of a file.
pub fn render(m: &Message) -> String {
    match m.role.as_str() {
        "user" if !m.images.is_empty() || !m.files.is_empty() => {
            let mut what = Vec::new();
            if !m.images.is_empty() {
                what.push(format!(
                    "{} picture{}",
                    m.images.len(),
                    if m.images.len() == 1 { "" } else { "s" }
                ));
            }
            for f in &m.files {
                what.push(format!("file {}", f.name));
            }
            format!(
                "USER (attached {}):\n{}\n",
                what.join(", "),
                cut(&m.content, 6000)
            )
        }
        "user" => format!("USER:\n{}\n", cut(&m.content, 6000)),
        "assistant" => {
            let mut s = String::from("AGENT:\n");
            if !m.content.trim().is_empty() {
                s.push_str(&cut(&m.content, 4000));
                s.push('\n');
            }
            for c in &m.tool_calls {
                s.push_str(&format!("[called {} {}]\n", c.name, cut(&c.arguments, 400)));
            }
            s
        }
        "tool" => format!(
            "RESULT of {}{}:\n{}\n",
            m.tool_name.as_deref().unwrap_or("tool"),
            if m.is_error { " (error)" } else { "" },
            cut(&m.content, 1200)
        ),
        _ => String::new(),
    }
}

/// Groups rendered messages into pieces of at most about `max_bytes`.
pub fn chunks(rendered: &[String], max_bytes: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for r in rendered {
        if !cur.is_empty() && cur.len() + r.len() > max_bytes {
            out.push(std::mem::take(&mut cur));
        }
        // A single message bigger than a chunk is cut to fit.
        if r.len() > max_bytes {
            cur.push_str(&cut(r, max_bytes / 2));
        } else {
            cur.push_str(r);
        }
        cur.push('\n');
    }
    if !cur.trim().is_empty() {
        out.push(cur);
    }
    out
}

/// Longest summary to ask for, in tokens.
pub fn summary_tokens(ctx: u64) -> u64 {
    (ctx / 12).clamp(1024, 8192).min(ctx / 4)
}

/// A non-streaming request that folds `part` into the summary so far.
pub fn summary_request(
    conf: &Config,
    previous: Option<&str>,
    part: &str,
    max_tokens: u64,
) -> Value {
    // About 0.6 words per token leaves room under the reply limit.
    let words = max_tokens * 6 / 10;
    let so_far = previous
        .filter(|p| !p.trim().is_empty())
        .unwrap_or("(none yet: this is the start of the session)");
    json!({
        "model": conf.llama.model_name,
        "messages": [
            {"role": "system", "content": SUMMARY_PROMPT},
            {"role": "user", "content": format!(
                "SUMMARY SO FAR:\n{so_far}\n\nNEW MESSAGES TO FOLD IN:\n{part}\n\nWrite the updated summary in at most {words} words. If it would be longer, shorten the oldest items under Work done into one-line notes first."
            )},
        ],
        "stream": false,
        "temperature": 0.3,
        "max_tokens": max_tokens,
        "chat_template_kwargs": { "enable_thinking": false },
    })
}

/// The summary text from a model reply, without any thinking.
pub fn clean_summary(raw: &str) -> Option<String> {
    let text = raw.rsplit("</think>").next().unwrap_or(raw).trim();
    (text.len() >= 20).then(|| text.to_string())
}

fn cut(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{} [... {} more bytes cut]", &s[..end], s.len() - end)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::ToolCall;

    fn msg(id: i64, role: &str, content: &str) -> Message {
        Message {
            id,
            session_id: "s".into(),
            role: role.into(),
            content: content.into(),
            reasoning: None,
            tool_calls: vec![],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
            created_at: String::new(),
            covers_upto: None,
            images: vec![],
            files: vec![],
            stats: None,
        }
    }

    #[test]
    fn view_starts_after_the_latest_summary() {
        let mut s1 = msg(4, "summary", "old");
        s1.covers_upto = Some(2);
        let mut s2 = msg(7, "summary", "new");
        s2.covers_upto = Some(5);
        let h = vec![
            msg(1, "user", "a"),
            msg(2, "assistant", "b"),
            msg(3, "user", "c"),
            s1,
            msg(5, "assistant", "d"),
            msg(6, "user", "e"),
            s2,
            msg(8, "assistant", "f"),
        ];
        let (summary, rest) = view(&h);
        assert_eq!(summary.map(|s| s.content.as_str()), Some("new"));
        let ids: Vec<i64> = rest.iter().map(|m| m.id).collect();
        assert_eq!(ids, [6, 8]);
    }

    #[test]
    fn cuts_at_turn_starts_and_keeps_the_newest() {
        let mut a = msg(2, "assistant", "");
        a.tool_calls = vec![ToolCall {
            id: "c".into(),
            name: "read_file".into(),
            arguments: "{}".into(),
        }];
        let big = "x".repeat(5000);
        let h = [
            msg(1, "user", "build it"),
            a,
            msg(3, "tool", &big),
            msg(4, "assistant", "done part one"),
            msg(5, "user", "now part two"),
            msg(6, "assistant", "ok"),
        ];
        let rest: Vec<&Message> = h.iter().collect();
        // Room for the last two: cut before "now part two".
        assert_eq!(choose_cut(&rest, 120, 1000), Some(4));
        // No room at all: still keep the newest turn.
        assert_eq!(choose_cut(&rest, 0, 1000), Some(5));
        // Room for everything: only the first message is summarized.
        assert_eq!(choose_cut(&rest, 1_000_000, 1000), Some(1));
        // A lone message can't be summarized.
        assert_eq!(choose_cut(&rest[..1], 100, 1000), None);
    }

    #[test]
    fn counts_attached_files_when_cutting() {
        // A short request with a big log attached: the log's text is in the
        // prompt, so it can't count as a few bytes.
        let mut u = msg(5, "user", "why does it crash?");
        u.files = vec![crate::files::FileRef {
            name: "launcher.log".into(),
            stored: "x.log".into(),
            kind: "text".into(),
            chars: 2_600_000,
            ..Default::default()
        }];
        let h = [
            msg(1, "user", "a"),
            msg(2, "assistant", &"b".repeat(3000)),
            msg(3, "user", "c"),
            msg(4, "assistant", &"d".repeat(3000)),
            u,
            msg(6, "assistant", "e"),
        ];
        let rest: Vec<&Message> = h.iter().collect();
        // 10k of room: the log alone (capped at 8k) fills it, so everything
        // before the request is summarized.
        assert_eq!(choose_cut(&rest, 10_000, 8000), Some(4));
    }

    #[test]
    fn fresh_start_keeps_the_last_reply_and_the_new_request() {
        let mut a = msg(2, "assistant", "");
        a.tool_calls = vec![ToolCall { id: "c".into(), name: "read_file".into(), arguments: "{}".into() }];
        let h = [
            msg(1, "user", "fix the bug"),
            a,
            msg(3, "tool", "file"),
            msg(4, "assistant", "Fixed it in main.rs."),
            msg(5, "user", "now add a test"),
        ];
        let rest: Vec<&Message> = h.iter().collect();
        assert_eq!(fresh_cut(&rest), Some(3));
        // No closing reply (the last turn ended on a tool): cut at the request.
        let rest: Vec<&Message> = [&h[0], &h[1], &h[2], &h[4]].to_vec();
        assert_eq!(fresh_cut(&rest), Some(3));
        // Nothing before the request.
        assert_eq!(fresh_cut(&rest[3..]), None);
        assert_eq!(fresh_cut(&[&h[3], &h[4]]), None);
    }

    #[test]
    fn caps_big_results_keeping_both_ends() {
        let body = format!("START{}END", "m".repeat(50_000));
        let mut h = vec![msg(1, "tool", &body), msg(2, "tool", "short"), msg(3, "user", &body)];
        cap_results(&mut h, 9000);
        assert!(h[0].content.starts_with("START") && h[0].content.ends_with("END"));
        assert!(h[0].content.len() < 9300, "{}", h[0].content.len());
        assert!(h[0].content.contains("characters left out here"));
        assert_eq!(h[1].content, "short");
        // Only tool results are capped.
        assert_eq!(h[2].content, body);
        // Sized from the context: small contexts get smaller results.
        assert!(result_chars(32_768) < result_chars(131_072));
        assert_eq!(result_chars(4096), 6000);
        assert_eq!(file_chars(1_000_000), crate::files::MAX_TEXT);
    }

    #[test]
    fn repeats_the_latest_request_when_it_was_summarized() {
        let mut s = msg(4, "summary", "## Goal\nan app");
        s.covers_upto = Some(2);
        let h = vec![
            msg(1, "user", "make me an app"),
            msg(2, "assistant", "on it"),
            msg(3, "assistant", "still going"),
        ];
        let kept: Vec<&Message> = vec![&h[2]];
        let text = system_section(&s, &h, &kept);
        assert!(text.contains("## Goal\nan app"));
        assert!(text.contains("word for word\nmake me an app"));
        let kept: Vec<&Message> = h.iter().collect();
        assert!(!system_section(&s, &h, &kept).contains("latest request"));
    }

    #[test]
    fn chunks_stay_under_the_limit() {
        let parts: Vec<String> = (0..10).map(|i| format!("{i}{}", "y".repeat(300))).collect();
        let out = chunks(&parts, 1000);
        assert!(out.len() >= 4);
        assert!(out.iter().all(|c| c.len() <= 1100));
        let huge = vec!["z".repeat(5000)];
        assert!(chunks(&huge, 1000)[0].len() < 1000);
    }

    #[test]
    fn counts_thinking_when_cutting() {
        let think = |id| {
            let mut m = msg(id, "assistant", "ok");
            m.reasoning = Some("t".repeat(5_000));
            m
        };
        let h = [
            msg(1, "user", "go"),
            think(2),
            think(3),
            think(4),
            think(5),
        ];
        let rest: Vec<&Message> = h.iter().collect();
        // Without the thinking all four replies would fit in 10 KB and only
        // the first would be summarized.
        assert_eq!(choose_cut(&rest, 10_000, 1000), Some(4));
    }

    #[test]
    fn clearing_drops_older_thinking() {
        let mut a = msg(2, "assistant", "");
        a.reasoning = Some("old".into());
        let mut b = msg(4, "assistant", "");
        b.reasoning = Some("new".into());
        let mut h = vec![msg(1, "user", "go"), a, msg(3, "tool", "x"), b];
        clear_results(&mut h, 3);
        assert!(h[1].reasoning.is_none());
        assert_eq!(h[3].reasoning.as_deref(), Some("new"));
    }

    #[test]
    fn clears_older_big_results_only() {
        let big = "r".repeat(5000);
        let mut h: Vec<Message> = (1..=6).map(|i| msg(i, "tool", &big)).collect();
        h.push(msg(7, "tool", "small"));
        let rest: Vec<&Message> = h.iter().collect();
        // The three newest big results stay whole.
        let upto = clear_point(&rest);
        assert_eq!(upto, Some(3));
        clear_results(&mut h, 3);
        assert!(h[..3].iter().all(|m| m.content.len() < 800 && m.content.contains("cleared to save context")));
        assert!(h[3..6].iter().all(|m| m.content == big));
        assert_eq!(h[6].content, "small");
        // Nothing new to clear once fewer big results are left.
        let rest: Vec<&Message> = h.iter().collect();
        assert_eq!(clear_point(&rest), None);
    }

    #[test]
    fn keeps_room_to_work_after_summarizing() {
        // 32k context, 8k kept for the reply, 7k of system prompt and tools.
        let room = 24_576.0;
        let keep = keep_tokens(32_768, room, 7000.0);
        let after = 7000.0 + summary_tokens(32_768) as f64 + keep;
        assert!(after < room * TRIGGER * 0.75, "{after}");
        // A huge system prompt still keeps some messages.
        assert_eq!(keep_tokens(32_768, room, 20_000.0), 32_768.0 * MIN_KEEP);
    }

    #[test]
    fn cleans_summaries() {
        assert_eq!(
            clean_summary("<think>hm</think>\n## Goal\nShip the app").as_deref(),
            Some("## Goal\nShip the app")
        );
        assert_eq!(clean_summary("  ok "), None);
    }
}
