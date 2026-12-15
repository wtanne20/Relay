//! The text work behind read_file and edit_file, shared by this PC's tools
//! and a linked computer's (`relay host`), so the model sees the same
//! behaviour wherever a project lives.
//!
//! Local models often get an edit almost right: a tab for spaces, one
//! indent level off, a trailing space, or the line numbers read_file shows
//! copied into old_text. Each of those is accepted here when the match is
//! still unique, and a real miss says where the closest text is, so the
//! retry is right instead of the model guessing again.

use anyhow::{Result, bail};

/// read_file's text: numbered lines (`  12\t...`), optionally a range.
pub fn format_read(text: &str, start: Option<usize>, end: Option<usize>) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let total = lines.len();
    if total == 0 {
        return "(empty file)".into();
    }
    let ranged = start.is_some() || end.is_some();
    let s = start.unwrap_or(1).max(1);
    let e = end.unwrap_or(total).min(total);
    if s > total {
        return format!("(file has {total} lines)");
    }
    let width = e.to_string().len().max(4);
    let mut out = String::new();
    if ranged {
        out.push_str(&format!("[lines {s}-{e} of {total}]\n"));
    }
    for (i, line) in lines.iter().enumerate().take(e).skip(s - 1) {
        out.push_str(&format!("{:>width$}\t{line}\n", i + 1));
    }
    out
}

/// What [`apply`] changed.
#[derive(Debug, PartialEq)]
pub struct Applied {
    pub text: String,
    pub replaced: usize,
    /// How the match was found when it wasn't exact, for the reply.
    pub note: Option<&'static str>,
}

/// Replaces `old` with `new` in `original`: once (it must be unique), or
/// every time with `all`.
pub fn apply(original: &str, old: &str, new: &str, all: bool) -> Result<Applied> {
    if old.is_empty() {
        bail!("old_text must not be empty");
    }
    let crlf = original.contains("\r\n");
    // Work in \n; put \r\n back at the end if the file used it.
    let text = if crlf {
        original.replace("\r\n", "\n")
    } else {
        original.to_string()
    };
    let mut old = old.replace("\r\n", "\n");
    let mut new = new.replace("\r\n", "\n");
    let mut note = None;
    if !text.contains(&old)
        && let (Some(o), n) = (strip_line_numbers(&old), strip_line_numbers(&new))
    {
        old = o;
        if let Some(n) = n {
            new = n;
        }
        note = Some("the line numbers from read_file were left out of old_text");
    }
    let count = text.matches(&old).count();
    let (updated, replaced) = match count {
        0 => match fuzzy(&text, &old, &new) {
            Fuzzy::One(updated) => {
                note = Some("matched ignoring differences in spaces and indentation");
                (updated, 1)
            }
            Fuzzy::Many(n) => bail!(
                "old_text was not found exactly, and ignoring spaces it appears {n} times; copy it exactly from read_file and include more surrounding lines"
            ),
            Fuzzy::None => bail!("old_text was not found.{}", nearest(&text, &old)),
        },
        1 => (text.replacen(&old, &new, 1), 1),
        n if all => (text.replace(&old, &new), n),
        n => bail!(
            "old_text appears {n} times{}; include more surrounding lines so it is unique, or set replace_all to change every one",
            lines_of(&text, &old)
        ),
    };
    let updated = if crlf {
        updated.replace('\n', "\r\n")
    } else {
        updated
    };
    Ok(Applied {
        text: updated,
        replaced,
        note,
    })
}

/// `old` without read_file's `  12\t` prefixes, when every line has one.
fn strip_line_numbers(s: &str) -> Option<String> {
    let mut out = Vec::new();
    let mut any = false;
    for line in s.split('\n') {
        if line.is_empty() {
            out.push(line);
            continue;
        }
        let t = line.trim_start_matches(' ');
        let digits = t.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 || t.as_bytes().get(digits) != Some(&b'\t') {
            return None;
        }
        any = true;
        out.push(&t[digits + 1..]);
    }
    any.then(|| out.join("\n"))
}

enum Fuzzy {
    One(String),
    Many(usize),
    None,
}

/// Finds `old` line by line, comparing lines without their leading and
/// trailing whitespace. With one match, those lines are replaced by `new`,
/// re-indented by the difference between the file's indentation and the
/// model's.
fn fuzzy(text: &str, old: &str, new: &str) -> Fuzzy {
    let old_lines: Vec<&str> = trim_blank_edges(old.split('\n').collect());
    if old_lines.is_empty() || old_lines.iter().all(|l| l.trim().is_empty()) {
        return Fuzzy::None;
    }
    let lines: Vec<&str> = text.split('\n').collect();
    let want: Vec<&str> = old_lines.iter().map(|l| l.trim()).collect();
    let mut found = Vec::new();
    if lines.len() >= want.len() {
        for i in 0..=lines.len() - want.len() {
            if lines[i..i + want.len()]
                .iter()
                .zip(&want)
                .all(|(a, b)| a.trim() == *b)
            {
                found.push(i);
            }
        }
    }
    match found.len() {
        0 => Fuzzy::None,
        1 => {
            let at = found[0];
            // Indentation: what the model wrote vs. what the file has, on
            // the first non-blank line.
            let first = old_lines
                .iter()
                .position(|l| !l.trim().is_empty())
                .unwrap_or(0);
            let theirs = indent(old_lines[first]);
            let ours = indent(lines[at + first]);
            let new_lines: Vec<String> = trim_blank_edges(new.split('\n').collect())
                .into_iter()
                .map(|l| {
                    if l.trim().is_empty() {
                        String::new()
                    } else if let Some(rest) = l.strip_prefix(theirs) {
                        format!("{ours}{rest}")
                    } else {
                        l.to_string()
                    }
                })
                .collect();
            let mut out: Vec<String> = lines[..at].iter().map(|s| s.to_string()).collect();
            out.extend(new_lines);
            out.extend(lines[at + want.len()..].iter().map(|s| s.to_string()));
            Fuzzy::One(out.join("\n"))
        }
        n => Fuzzy::Many(n),
    }
}

fn trim_blank_edges(mut v: Vec<&str>) -> Vec<&str> {
    while v.first().is_some_and(|l| l.trim().is_empty()) {
        v.remove(0);
    }
    while v.last().is_some_and(|l| l.trim().is_empty()) {
        v.pop();
    }
    v
}

fn indent(line: &str) -> &str {
    &line[..line.len() - line.trim_start().len()]
}

/// " (lines 3, 9 and 14)" for a repeated old_text.
fn lines_of(text: &str, old: &str) -> String {
    let at: Vec<String> = text
        .match_indices(old)
        .take(6)
        .map(|(i, _)| (text[..i].matches('\n').count() + 1).to_string())
        .collect();
    if at.is_empty() {
        String::new()
    } else {
        format!(" (starting on lines {})", at.join(", "))
    }
}

/// Where the closest text to `old` is, with the file's real lines, so the
/// model can copy them exactly.
fn nearest(text: &str, old: &str) -> String {
    let lines: Vec<&str> = text.split('\n').collect();
    let want: Vec<&str> = old
        .split('\n')
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if want.is_empty() || lines.is_empty() {
        return String::new();
    }
    // Score each start line by how well old's lines match the file's
    // lines from there on, one for one (blank lines skipped).
    let mut best = (0usize, 0usize);
    for i in 0..lines.len() {
        let here: Vec<&str> = lines[i..]
            .iter()
            .map(|l| l.trim())
            .filter(|l| !l.is_empty())
            .take(want.len())
            .collect();
        let score: usize = want.iter().zip(&here).map(|(w, l)| similarity(l, w)).sum();
        if score > best.1 {
            best = (i, score);
        }
    }
    // Under a third of the characters in common: nothing close.
    let size: usize = want.iter().map(|w| w.len()).sum();
    if best.1 * 3 < size {
        return " Nothing in the file looks close to it: read the file again (it may have changed) and copy the exact text.".into();
    }
    let from = best.0.saturating_sub(2);
    let to = (best.0 + want.len() + 2).min(lines.len());
    let width = to.to_string().len().max(4);
    let mut s = format!(
        " The closest text is around line {}; copy old_text exactly from these lines (without the line numbers):\n",
        best.0 + 1
    );
    for (i, l) in lines.iter().enumerate().take(to).skip(from) {
        s.push_str(&format!("{:>width$}\t{l}\n", i + 1));
    }
    s
}

/// Characters two lines share at the start plus at the end: cheap, and
/// enough to find "the same line, a little different".
fn similarity(a: &str, b: &str) -> usize {
    if a == b {
        return a.len() * 2;
    }
    let pre = a.bytes().zip(b.bytes()).take_while(|(x, y)| x == y).count();
    let suf = a
        .bytes()
        .rev()
        .zip(b.bytes().rev())
        .take_while(|(x, y)| x == y)
        .count();
    (pre + suf).min(a.len().min(b.len()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const FILE: &str =
        "fn main() {\n    let x = 1;\n    if x > 0 {\n        println!(\"hi\");\n    }\n}\n";

    #[test]
    fn exact_and_crlf() {
        let a = apply(FILE, "let x = 1;", "let x = 2;", false).unwrap();
        assert!(a.text.contains("let x = 2;"));
        assert_eq!(a.note, None);
        let crlf = FILE.replace('\n', "\r\n");
        let a = apply(
            &crlf,
            "if x > 0 {\n        println!",
            "if x > 1 {\n        println!",
            false,
        )
        .unwrap();
        assert!(a.text.contains("if x > 1 {\r\n        println!"));
        assert!(!a.text.contains("\r\r"));
    }

    #[test]
    fn indentation_is_forgiven() {
        // The model dropped one indent level.
        let a = apply(
            FILE,
            "if x > 0 {\n    println!(\"hi\");\n}",
            "if x > 0 {\n    println!(\"hello\");\n    return;\n}",
            false,
        )
        .unwrap();
        assert!(a.note.is_some());
        assert!(
            a.text.contains(
                "    if x > 0 {\n        println!(\"hello\");\n        return;\n    }\n}"
            ),
            "{}",
            a.text
        );
    }

    #[test]
    fn line_numbers_are_dropped() {
        let read = format_read(FILE, Some(2), Some(2));
        let numbered = read.lines().nth(1).unwrap();
        assert_eq!(numbered, "   2\t    let x = 1;");
        let a = apply(FILE, numbered, "   2\t    let x = 5;", false).unwrap();
        assert!(a.text.contains("    let x = 5;\n"), "{}", a.text);
    }

    #[test]
    fn repeats_and_replace_all() {
        let f = "a = 1\nb = 1\nc = 1\n";
        let e = apply(f, "= 1", "= 2", false).unwrap_err().to_string();
        assert!(e.contains("3 times") && e.contains("lines 1, 2, 3"), "{e}");
        let a = apply(f, "= 1", "= 2", true).unwrap();
        assert_eq!(a.text, "a = 2\nb = 2\nc = 2\n");
        assert_eq!(a.replaced, 3);
    }

    #[test]
    fn misses_point_at_the_closest_lines() {
        let e = apply(FILE, "println!(\"hello\");", "x", false)
            .unwrap_err()
            .to_string();
        assert!(e.contains("around line 4"), "{e}");
        assert!(e.contains("   4\t        println!(\"hi\");"), "{e}");
        let e = apply(FILE, "completely unrelated words here", "x", false)
            .unwrap_err()
            .to_string();
        assert!(e.contains("Nothing in the file looks close"), "{e}");
    }

    #[test]
    fn read_format() {
        assert_eq!(format_read("a\nb\n", None, None), "   1\ta\n   2\tb\n");
        assert_eq!(format_read("a\nb\n", Some(5), None), "(file has 2 lines)");
        assert_eq!(format_read("", None, None), "(empty file)");
    }
}
