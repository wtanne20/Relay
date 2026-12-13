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
                *s = Seen {
                    result,
                    same: 1,
                    progress,
                };
                false
            }
            None => {
                self.calls.insert(
                    key,
                    Seen {
                        result,
                        same: 1,
                        progress,
                    },
                );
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
        assert!(
            g.refuse("read_file", r#"{"path":"a","offset":1}"#)
                .is_some()
        );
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
}
