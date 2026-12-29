//! Catches a model that keeps making the same tool call.
//!
//! Some local models (Qwen4 35B-A3B among them) fall into running one command
//! over and over, or two in turn, each time getting the very same result,
//! until the task hits its step limit. A call is let through while it can
//! still tell the model something new: the first time, again after anything
//! else has turned up a new result (a file written, a different command), or
//! when its own result changes. Otherwise it isn't run, and the model is told
//! to use the result it already has. After a few such refusals the run is
//! wound up.

use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

use serde_json::Value;

/// Calls refused in one run before Relay winds the run up.
pub const MAX_REFUSED: usize = 4;

/// Added to a result that is the same as the last time this call ran.
pub const SAME_RESULT_NOTE: &str = "\n\n(Relay: this is the same result this exact call gave last time. Don't run it again: use this result, try something different, or give your answer.)";

/// Added to a read of a file that hasn't changed since the same read earlier
/// in the task (often after older results were shortened to save room).
pub const SAME_READ_NOTE: &str = "\n\n(Relay: you already read this, and it hasn't changed since. Go on from what you learned from it; if you need one part again, read just those lines with start_line/end_line instead of the whole file.)";

#[derive(Default)]
pub struct RepeatGuard {
    calls: HashMap<u64, Seen>,
    /// Results seen in this run, so a new one can be told apart.
    results: std::collections::HashSet<(u64, u64)>,
    /// Bumped by every result not seen before in this run.
    progress: usize,
    refused: usize,
}

struct Seen {
    /// What the call gave the last time it ran.
    result: u64,
    /// How many times in a row it gave that result.
    same: usize,
    /// `progress` just after it last ran.
    progress: usize,
}

impl RepeatGuard {
    /// Before a call runs: `Some(note)` when it shouldn't run, with the text
    /// to give the model in place of its result.
    pub fn refuse(&mut self, name: &str, arguments: &str) -> Option<String> {
        let seen = self.calls.get(&call_key(name, arguments))?;
        if seen.same < 2 || seen.progress != self.progress {
            return None;
        }
        self.refused += 1;
        Some(format!(
            "not run: you have already made this exact {name} call {} times in a row with the same result, and nothing has changed since. Running it again won't tell you anything new. Use the result you already have, try a different approach, or give your answer now.",
            seen.same
        ))
    }

    /// After a call ran: notes its result, and says whether it was the same
    /// as the last time this call ran.
    pub fn ran(&mut self, name: &str, arguments: &str, output: &str) -> bool {
        let key = call_key(name, arguments);
        let result = hash(&output);
        if self.results.insert((key, result)) {
            self.progress += 1;
        }
        let progress = self.progress;
        match self.calls.get_mut(&key) {
            Some(s) if s.result == result => {
                s.same += 1;
                s.progress = progress;
                true
            }
            Some(s) => {
                *s = Seen { result, same: 1, progress };
                false
            }
            None => {
                self.calls.insert(key, Seen { result, same: 1, progress });
                false
            }
        }
    }

    /// The model has kept repeating itself after being told not to.
    pub fn exhausted(&self) -> bool {
        self.refused >= MAX_REFUSED
    }
}

/// The call, with its arguments in one spelling, so key order and spacing
/// in the JSON don't make two identical calls look different.
fn call_key(name: &str, arguments: &str) -> u64 {
    let args = serde_json::from_str::<Value>(arguments)
        .map(|v| v.to_string())
        .unwrap_or_else(|_| arguments.trim().to_string());
    hash(&(name, args))
}

fn hash<T: Hash + ?Sized>(v: &T) -> u64 {
    let mut h = DefaultHasher::new();
    v.hash(&mut h);
    h.finish()
}

/// Failed attempts at one target, by any method, before Relay tells the
/// model to stop and say what is blocking it.
pub const FAIL_NUDGE: usize = 5;
/// Failed attempts at one target before the run is wound up.
pub const FAIL_STOP: usize = 8;

/// Catches a model that keeps trying new ways at something that can't work:
/// a download a firewall blocks, a site that wants a login, a tool that isn't
/// installed. Each try is a different call (curl, then Python, then raw
/// sockets), so [`RepeatGuard`] never sees the same call twice. Failures are
/// counted by what they were aimed at: the web host named in the call, or
/// else the tool and the first line of its error.
#[derive(Default)]
pub struct FailureGuard {
    failures: HashMap<String, usize>,
    stuck_on: Option<(String, usize)>,
    /// Web hosts named in script files the model wrote, by file name, so
    /// running `powershell -File try.ps1` counts against the host inside.
    scripts: HashMap<String, Vec<String>>,
}

impl FailureGuard {
    /// After a call ran: notes a failure, and returns a note to add to the
    /// result once the same target has failed [`FAIL_NUDGE`] times.
    pub fn ran(&mut self, name: &str, arguments: &str, output: &str, is_error: bool) -> Option<String> {
        if matches!(name, "write_file" | "edit_file") {
            self.note_script(arguments);
            return None;
        }
        let mut targets = hosts(arguments);
        let args = arguments.to_ascii_lowercase();
        for (file, named) in &self.scripts {
            if args.contains(file.as_str()) {
                for h in named {
                    if !targets.contains(h) {
                        targets.push(h.clone());
                    }
                }
            }
        }
        // A script often prints its errors and still exits 0.
        let web_failure = !targets.is_empty() && looks_failed(output);
        if !failed(name, output, is_error) && !web_failure {
            return None;
        }
        if targets.is_empty() {
            targets.push(format!("{name}: {}", error_line(output)));
        }
        let mut worst: Option<(String, usize)> = None;
        for t in targets {
            let n = self.failures.entry(t.clone()).or_default();
            *n += 1;
            if worst.as_ref().is_none_or(|(_, w)| *n > *w) {
                worst = Some((t, *n));
            }
        }
        let (target, n) = worst?;
        if n >= FAIL_STOP {
            self.stuck_on = Some((target.clone(), n));
        }
        (n == FAIL_NUDGE).then(|| {
            format!(
                "\n\n(Relay: this is failed attempt {n} at {target} in this task, by different methods. Stop looking for another way around it. Read the errors above for the reason (a block or warning page, a login, a firewall, something missing), then say what is blocking you and what you need, and carry on with the rest of the work or give your answer.)"
            )
        })
    }

    fn note_script(&mut self, arguments: &str) {
        let Ok(v) = serde_json::from_str::<Value>(arguments) else {
            return;
        };
        let Some(path) = v.get("path").and_then(Value::as_str) else {
            return;
        };
        let file = path
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(path)
            .to_ascii_lowercase();
        let text = ["content", "new_text"]
            .iter()
            .filter_map(|k| v.get(*k).and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n");
        let named = hosts(&text);
        if file.is_empty() {
            return;
        }
        if named.is_empty() {
            if v.get("content").is_some() {
                self.scripts.remove(&file);
            }
        } else {
            let entry = self.scripts.entry(file).or_default();
            for h in named {
                if !entry.contains(&h) {
                    entry.push(h);
                }
            }
        }
    }

    /// What the model kept failing at, once it reached [`FAIL_STOP`].
    pub fn stuck(&self) -> Option<String> {
        self.stuck_on
            .as_ref()
            .map(|(t, n)| format!("{n} attempts at {t} failed, by different methods"))
    }
}

/// Whether a tool result is a failure.
fn failed(name: &str, output: &str, is_error: bool) -> bool {
    if is_error {
        return true;
    }
    let head = output.trim_start();
    match name {
        "run_command" => {
            head.starts_with("timed out")
                || head
                    .strip_prefix("exit_code: ")
                    .and_then(|r| r.split_whitespace().next())
                    .is_some_and(|c| c != "0")
        }
        _ => head.starts_with("error:"),
    }
}

/// Whether output that exited 0 still reads like a failed web request.
fn looks_failed(output: &str) -> bool {
    let o = output.to_ascii_lowercase();
    [
        "error", "exception", "failed", "could not", "refused", "timed out", "http 000",
        "http 4", "http 5", "status 4", "status 5", "403", "404", "429",
    ]
    .iter()
    .any(|w| o.contains(w))
}

/// Web hosts a call names: in URLs, and in Python socket calls such as
/// `create_connection(('example.com', 443))`.
fn hosts(arguments: &str) -> Vec<String> {
    static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r#"(?i)(?:\b[a-z][a-z0-9+.-]*://(?:[^/@\s"'\\]*@)?|\(\s*\\?["']\s*)((?:[a-z0-9-]+\.)+[a-z]{2,})"#,
        )
        .expect("host pattern")
    });
    let mut out: Vec<String> = Vec::new();
    for c in RE.captures_iter(arguments) {
        let h = c[1].to_ascii_lowercase();
        let h = h.strip_prefix("www.").map(str::to_string).unwrap_or(h);
        if !out.contains(&h) {
            out.push(h);
        }
    }
    out
}

/// The first telling line of a failed result, without numbers, so the same
/// error from different attempts counts as one target.
fn error_line(output: &str) -> String {
    let line = output
        .lines()
        .map(str::trim)
        .find(|l| {
            !l.is_empty()
                && !l.starts_with("exit_code:")
                && !l.starts_with("---")
                && !l.starts_with("At line:")
                && !l.starts_with("Traceback")
                && !l.starts_with("File \"")
        })
        .unwrap_or("");
    let plain: String = line
        .chars()
        .filter(|c| !c.is_ascii_digit())
        .take(80)
        .collect();
    plain.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    const CMD: &str = r#"{"command":"Select-String play.log -Pattern fps"}"#;

    #[test]
    fn the_same_call_with_the_same_result_is_refused_the_third_time() {
        let mut g = RepeatGuard::default();
        assert!(g.refuse("run_command", CMD).is_none());
        assert!(!g.ran("run_command", CMD, "60 fps"));
        assert!(g.refuse("run_command", CMD).is_none());
        assert!(g.ran("run_command", CMD, "60 fps"));
        assert!(g.refuse("run_command", CMD).is_some());
    }

    #[test]
    fn key_order_and_spacing_do_not_matter() {
        let mut g = RepeatGuard::default();
        g.ran("read_file", r#"{"path":"a","offset":1}"#, "x");
        g.ran("read_file", r#"{ "offset": 1, "path": "a" }"#, "x");
        assert!(g.refuse("read_file", r#"{"path":"a","offset":1}"#).is_some());
    }

    #[test]
    fn a_changing_result_keeps_running() {
        let mut g = RepeatGuard::default();
        for i in 0..10 {
            assert!(g.refuse("run_command", CMD).is_none());
            g.ran("run_command", CMD, &format!("building {i}%"));
        }
    }

    #[test]
    fn two_calls_in_turn_are_caught() {
        let (a, b) = (r#"{"command":"a"}"#, r#"{"command":"b"}"#);
        let mut g = RepeatGuard::default();
        for _ in 0..2 {
            g.ran("run_command", a, "A");
            g.ran("run_command", b, "B");
        }
        assert!(g.refuse("run_command", a).is_some());
        assert!(g.refuse("run_command", b).is_some());
    }

    #[test]
    fn something_new_in_between_lets_it_run_again() {
        let mut g = RepeatGuard::default();
        g.ran("run_command", CMD, "error: missing file");
        g.ran("run_command", CMD, "error: missing file");
        assert!(g.refuse("run_command", CMD).is_some());
        g.ran("write_file", r#"{"path":"f","content":"x"}"#, "wrote f");
        assert!(g.refuse("run_command", CMD).is_none());
    }

    #[test]
    fn winds_up_after_enough_refusals() {
        let mut g = RepeatGuard::default();
        g.ran("run_command", CMD, "x");
        g.ran("run_command", CMD, "x");
        for _ in 0..MAX_REFUSED {
            assert!(!g.exhausted());
            assert!(g.refuse("run_command", CMD).is_some());
        }
        assert!(g.exhausted());
    }

    #[test]
    fn many_ways_at_one_blocked_host_are_caught() {
        let mut g = FailureGuard::default();
        let tries = [
            ("run_command", r#"{"command":"curl.exe -sSL https://git.example.st/a/SHA256SUMS.txt"}"#, "exit_code: 35\n--- stdout ---\n--- stderr ---\ncurl: (35) schannel failed"),
            ("fetch_url", r#"{"url":"https://git.example.st/a/SHA256SUMS.txt"}"#, "error: could not load"),
            ("run_command", r#"{"command":"python -c \"import urllib.request; urllib.request.urlopen('https://GIT.example.st/x')\""}"#, "exit_code: 1\n--- stderr ---\nTraceback"),
            ("run_command", r#"{"command":"python -c \"import socket; s=socket.create_connection(('git.example.st',443))\""}"#, "exit_code: 1\n"),
        ];
        for (name, args, out) in tries {
            assert!(g.ran(name, args, out, false).is_none());
        }
        let note = g.ran("fetch_url", r#"{"url":"http://git.example.st/b"}"#, "error: blocked", false);
        assert!(note.is_some_and(|n| n.contains("git.example.st")));
        assert!(g.stuck().is_none());
        for _ in FAIL_NUDGE..FAIL_STOP {
            g.ran("fetch_url", r#"{"url":"http://git.example.st/b"}"#, "error: blocked", false);
        }
        assert!(g.stuck().is_some_and(|s| s.contains("git.example.st")));
    }

    #[test]
    fn a_script_counts_against_the_host_inside_it() {
        let mut g = FailureGuard::default();
        for i in 0..FAIL_NUDGE {
            let write = format!(r#"{{"path":"scripts/try{i}.ps1","content":"Invoke-WebRequest https://blocked.example.st/sums.txt"}}"#);
            assert!(g.ran("write_file", &write, "wrote it", false).is_none());
            let run = format!(r#"{{"command":"powershell -File W:\\p\\scripts\\try{i}.ps1"}}"#);
            let note = g.ran("run_command", &run, "exit_code: 0\n--- stdout ---\nERROR: The underlying connection was closed", false);
            assert_eq!(note.is_some(), i + 1 == FAIL_NUDGE, "try {i}");
        }
        let ok = r#"{"command":"powershell -File scripts\\try0.ps1"}"#;
        assert!(g.ran("run_command", ok, "exit_code: 0\nall good", false).is_none());
    }

    #[test]
    fn successes_and_other_targets_do_not_count() {
        let mut g = FailureGuard::default();
        for i in 0..20 {
            let args = format!(r#"{{"url":"https://site{i}.example.com/"}}"#);
            assert!(g.ran("fetch_url", &args, "error: 404", false).is_none());
            assert!(g.ran("run_command", r#"{"command":"cargo build"}"#, "exit_code: 0\nok", false).is_none());
        }
        assert!(g.stuck().is_none());
    }

    #[test]
    fn the_same_error_without_a_host_counts_as_one_target() {
        let mut g = FailureGuard::default();
        let mut noted = false;
        for i in 0..FAIL_STOP {
            let args = format!(r#"{{"command":"tool{i} --build"}}"#);
            let out = format!("exit_code: 1\n--- stderr ---\nerror: linker `link.exe` not found (code {i})");
            noted |= g.ran("run_command", &args, &out, false).is_some();
        }
        assert!(noted);
        assert!(g.stuck().is_some());
    }
}
