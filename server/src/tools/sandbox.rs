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
    /// True for the added file itself, or for the added folder and anything
    /// at any depth inside it.
    fn covers(&self, p: &Path) -> bool {
        if self.file {
            same_path(p, &self.path)
        } else {
            under(p, &self.path)
        }
    }
}

/// `p` is `base` or inside it, compared component by component (ignoring
/// case on Windows, where paths typed by the model may differ in case).
fn under(p: &Path, base: &Path) -> bool {
    if cfg!(windows) {
        let mut pc = p.components();
        for b in base.components() {
            match pc.next() {
                Some(c)
                    if c.as_os_str().to_string_lossy().to_lowercase()
                        == b.as_os_str().to_string_lossy().to_lowercase() => {}
                _ => return false,
            }
        }
        true
    } else {
        p.starts_with(base)
    }
}

fn same_path(a: &Path, b: &Path) -> bool {
    under(a, b) && under(b, a)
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
        Ok(Self {
            root,
            read_only,
            extra: Vec::new(),
        })
    }

    /// Adds the project's extra folders and files. Ones that no longer exist
    /// are left out (the system prompt says so).
    pub fn with_extra(mut self, paths: &[crate::db::ExtraPath]) -> Self {
        self.extra = paths
            .iter()
            .filter_map(|e| {
                let path = dunce::canonicalize(e.path.trim()).ok()?;
                Some(Extra {
                    file: path.is_file(),
                    path,
                    write: e.write,
                })
            })
            .collect();
        self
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

    /// True if the path as written (before links are followed) is inside an
    /// added folder. A folder the user added counts with everything in it,
    /// sub-folders that are links or junctions included, so those are not
    /// refused just because they point somewhere else on the disk.
    fn in_added_folder(&self, joined: &Path, access: Access) -> bool {
        self.extra
            .iter()
            .any(|e| !e.file && (access == Access::Read || e.write) && under(joined, &e.path))
    }

    /// A relative path the model gives is looked up in the project folder
    /// first; if nothing is there, in the added folders (models often list an
    /// added folder and then name what's in it relative to that folder).
    fn locate(&self, input: &str) -> Result<PathBuf> {
        let joined = self.join(input)?;
        let trimmed = input.trim();
        if joined.exists() || trimmed.is_empty() || Path::new(trimmed).is_absolute() {
            return Ok(joined);
        }
        let rel = match joined.strip_prefix(&self.root) {
            Ok(r) => r.to_path_buf(),
            Err(_) => return Ok(joined),
        };
        for e in self.extra.iter().filter(|e| !e.file) {
            let candidate = e.path.join(&rel);
            if candidate.exists() {
                return Ok(candidate);
            }
        }
        Ok(joined)
    }

    /// Resolves a path that must already exist.
    pub fn resolve_existing(&self, input: &str, access: Access) -> Result<PathBuf> {
        let joined = self.locate(input)?;
        let canon = dunce::canonicalize(&joined).map_err(|e| anyhow!("{input}: {e}"))?;
        if !self.allowed(&canon, access) && !self.in_added_folder(&joined, access) {
            bail!(
                "access denied: {input} is outside the project folder{}",
                self.denied_hint()
            );
        }
        Ok(canon)
    }

    /// Resolves a path that may not exist yet (for writes). The deepest
    /// existing ancestor is canonicalized (following any symlinks) and must be
    /// inside the project; the remaining components may not contain `..`.
    pub fn resolve_for_write(&self, input: &str) -> Result<PathBuf> {
        let joined = self.locate(input)?;
        let lexical_ok = self.in_added_folder(&joined, Access::Write);
        if joined.exists() {
            let canon = dunce::canonicalize(&joined).map_err(|e| anyhow!("{input}: {e}"))?;
            if !self.allowed(&canon, Access::Write) && !lexical_ok {
                bail!(
                    "access denied: {input} is outside the project folder{}",
                    self.denied_hint()
                );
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
        if !self.allowed(&canon, Access::Write) && !lexical_ok {
            bail!(
                "access denied: {input} is outside the project folder{}",
                self.denied_hint()
            );
        }
        for part in rest.iter().rev() {
            canon.push(part);
        }
        if !self.allowed(&canon, Access::Write) && !lexical_ok {
            bail!(
                "access denied: {input} is outside the project folder{}",
                self.denied_hint()
            );
        }
        Ok(canon)
    }

    fn denied_hint(&self) -> &'static str {
        if self.extra.is_empty() {
            ""
        } else {
            " and the folders and files added to the project (or is read-only)"
        }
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
                if self.in_added_folder(&p, Access::Write) {
                    return true;
                }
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
            ExtraPath {
                path: s(docs.clone()),
                write: false,
            },
            ExtraPath {
                path: s(notes.clone()),
                write: true,
            },
            ExtraPath {
                path: s(base.join("one.txt")),
                write: false,
            },
            ExtraPath {
                path: s(base.join("two.txt")),
                write: true,
            },
            ExtraPath {
                path: s(base.join("missing")),
                write: true,
            },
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
        assert!(
            sb.resolve_existing(&s(base.join("one.txt")), Access::Read)
                .is_ok()
        );
        assert!(sb.resolve_for_write(&s(base.join("one.txt"))).is_err());
        assert!(sb.resolve_for_write(&s(base.join("two.txt"))).is_ok());
        assert!(
            sb.resolve_existing(&s(base.join("secret.txt")), Access::Read)
                .is_err()
        );
        assert!(sb.resolve_for_write(&s(base.join("three.txt"))).is_err());
        assert!(sb.resolve_existing(&s(base.clone()), Access::Read).is_err());
        // Escapes through ".." from an added folder are still caught.
        assert!(
            sb.resolve_existing(&format!("{}/../secret.txt", s(docs.clone())), Access::Read)
                .is_err()
        );
        assert!(
            sb.resolve_for_write(&format!("{}/../escape.txt", s(notes.clone())))
                .is_err()
        );
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn added_folders_include_everything_inside() {
        use crate::db::ExtraPath;
        let base = tmp("deep");
        let proj = base.join("proj");
        let docs = base.join("docs");
        let notes = base.join("notes");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::create_dir_all(docs.join("a/b/c")).unwrap();
        std::fs::create_dir_all(notes.join("x/y")).unwrap();
        std::fs::write(docs.join("a/b/c/deep.md"), "d").unwrap();
        std::fs::write(notes.join("x/y/n.md"), "n").unwrap();
        let s = |p: PathBuf| p.to_string_lossy().into_owned();
        let sb = Sandbox::new(&proj, &[]).unwrap().with_extra(&[
            ExtraPath {
                path: s(docs.clone()),
                write: false,
            },
            ExtraPath {
                path: s(notes.clone()),
                write: true,
            },
        ]);
        // Sub-folders at any depth can be listed and read.
        assert!(
            sb.resolve_existing(&s(docs.join("a")), Access::Read)
                .is_ok()
        );
        assert!(
            sb.resolve_existing(&s(docs.join("a/b/c")), Access::Read)
                .is_ok()
        );
        assert!(
            sb.resolve_existing(&s(docs.join("a/b/c/deep.md")), Access::Read)
                .is_ok()
        );
        // ...and changed, created and made in a writable folder.
        assert!(
            sb.resolve_existing(&s(notes.join("x/y/n.md")), Access::Write)
                .is_ok()
        );
        assert!(sb.resolve_for_write(&s(notes.join("x/y/n.md"))).is_ok());
        assert!(sb.resolve_for_write(&s(notes.join("x/y/z/new.md"))).is_ok());
        assert!(sb.contains_lexical(&s(notes.join("x/y"))));
        // A path relative to an added folder is found there when the project
        // has nothing by that name.
        let found = sb.resolve_existing("a/b/c/deep.md", Access::Read).unwrap();
        assert!(found.ends_with("docs/a/b/c/deep.md"), "{found:?}");
        let found = sb.resolve_for_write("x/y/n.md").unwrap();
        assert!(found.ends_with("notes/x/y/n.md"), "{found:?}");
        // New files with a relative path still go to the project folder.
        assert!(
            sb.resolve_for_write("x/new.md")
                .unwrap()
                .starts_with(&sb.root)
        );
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn linked_folders_inside_an_added_folder_count() {
        use crate::db::ExtraPath;
        let base = tmp("exlink");
        let proj = base.join("proj");
        let docs = base.join("docs");
        let elsewhere = base.join("elsewhere");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::create_dir_all(&docs).unwrap();
        std::fs::create_dir_all(elsewhere.join("sub")).unwrap();
        std::fs::write(elsewhere.join("sub/e.md"), "e").unwrap();
        std::fs::write(base.join("secret.txt"), "s").unwrap();
        std::os::unix::fs::symlink(&elsewhere, docs.join("linked")).unwrap();
        let s = |p: PathBuf| p.to_string_lossy().into_owned();
        let sb = Sandbox::new(&proj, &[]).unwrap().with_extra(&[ExtraPath {
            path: s(docs.clone()),
            write: false,
        }]);
        assert!(
            sb.resolve_existing(&s(docs.join("linked/sub/e.md")), Access::Read)
                .is_ok()
        );
        assert!(
            sb.resolve_existing(&s(docs.join("linked/sub/e.md")), Access::Write)
                .is_err()
        );
        assert!(
            sb.resolve_for_write(&s(docs.join("linked/new.md")))
                .is_err()
        );
        // Going up out of the link is still outside.
        assert!(
            sb.resolve_existing(
                &format!("{}/linked/../../secret.txt", s(docs.clone())),
                Access::Read
            )
            .is_err()
        );
        assert!(
            sb.resolve_existing(&s(elsewhere.join("sub/e.md")), Access::Read)
                .is_err()
        );
        std::fs::remove_dir_all(&base).unwrap();
    }
}
