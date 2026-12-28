//! Path confinement. Every path the model supplies is resolved against the
//! project folder, canonicalized with dunce (which resolves symlinks and
//! junctions) and rejected unless it stays inside an allowed root.

use std::path::{Component, Path, PathBuf};

use anyhow::{Result, anyhow, bail};

#[derive(Debug, Clone)]
pub struct Sandbox {
    /// Canonical project folder (read/write).
    pub root: PathBuf,
    /// Canonical skill folders (read-only).
    pub read_only: Vec<PathBuf>,
    /// Folders and files outside the project that the user added to it.
    pub extra: Vec<Extra>,
}

/// A folder or file the user added to a project, resolved on this computer.
#[derive(Debug, Clone)]
pub struct Extra {
    /// Canonical path.
    pub path: PathBuf,
    /// A single file rather than a folder (and everything inside it).
    pub file: bool,
    /// The agent may change it too, not just read it.
    pub write: bool,
}

impl Extra {
    fn covers(&self, p: &Path) -> bool {
        if self.file { p == self.path } else { p.starts_with(&self.path) }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Access {
    Read,
    Write,
}

impl Sandbox {
    pub fn new(root: &Path, read_only: &[PathBuf]) -> Result<Self> {
        let root = dunce::canonicalize(root)
            .map_err(|e| anyhow!("project folder {}: {e}", root.display()))?;
        let read_only = read_only
            .iter()
            .filter_map(|p| dunce::canonicalize(p).ok())
            .collect();
        Ok(Self { root, read_only, extra: Vec::new() })
    }

    /// Adds the project's extra folders and files. Ones that no longer exist
    /// are left out (the system prompt says so).
    pub fn with_extra(mut self, paths: &[crate::db::ExtraPath]) -> Self {
        self.extra = paths
            .iter()
            .filter_map(|e| {
                let path = dunce::canonicalize(e.path.trim()).ok()?;
                Some(Extra { file: path.is_file(), path, write: e.write })
            })
            .collect();
        self
    }

    /// Lets the agent read these files too (attached files' saved text).
    /// Ones already allowed or missing are skipped.
    pub fn allow_read_files(&mut self, paths: impl IntoIterator<Item = PathBuf>) {
        for p in paths {
            let Ok(path) = dunce::canonicalize(&p) else { continue };
            if !self.extra.iter().any(|e| e.path == path) {
                self.extra.push(Extra { path, file: true, write: false });
            }
        }
    }

    fn allowed(&self, p: &Path, access: Access) -> bool {
        if p.starts_with(&self.root) {
            return true;
        }
        if self
            .extra
            .iter()
            .any(|e| (access == Access::Read || e.write) && e.covers(p))
        {
            return true;
        }
        access == Access::Read && self.read_only.iter().any(|r| p.starts_with(r))
    }

    /// Resolves a path that must already exist.
    pub fn resolve_existing(&self, input: &str, access: Access) -> Result<PathBuf> {
        let joined = self.join(input)?;
        let canon = dunce::canonicalize(&joined).map_err(|e| anyhow!("{input}: {e}"))?;
        if !self.allowed(&canon, access) {
            bail!("access denied: {input} is outside the project folder{}", self.denied_hint());
        }
        Ok(canon)
    }

    /// Resolves a path that may not exist yet (for writes). The deepest
    /// existing ancestor is canonicalized (following any symlinks) and must be
    /// inside the project; the remaining components may not contain `..`.
    pub fn resolve_for_write(&self, input: &str) -> Result<PathBuf> {
        let joined = self.join(input)?;
        if joined.exists() {
            let canon = dunce::canonicalize(&joined).map_err(|e| anyhow!("{input}: {e}"))?;
            if !self.allowed(&canon, Access::Write) {
                bail!("access denied: {input} is outside the project folder{}", self.denied_hint());
            }
            if canon.is_dir() {
                bail!("{input} is a directory");
            }
            return Ok(canon);
        }
        let mut existing = joined.as_path();
        let mut rest: Vec<&std::ffi::OsStr> = Vec::new();
        loop {
            if existing.exists() {
                break;
            }
            match (existing.file_name(), existing.parent()) {
                (Some(name), Some(parent)) => {
                    rest.push(name);
                    existing = parent;
                }
                _ => bail!("invalid path: {input}"),
            }
        }
        let mut canon = dunce::canonicalize(existing).map_err(|e| anyhow!("{input}: {e}"))?;
        if !self.allowed(&canon, Access::Write) {
            bail!("access denied: {input} is outside the project folder{}", self.denied_hint());
        }
        for part in rest.iter().rev() {
            canon.push(part);
        }
        if !self.allowed(&canon, Access::Write) {
            bail!("access denied: {input} is outside the project folder{}", self.denied_hint());
        }
        Ok(canon)
    }

    fn denied_hint(&self) -> &'static str {
        if self.extra.is_empty() { "" } else { " and the folders and files added to the project (or is read-only)" }
    }

    fn join(&self, input: &str) -> Result<PathBuf> {
        let input = input.trim();
        if input.is_empty() || input == "." {
            return Ok(self.root.clone());
        }
        let p = Path::new(input);
        // Reject Windows device paths and alternate data streams outright.
        if input.starts_with(r"\\?\") || input.starts_with(r"\\.\") {
            bail!("device paths are not allowed");
        }
        let without_drive = if input.len() >= 2 && input.as_bytes()[1] == b':' {
            &input[2..]
        } else {
            input
        };
        if without_drive.contains(':') {
            bail!("invalid path: {input}");
        }
        let joined = if p.is_absolute() {
            p.to_path_buf()
        } else {
            self.root.join(p)
        };
        // Lexically normalize so that "a/../../x" can't sneak past a missing
        // intermediate directory; canonicalize then handles symlinks.
        let mut out = PathBuf::new();
        for c in joined.components() {
            match c {
                Component::ParentDir => {
                    if !out.pop() {
                        bail!("invalid path: {input}");
                    }
                }
                Component::CurDir => {}
                other => out.push(other.as_os_str()),
            }
        }
        Ok(out)
    }

    /// Path shown back to the model: relative to the project when possible.
    pub fn display(&self, p: &Path) -> String {
        match p.strip_prefix(&self.root) {
            Ok(rel) if rel.as_os_str().is_empty() => ".".into(),
            Ok(rel) => rel.to_string_lossy().replace('\\', "/"),
            Err(_) => p.to_string_lossy().into_owned(),
        }
    }

    /// True if `p` (lexically normalized, absolute) is inside the project,
    /// or inside an added folder the agent may change.
    pub fn contains_lexical(&self, input: &str) -> bool {
        match self.join(input) {
            Ok(p) => {
                // Canonical form of the deepest part that exists (follows
                // symlinks and, on Windows, short 8.3 names like RUNNER~1).
                let p = canonical_prefix(&p);
                p.starts_with(&self.root) || self.extra.iter().any(|e| e.write && e.covers(&p))
            }
            Err(_) => false,
        }
    }
}

/// Canonicalizes the deepest existing ancestor of `p` and puts the missing
/// rest back on (unchanged when nothing of it exists).
fn canonical_prefix(p: &Path) -> PathBuf {
    let mut existing = p;
    let mut rest: Vec<&std::ffi::OsStr> = Vec::new();
    loop {
        if let Ok(mut canon) = dunce::canonicalize(existing) {
            for part in rest.iter().rev() {
                canon.push(part);
            }
            return canon;
        }
        match (existing.file_name(), existing.parent()) {
            (Some(name), Some(parent)) => {
                rest.push(name);
                existing = parent;
            }
            _ => return p.to_path_buf(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("relay-test-{name}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn confines_paths() {
        let base = tmp("sb");
        let proj = base.join("proj");
        std::fs::create_dir_all(proj.join("src")).unwrap();
        std::fs::write(proj.join("src/a.txt"), "x").unwrap();
        std::fs::write(base.join("secret.txt"), "s").unwrap();
        let sb = Sandbox::new(&proj, &[]).unwrap();

        assert!(sb.resolve_existing("src/a.txt", Access::Read).is_ok());
        assert!(
            sb.resolve_existing("src/../src/a.txt", Access::Read)
                .is_ok()
        );
        assert!(sb.resolve_existing("../secret.txt", Access::Read).is_err());
        assert!(
            sb.resolve_existing(base.join("secret.txt").to_str().unwrap(), Access::Read)
                .is_err()
        );
        assert!(sb.resolve_for_write("new/dir/file.txt").is_ok());
        assert!(sb.resolve_for_write("new/../../escape.txt").is_err());
        assert!(sb.resolve_for_write("../escape.txt").is_err());
        assert!(sb.contains_lexical("src"));
        assert!(!sb.contains_lexical(".."));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_escape() {
        let base = tmp("sl");
        let proj = base.join("proj");
        let outside = base.join("outside");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("s.txt"), "s").unwrap();
        std::os::unix::fs::symlink(&outside, proj.join("link")).unwrap();
        let sb = Sandbox::new(&proj, &[]).unwrap();
        assert!(sb.resolve_existing("link/s.txt", Access::Read).is_err());
        assert!(sb.resolve_for_write("link/new.txt").is_err());
        assert!(sb.resolve_for_write("link/s.txt").is_err());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn read_only_roots() {
        let base = tmp("ro");
        let proj = base.join("proj");
        let skills = base.join("skills");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::create_dir_all(&skills).unwrap();
        std::fs::write(skills.join("SKILL.md"), "x").unwrap();
        let sb = Sandbox::new(&proj, std::slice::from_ref(&skills)).unwrap();
        let p = skills.join("SKILL.md");
        assert!(
            sb.resolve_existing(p.to_str().unwrap(), Access::Read)
                .is_ok()
        );
        assert!(
            sb.resolve_existing(p.to_str().unwrap(), Access::Write)
                .is_err()
        );
        assert!(sb.resolve_for_write(p.to_str().unwrap()).is_err());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn attached_files_are_read_only() {
        let base = tmp("att");
        let proj = base.join("proj");
        let att = base.join("attachments");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::create_dir_all(&att).unwrap();
        std::fs::write(att.join("a.log.txt"), "log").unwrap();
        std::fs::write(att.join("other.txt"), "other").unwrap();
        let mut sb = Sandbox::new(&proj, &[]).unwrap();
        let a = att.join("a.log.txt");
        sb.allow_read_files([a.clone(), a.clone(), att.join("missing.txt")]);
        assert_eq!(sb.extra.len(), 1);
        let p = a.to_string_lossy().into_owned();
        assert!(sb.resolve_existing(&p, Access::Read).is_ok());
        assert!(sb.resolve_for_write(&p).is_err());
        // Other attachments stay out of reach.
        assert!(sb.resolve_existing(&att.join("other.txt").to_string_lossy(), Access::Read).is_err());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn extra_folders_and_files() {
        use crate::db::ExtraPath;
        let base = tmp("ex");
        let proj = base.join("proj");
        let docs = base.join("docs");
        let notes = base.join("notes");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::create_dir_all(docs.join("sub")).unwrap();
        std::fs::create_dir_all(&notes).unwrap();
        std::fs::write(docs.join("sub/a.md"), "a").unwrap();
        std::fs::write(base.join("one.txt"), "1").unwrap();
        std::fs::write(base.join("two.txt"), "2").unwrap();
        std::fs::write(base.join("secret.txt"), "s").unwrap();
        let s = |p: PathBuf| p.to_string_lossy().into_owned();
        let sb = Sandbox::new(&proj, &[]).unwrap().with_extra(&[
            ExtraPath { path: s(docs.clone()), write: false },
            ExtraPath { path: s(notes.clone()), write: true },
            ExtraPath { path: s(base.join("one.txt")), write: false },
            ExtraPath { path: s(base.join("two.txt")), write: true },
            ExtraPath { path: s(base.join("missing")), write: true },
        ]);
        assert_eq!(sb.extra.len(), 4);
        // Read-only folder: read anything inside, change nothing.
        let a = s(docs.join("sub/a.md"));
        assert!(sb.resolve_existing(&a, Access::Read).is_ok());
        assert!(sb.resolve_existing(&a, Access::Write).is_err());
        assert!(sb.resolve_for_write(&a).is_err());
        assert!(sb.resolve_for_write(&s(docs.join("new.md"))).is_err());
        assert!(!sb.contains_lexical(&a));
        // Writable folder: new files and changes are fine.
        assert!(sb.resolve_for_write(&s(notes.join("deep/new.md"))).is_ok());
        assert!(sb.contains_lexical(&s(notes.join("x"))));
        // Single files: only that file, never its neighbours.
        assert!(sb.resolve_existing(&s(base.join("one.txt")), Access::Read).is_ok());
        assert!(sb.resolve_for_write(&s(base.join("one.txt"))).is_err());
        assert!(sb.resolve_for_write(&s(base.join("two.txt"))).is_ok());
        assert!(sb.resolve_existing(&s(base.join("secret.txt")), Access::Read).is_err());
        assert!(sb.resolve_for_write(&s(base.join("three.txt"))).is_err());
        assert!(sb.resolve_existing(&s(base.clone()), Access::Read).is_err());
        // Escapes through ".." from an added folder are still caught.
        assert!(sb.resolve_existing(&format!("{}/../secret.txt", s(docs.clone())), Access::Read).is_err());
        assert!(sb.resolve_for_write(&format!("{}/../escape.txt", s(notes.clone()))).is_err());
        std::fs::remove_dir_all(&base).unwrap();
    }
}
