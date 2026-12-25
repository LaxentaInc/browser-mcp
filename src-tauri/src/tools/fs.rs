use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::{Component, Path, PathBuf};

/// single directory entry returned to the tauri workspace file tree
#[derive(Serialize, Clone, Debug)]
pub struct WorkspaceEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
}

/// file preview payload returned when opening a file inside the tauri smol ide viewer
#[derive(Serialize, Clone, Debug)]
pub struct WorkspaceFilePreview {
    pub path: String,
    pub sha256: String,
    pub total_lines: usize,
    pub content: String,
    pub truncated: bool,
}

/// resolves a relative path inside the workspace root and rejects any traversal outside it
#[tracing::instrument(level = "debug", skip(root), fields(root = %root.display(), rel = %rel))]
pub fn resolve_jailed_path(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let root_canon = root.canonicalize().map_err(|e| {
        let msg = format!("bad workspace root {}: {e}", root.display());
        tracing::error!("{msg}");
        msg
    })?;
    let rel_path = PathBuf::from(rel);

    if rel_path.is_absolute()
        || rel_path
            .components()
            .any(|c| matches!(c, Component::ParentDir))
    {
        let msg = format!("path escape rejected for {rel}");
        tracing::warn!("{msg}");
        return Err(msg);
    }

    let full = root_canon.join(rel_path);
    let canon = full.canonicalize().map_err(|e| {
        let msg = format!("stat failed for {}: {e}", full.display());
        tracing::warn!("{msg}");
        msg
    })?;

    if !canon.starts_with(&root_canon) {
        let msg = format!("resolved path {} escapes repo root", canon.display());
        tracing::warn!("{msg}");
        return Err(msg);
    }
    Ok(canon)
}

/// computes the normalized relative parent directory key used by connector::files::read_file session caching
pub fn relative_dir_key(root: &Path, canon_file: &Path) -> String {
    let root_canon = root.canonicalize().unwrap_or_else(|e| {
        tracing::warn!("failed to canonicalize root {}: {e}", root.display());
        root.to_path_buf()
    });
    let parent = canon_file.parent().unwrap_or(&root_canon);
    match parent.strip_prefix(&root_canon) {
        Ok(p) => {
            let s = p.to_string_lossy().replace('\\', "/");
            if s.is_empty() {
                ".".into()
            } else {
                s
            }
        }
        Err(e) => {
            tracing::warn!("strip_prefix failed for {}: {e}", parent.display());
            ".".into()
        }
    }
}

/// computes lowercase hex sha256 digest used by edit_file optimistic concurrency checks
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// lists entries inside a jailed workspace directory, sorting directories before files and skipping heavy build dirs
#[tracing::instrument(level = "debug", skip(root), fields(root = %root.display(), rel_dir = %rel_dir))]
pub fn list_workspace_entries(root: &Path, rel_dir: &str) -> Result<Vec<WorkspaceEntry>, String> {
    let target = if rel_dir.trim().is_empty() || rel_dir.trim() == "." {
        root.canonicalize().map_err(|e| format!("bad root: {e}"))?
    } else {
        resolve_jailed_path(root, rel_dir.trim())?
    };

    let root_canon = root.canonicalize().map_err(|e| format!("bad root: {e}"))?;
    let read_dir = std::fs::read_dir(&target).map_err(|e| {
        let msg = format!("failed reading dir {}: {e}", target.display());
        tracing::warn!("{msg}");
        msg
    })?;

    let skip = ["node_modules", "target", ".git", "dist"];
    let mut entries = Vec::new();

    for item in read_dir {
        let entry = match item {
            Ok(e) => e,
            Err(e) => {
                tracing::warn!("dir entry error: {e}");
                continue;
            }
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        if skip.contains(&name.as_str()) {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(e) => {
                tracing::warn!(name = %name, "metadata error: {e}");
                continue;
            }
        };
        let full = entry.path();
        let rel = full
            .strip_prefix(&root_canon)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| name.clone());

        entries.push(WorkspaceEntry {
            name,
            path: rel,
            is_dir: meta.is_dir(),
            size: if meta.is_file() { meta.len() } else { 0 },
        });
    }

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(entries)
}

/// reads a jailed workspace file for the tauri smol ide viewer, capping output at 512kb
#[tracing::instrument(level = "debug", skip(root), fields(root = %root.display(), rel_path = %rel_path))]
pub fn read_workspace_preview(root: &Path, rel_path: &str) -> Result<WorkspaceFilePreview, String> {
    let canon = resolve_jailed_path(root, rel_path)?;
    let bytes = std::fs::read(&canon).map_err(|e| {
        let msg = format!("failed reading {}: {e}", canon.display());
        tracing::warn!("{msg}");
        msg
    })?;

    let max_bytes = 512 * 1024;
    let truncated = bytes.len() > max_bytes;
    let slice = if truncated { &bytes[..max_bytes] } else { &bytes[..] };
    let sha256 = sha256_hex(&bytes);
    let content = String::from_utf8_lossy(slice).into_owned();
    let total_lines = content.lines().count();

    Ok(WorkspaceFilePreview {
        path: rel_path.to_string(),
        sha256,
        total_lines,
        content,
        truncated,
    })
}
