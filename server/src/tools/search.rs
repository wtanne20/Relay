//! search_files: find text in the project's files, or files by name,
//! without a shell command. Read-only, so it never asks for approval, and it
//! works the same on Windows and Linux (small models write poor
//! `Select-String` and `grep` lines, and every command may need an OK).
//!
//! Walks like ripgrep: `.gitignore` and hidden folders are respected, build
//! and dependency folders are skipped, binary and very large files are left
//! out, and the output is capped so one search can't flood the context.

use std::path::Path;
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow, bail};
use regex::{Regex, RegexBuilder};
use serde_json::Value;

use super::{Access, Sandbox};

/// Matches returned when the model doesn't ask for a number.
const DEFAULT_MATCHES: usize = 50;
/// Most matches one search returns.
const MAX_MATCHES: usize = 200;
/// Files bigger than this aren't searched for text.
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
/// A matching line longer than this is cut around the match.
const MAX_LINE_CHARS: usize = 240;
/// Most lines of context around each match.
const MAX_CONTEXT: usize = 5;
/// A search stops after this long and says so.
const TIME_LIMIT: Duration = Duration::from_secs(20);
/// Folders never searched, even without a .gitignore.
const SKIP_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "__pycache__",
    ".venv",
    "venv",
    "dist",
    "build",
    "obj",
    ".git",
    ".next",
    ".gradle",
    ".idea",
    ".vs",
];

/// The tool definition shown to the model.
pub fn definition() -> Value {
    serde_json::json!({
        "type": "function",
        "function": {
            "name": "search_files",
            "description": "Search the project's files for text, or find files by name. Much faster than opening files one by one: use it to find where something is defined or used before reading. Skips .gitignore'd files, build and dependency folders, and binary files. Returns path:line: text for each match.",
            "parameters": {
                "type": "object",
                "properties": {
                    "pattern": {"type": "string", "description": "Text or regular expression to look for inside files, e.g. 'fn parse_config' or 'TODO|FIXME'. Leave it out to list files by name only (with glob)."},
                    "glob": {"type": "string", "description": "Only files whose name or relative path matches, e.g. '*.rs', '*.{ts,tsx}' or 'src/**/test_*.py'."},
                    "path": {"type": "string", "description": "Folder (or file) to search, relative to the project root. Default '.'."},
                    "case_sensitive": {"type": "boolean", "description": "Default: case-insensitive unless the pattern has a capital letter."},
                    "context": {"type": "integer", "description": "Lines to show before and after each match (0-5, default 0)."},
                    "max_results": {"type": "integer", "description": "Most matches to return (default 50, at most 200)."}
                }
            }
        }
    })
}

/// Search options, read from the tool's arguments.
#[derive(Debug, Clone)]
pub struct SearchArgs {
    pub pattern: Option<String>,
    pub glob: Option<String>,
    pub path: String,
    pub case_sensitive: Option<bool>,
    pub context: usize,
    pub max_results: usize,
}

impl SearchArgs {
    pub fn parse(args: &Value) -> Result<Self> {
        let s = |k: &str| {
            args.get(k)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string)
        };
        let pattern = args
            .get("pattern")
            .and_then(Value::as_str)
            .filter(|p| !p.is_empty())
            .map(str::to_string);
        let glob = s("glob");
        if pattern.is_none() && glob.is_none() {
            bail!("give a pattern to search for, a glob to find files by name, or both");
        }
        Ok(Self {
            pattern,
            glob,
            path: s("path").unwrap_or_else(|| ".".into()),
            case_sensitive: args.get("case_sensitive").and_then(Value::as_bool),
            context: args
                .get("context")
                .and_then(Value::as_u64)
                .map(|n| (n as usize).min(MAX_CONTEXT))
                .unwrap_or(0),
            max_results: args
                .get("max_results")
                .and_then(Value::as_u64)
                .map(|n| (n as usize).clamp(1, MAX_MATCHES))
                .unwrap_or(DEFAULT_MATCHES),
        })
    }
}

/// Runs a search inside the sandbox. Blocking: call it from
/// `spawn_blocking`.
pub fn search(sandbox: &Sandbox, args: &SearchArgs) -> Result<String> {
    let start = sandbox.resolve_existing(&args.path, Access::Read)?;
    let matcher = match &args.pattern {
        Some(p) => Some(build_regex(p, args.case_sensitive)?),
        None => None,
    };
    let glob = match &args.glob {
        Some(g) => Some(build_glob(g)?),
        None => None,
    };
    let began = Instant::now();
    let mut out = String::new();
    let mut matches = 0usize;
    let mut files_with = 0usize;
    let mut files_seen = 0usize;
    let mut more = false;
    let mut timed_out = false;

    let mut walker = ignore::WalkBuilder::new(&start);
    walker
        .hidden(true)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .ignore(true)
        .parents(true)
        .require_git(false)
        .follow_links(false)
        .sort_by_file_path(|a, b| a.cmp(b))
        .filter_entry(|e| {
            !(e.file_type().is_some_and(|t| t.is_dir())
                && e.depth() > 0
                && SKIP_DIRS
                    .iter()
                    .any(|d| e.file_name().eq_ignore_ascii_case(d)))
        });
    for entry in walker.build() {
        if began.elapsed() > TIME_LIMIT {
            timed_out = true;
            break;
        }
        let Ok(entry) = entry else { continue };
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        let path = entry.path();
        let rel = relative(&start, path);
        if let Some(g) = &glob
            && !g.matches(&rel)
        {
            continue;
        }
        files_seen += 1;
        let shown = sandbox.display(path);
        let Some(re) = &matcher else {
            // Finding files by name.
            if matches >= args.max_results {
                more = true;
                break;
            }
            matches += 1;
            out.push_str(&shown);
            out.push('\n');
            continue;
        };
        if entry.metadata().map(|m| m.len()).unwrap_or(0) > MAX_FILE_BYTES {
            continue;
        }
        let Ok(bytes) = std::fs::read(path) else {
            continue;
        };
        if bytes.iter().take(8000).any(|b| *b == 0) {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        let lines: Vec<&str> = text.lines().collect();
        let hits: Vec<usize> = lines
            .iter()
            .enumerate()
            .filter(|(_, l)| re.is_match(l))
            .map(|(i, _)| i)
            .collect();
        if hits.is_empty() {
            continue;
        }
        files_with += 1;
        let mut last_shown: Option<usize> = None;
        for &i in &hits {
            if matches >= args.max_results {
                more = true;
                break;
            }
            matches += 1;
            let from = i.saturating_sub(args.context);
            let to = (i + args.context).min(lines.len() - 1);
            if args.context > 0 && last_shown.is_some_and(|l| from > l + 1) {
                out.push_str("--\n");
            }
            for (j, line) in lines.iter().enumerate().take(to + 1).skip(from) {
                if last_shown.is_some_and(|l| j <= l) {
                    continue;
                }
                let sep = if j == i { ':' } else { '-' };
                out.push_str(&format!("{shown}{sep}{}{sep} {}\n", j + 1, clip(line, re)));
                last_shown = Some(j);
            }
        }
        if more {
            break;
        }
    }

    let what = if matcher.is_some() { "match" } else { "file" };
    if matches == 0 {
        let mut s = match (&args.pattern, &args.glob) {
            (Some(p), _) => format!("No matches for {p:?}"),
            (None, Some(g)) => format!("No files match {g:?}"),
            (None, None) => unreachable!(),
        };
        s.push_str(&format!(
            " in {} ({files_seen} files searched).",
            sandbox.display(&start)
        ));
        if matcher.is_some() {
            s.push_str(" Try a shorter or case-insensitive pattern, or a different path or glob.");
        }
        if timed_out {
            s.push_str(
                " The search stopped early because it took too long; narrow it with path or glob.",
            );
        }
        return Ok(s);
    }
    let mut header = if matcher.is_some() {
        format!(
            "{matches} {what}{} in {files_with} file{}",
            if matches == 1 { "" } else { "es" },
            plural(files_with)
        )
    } else {
        format!("{matches} {what}{}", plural(matches))
    };
    if more {
        header.push_str(&format!(
            " (stopped at {}; narrow the search with path or glob, or raise max_results)",
            args.max_results
        ));
    }
    if timed_out {
        header.push_str(" (stopped early: the search took too long; narrow it with path or glob)");
    }
    Ok(format!("{header}\n{out}"))
}

fn plural(n: usize) -> &'static str {
    if n == 1 { "" } else { "s" }
}

/// A regular expression, or the literal text when it isn't a valid one
/// (models often send `foo(` or `a[0]` meaning the text itself).
fn build_regex(pattern: &str, case_sensitive: Option<bool>) -> Result<Regex> {
    let insensitive = match case_sensitive {
        Some(cs) => !cs,
        None => !pattern.chars().any(char::is_uppercase),
    };
    let build = |p: &str| {
        RegexBuilder::new(p)
            .case_insensitive(insensitive)
            .size_limit(1 << 20)
            .build()
    };
    match build(pattern) {
        Ok(re) => Ok(re),
        Err(_) => build(&regex::escape(pattern)).map_err(|e| anyhow!("bad pattern: {e}")),
    }
}

/// A file-name filter: `*.rs`, `*.{ts,tsx}`, `src/**/*.py`. A glob without
/// a `/` matches the file name; one with a `/` matches the relative path.
pub struct Glob {
    re: Regex,
    by_path: bool,
}

impl Glob {
    pub fn matches(&self, rel: &str) -> bool {
        if self.by_path {
            self.re.is_match(rel)
        } else {
            let name = rel.rsplit('/').next().unwrap_or(rel);
            self.re.is_match(name)
        }
    }
}

pub fn build_glob(glob: &str) -> Result<Glob> {
    let g = glob.trim().replace('\\', "/");
    let g = g.trim_start_matches("./");
    let by_path = g.contains('/');
    let mut re = String::from("^");
    let chars: Vec<char> = g.chars().collect();
    let mut i = 0;
    let mut in_brace = false;
    while i < chars.len() {
        let c = chars[i];
        match c {
            '*' if chars.get(i + 1) == Some(&'*') => {
                // `**/` matches any number of folders, including none.
                if chars.get(i + 2) == Some(&'/') {
                    re.push_str("(?:.*/)?");
                    i += 3;
                    continue;
                }
                re.push_str(".*");
                i += 2;
                continue;
            }
            '*' => re.push_str("[^/]*"),
            '?' => re.push_str("[^/]"),
            '{' => {
                in_brace = true;
                re.push_str("(?:");
            }
            '}' if in_brace => {
                in_brace = false;
                re.push(')');
            }
            ',' if in_brace => re.push('|'),
            c => re.push_str(&regex::escape(&c.to_string())),
        }
        i += 1;
    }
    re.push('$');
    let re = RegexBuilder::new(&re)
        .case_insensitive(cfg!(windows))
        .build()
        .map_err(|e| anyhow!("bad glob {glob:?}: {e}"))?;
    Ok(Glob { re, by_path })
}

/// Most entries in the project map.
const MAP_ENTRIES: usize = 120;

/// A short outline of a project folder for the system prompt: folders and
/// files two levels deep (skipping what search skips), so a chat can start
/// work without listing folders first. `None` for an empty or missing folder.
/// Blocking.
pub fn project_map(root: &Path) -> Option<String> {
    let mut walker = ignore::WalkBuilder::new(root);
    walker
        .hidden(true)
        .git_ignore(true)
        .git_global(false)
        .require_git(false)
        .parents(true)
        .follow_links(false)
        .max_depth(Some(2))
        .sort_by_file_path(|a, b| a.cmp(b))
        .filter_entry(|e| {
            !(e.file_type().is_some_and(|t| t.is_dir())
                && e.depth() > 0
                && SKIP_DIRS
                    .iter()
                    .any(|d| e.file_name().eq_ignore_ascii_case(d)))
        });
    // Top-level entries first come out in path order; keep folders before
    // files at each level, and count what's left out per folder.
    let mut top: Vec<(bool, String)> = Vec::new();
    let mut inner: std::collections::BTreeMap<String, Vec<(bool, String)>> = Default::default();
    for entry in walker.build().flatten() {
        if entry.depth() == 0 {
            continue;
        }
        let is_dir = entry.file_type().is_some_and(|t| t.is_dir());
        let name = entry.file_name().to_string_lossy().into_owned();
        if entry.depth() == 1 {
            top.push((is_dir, name));
        } else if let Some(parent) = entry.path().parent().and_then(|p| p.file_name()) {
            inner
                .entry(parent.to_string_lossy().into_owned())
                .or_default()
                .push((is_dir, name));
        }
    }
    if top.is_empty() {
        return None;
    }
    let order = |v: &mut Vec<(bool, String)>| {
        v.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| a.1.to_lowercase().cmp(&b.1.to_lowercase()))
        })
    };
    order(&mut top);
    let mut out = String::new();
    let budget_inner = MAP_ENTRIES.saturating_sub(top.len()).max(20);
    let per_dir = (budget_inner / top.iter().filter(|t| t.0).count().max(1)).clamp(3, 15);
    for (shown, (is_dir, name)) in top.iter().enumerate() {
        if shown >= MAP_ENTRIES {
            out.push_str(&format!("... {} more\n", top.len() - shown));
            break;
        }
        if !*is_dir {
            out.push_str(&format!("{name}\n"));
            continue;
        }
        out.push_str(&format!("{name}/\n"));
        if let Some(children) = inner.get_mut(name) {
            order(children);
            for (d, c) in children.iter().take(per_dir) {
                out.push_str(&format!("  {c}{}\n", if *d { "/" } else { "" }));
            }
            if children.len() > per_dir {
                out.push_str(&format!("  ... {} more\n", children.len() - per_dir));
            }
        }
    }
    Some(out)
}

/// The path below the search folder, with `/` separators.
fn relative(base: &Path, path: &Path) -> String {
    path.strip_prefix(base)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

/// A long line cut to a window around its first match.
fn clip(line: &str, re: &Regex) -> String {
    let line = line.trim_end();
    if line.chars().count() <= MAX_LINE_CHARS {
        return line.to_string();
    }
    let at = re.find(line).map(|m| m.start()).unwrap_or(0);
    let chars: Vec<(usize, char)> = line.char_indices().collect();
    let pos = chars.iter().position(|(b, _)| *b >= at).unwrap_or(0);
    let from = pos.saturating_sub(MAX_LINE_CHARS / 3);
    let to = (from + MAX_LINE_CHARS).min(chars.len());
    let mut s: String = chars[from..to].iter().map(|(_, c)| c).collect();
    if from > 0 {
        s.insert(0, '…');
    }
    if to < chars.len() {
        s.push('…');
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn project() -> (tempdir::Dir, Sandbox) {
        let dir = tempdir::Dir::new();
        let root = dir.path();
        std::fs::create_dir_all(root.join("src/util")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(root.join("ignored")).unwrap();
        std::fs::write(root.join(".gitignore"), "ignored/\n").unwrap();
        std::fs::write(
            root.join("src/main.rs"),
            "fn main() {\n    parse_config();\n}\n",
        )
        .unwrap();
        std::fs::write(
            root.join("src/util/config.rs"),
            "// Config\npub fn parse_config() -> Config {\n    todo!()\n}\n",
        )
        .unwrap();
        std::fs::write(root.join("src/app.ts"), "export const parse_config = 1;\n").unwrap();
        std::fs::write(root.join("node_modules/pkg/index.js"), "parse_config\n").unwrap();
        std::fs::write(root.join("ignored/x.rs"), "parse_config\n").unwrap();
        std::fs::write(root.join("blob.bin"), b"parse_config\0\0\0").unwrap();
        let sb = Sandbox::new(root, &[]).unwrap();
        (dir, sb)
    }

    fn run(sb: &Sandbox, args: Value) -> String {
        search(sb, &SearchArgs::parse(&args).unwrap()).unwrap()
    }

    #[test]
    fn finds_text_and_skips_ignored() {
        let (_d, sb) = project();
        let out = run(&sb, json!({"pattern": "parse_config"}));
        assert!(out.starts_with("3 matches in 3 files"), "{out}");
        assert!(out.contains("src/main.rs:2: "), "{out}");
        assert!(
            out.contains("src/util/config.rs:2: pub fn parse_config"),
            "{out}"
        );
        assert!(!out.contains("node_modules"));
        assert!(!out.contains("ignored/"));
        assert!(!out.contains("blob.bin"));
    }

    #[test]
    fn glob_path_and_literal_fallback() {
        let (_d, sb) = project();
        let out = run(&sb, json!({"pattern": "parse_config(", "glob": "*.rs"}));
        assert!(out.starts_with("2 matches in 2 files"), "{out}");
        let out = run(&sb, json!({"glob": "*.{ts,rs}", "path": "src/util"}));
        assert!(out.starts_with("1 file\n"), "{out}");
        let out = run(&sb, json!({"glob": "src/**/*.rs"}));
        assert!(out.starts_with("2 files"), "{out}");
    }

    #[test]
    fn smart_case_context_and_misses() {
        let (_d, sb) = project();
        let out = run(&sb, json!({"pattern": "Config", "glob": "config.rs"}));
        assert!(out.starts_with("2 matches"), "{out}");
        let out = run(&sb, json!({"pattern": "todo", "context": 1}));
        assert!(out.contains("config.rs-2- pub fn"), "{out}");
        assert!(out.contains("config.rs:3:     todo!()"), "{out}");
        let out = run(&sb, json!({"pattern": "nothing_here"}));
        assert!(out.starts_with("No matches"), "{out}");
        assert!(SearchArgs::parse(&json!({})).is_err());
        assert!(sb.resolve_existing("../", Access::Read).is_err());
    }

    #[test]
    fn map_outlines_the_project() {
        let (d, _sb) = project();
        let map = project_map(d.path()).unwrap();
        assert!(
            map.starts_with("src/\n  util/\n  app.ts\n  main.rs\n"),
            "{map}"
        );
        assert!(map.contains("blob.bin"));
        assert!(
            !map.contains("node_modules") && !map.contains("ignored"),
            "{map}"
        );
    }

    #[test]
    fn caps_results() {
        let (_d, sb) = project();
        let out = run(&sb, json!({"pattern": "parse_config", "max_results": 1}));
        assert!(out.contains("stopped at 1"), "{out}");
    }

    /// A throwaway folder, removed when dropped.
    mod tempdir {
        pub struct Dir(std::path::PathBuf);
        impl Dir {
            pub fn new() -> Self {
                let p = std::env::temp_dir().join(format!("relay-search-{}", uuid::Uuid::new_v4()));
                std::fs::create_dir_all(&p).unwrap();
                Self(dunce::canonicalize(&p).unwrap())
            }
            pub fn path(&self) -> &std::path::Path {
                &self.0
            }
        }
        impl Drop for Dir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
    }
}
