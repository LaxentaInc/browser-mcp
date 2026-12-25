use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    path::{Component, Path, PathBuf},
    time::Instant,
};
use tokio::process::Command;

/// single line entry emitted inside an edit diff payload for the tauri diff viewer
#[derive(Serialize, Clone, Debug)]
pub struct DiffLine {
    pub kind: String, // "ctx" | "del" | "add"
    pub old_line: Option<usize>,
    pub new_line: Option<usize>,
    pub text: String,
}

/// structured diff event emitted to the tauri frontend whenever connector::edit_file runs or previews
#[derive(Serialize, Clone, Debug)]
pub struct EditDiffEvent {
    pub id: String,
    pub path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub old_sha256: String,
    pub new_sha256: String,
    pub added: usize,
    pub removed: usize,
    pub lines: Vec<DiffLine>,
    pub timestamp_ms: u64,
}

/// captured result from running a shell command inside the workspace root
#[derive(Debug)]
pub struct CmdExecOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub duration_ms: u64,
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

/// computes the normalized relative parent directory key used by connector::read_file session caching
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

/// builds a contextual line-by-line diff payload around the spliced range for the tauri diff pane
pub fn build_edit_diff(
    id: String,
    path: String,
    start_line: usize,
    end_line: usize,
    old_sha256: String,
    new_sha256: String,
    all_old_lines: &[String],
    replacement_lines: &[String],
    timestamp_ms: u64,
) -> EditDiffEvent {
    let ctx_radius = 3usize;
    let zero_start = start_line.saturating_sub(1);
    let ctx_before_start = zero_start.saturating_sub(ctx_radius);
    let ctx_after_end = (end_line + ctx_radius).min(all_old_lines.len());

    let mut diff_lines = Vec::new();
    let mut old_ln = ctx_before_start + 1;
    let mut new_ln = ctx_before_start + 1;

    for line in &all_old_lines[ctx_before_start..zero_start] {
        diff_lines.push(DiffLine {
            kind: "ctx".into(),
            old_line: Some(old_ln),
            new_line: Some(new_ln),
            text: line.clone(),
        });
        old_ln += 1;
        new_ln += 1;
    }

    let removed_slice = &all_old_lines[zero_start..end_line];
    for line in removed_slice {
        diff_lines.push(DiffLine {
            kind: "del".into(),
            old_line: Some(old_ln),
            new_line: None,
            text: line.clone(),
        });
        old_ln += 1;
    }

    for line in replacement_lines {
        diff_lines.push(DiffLine {
            kind: "add".into(),
            old_line: None,
            new_line: Some(new_ln),
            text: line.clone(),
        });
        new_ln += 1;
    }

    for line in &all_old_lines[end_line..ctx_after_end] {
        diff_lines.push(DiffLine {
            kind: "ctx".into(),
            old_line: Some(old_ln),
            new_line: Some(new_ln),
            text: line.clone(),
        });
        old_ln += 1;
        new_ln += 1;
    }

    EditDiffEvent {
        id,
        path,
        start_line,
        end_line,
        old_sha256,
        new_sha256,
        added: replacement_lines.len(),
        removed: removed_slice.len(),
        lines: diff_lines,
        timestamp_ms,
    }
}

/// loads persisted permanently-allowed commands from app data json so allow-forever survives restarts
#[tracing::instrument(level = "info", skip_all, fields(path = %store_path.display()))]
pub fn load_allowed_cmds(store_path: &Path) -> Result<HashSet<String>, String> {
    if !store_path.exists() {
        return Ok(HashSet::new());
    }
    let raw = std::fs::read_to_string(store_path).map_err(|e| {
        let msg = format!("failed reading allowed_cmds at {}: {e}", store_path.display());
        tracing::error!("{msg}");
        msg
    })?;
    let vec: Vec<String> = serde_json::from_str(&raw).map_err(|e| {
        let msg = format!("failed parsing allowed_cmds json at {}: {e}", store_path.display());
        tracing::error!("{msg}");
        msg
    })?;
    Ok(vec.into_iter().collect())
}

/// persists permanently-allowed commands to app data json when the user clicks allow forever
#[tracing::instrument(level = "info", skip(cmds), fields(path = %store_path.display(), count = cmds.len()))]
pub fn save_allowed_cmds(store_path: &Path, cmds: &HashSet<String>) -> Result<(), String> {
    if let Some(parent) = store_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            let msg = format!("failed creating parent dir {}: {e}", parent.display());
            tracing::error!("{msg}");
            msg
        })?;
    }
    let mut sorted: Vec<&String> = cmds.iter().collect();
    sorted.sort();
    let payload = serde_json::to_string_pretty(&sorted).map_err(|e| {
        let msg = format!("failed serializing allowed_cmds: {e}");
        tracing::error!("{msg}");
        msg
    })?;
    std::fs::write(store_path, payload).map_err(|e| {
        let msg = format!("failed writing allowed_cmds to {}: {e}", store_path.display());
        tracing::error!("{msg}");
        msg
    })
}

/// executes a shell command inside the workspace root with a timeout and returns stdout, stderr, and exit code
#[tracing::instrument(level = "info", skip(root), fields(root = %root.display(), command = %command, timeout_secs))]
pub async fn run_shell_command(
    root: &Path,
    command: &str,
    timeout_secs: u64,
) -> Result<CmdExecOutput, String> {
    let started = Instant::now();

    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("powershell.exe");
        c.args(["-NoProfile", "-NonInteractive", "-Command", command]);
        c
    };

    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", command]);
        c
    };

    cmd.current_dir(root);

    let fut = cmd.output();
    let output = tokio::time::timeout(std::time::Duration::from_secs(timeout_secs), fut)
        .await
        .map_err(|_| {
            let msg = format!("command timed out after {timeout_secs}s: {command}");
            tracing::error!("{msg}");
            msg
        })?
        .map_err(|e| {
            let msg = format!("failed to spawn command '{command}': {e}");
            tracing::error!("{msg}");
            msg
        })?;

    let duration_ms = started.elapsed().as_millis() as u64;
    let exit_code = output.status.code().unwrap_or(-1);
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();

    tracing::info!(exit_code, duration_ms, "shell command finished");
    Ok(CmdExecOutput {
        exit_code,
        stdout,
        stderr,
        duration_ms,
    })
}
