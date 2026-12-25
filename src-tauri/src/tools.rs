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
    pub killed: bool,
}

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

/// terminates a spawned child process tree on windows or unix when cancelled or timed out
async fn kill_process_tree(pid: Option<u32>, child: &mut tokio::process::Child) {
    #[cfg(target_os = "windows")]
    if let Some(p) = pid {
        let _ = Command::new("taskkill")
            .args(["/F", "/T", "/PID", &p.to_string()])
            .output()
            .await;
    }
    if let Err(e) = child.kill().await {
        tracing::warn!(error = %e, "child.kill() returned error after termination");
    }
}

/// executes a shell command inside the workspace root with timeout and external kill support
#[tracing::instrument(level = "info", skip(root, kill_rx), fields(root = %root.display(), command = %command, timeout_secs))]
pub async fn run_shell_command_cancellable(
    root: &Path,
    command: &str,
    timeout_secs: u64,
    mut kill_rx: tokio::sync::oneshot::Receiver<()>,
) -> Result<CmdExecOutput, String> {
    use std::process::Stdio;
    use tokio::io::AsyncReadExt;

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

    cmd.current_dir(root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| {
        let msg = format!("failed to spawn command '{command}': {e}");
        tracing::error!("{msg}");
        msg
    })?;

    let pid = child.id();
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();

    let stdout_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(ref mut out) = stdout_pipe {
            let _ = out.read_to_end(&mut buf).await;
        }
        buf
    });
    let stderr_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(ref mut err) = stderr_pipe {
            let _ = err.read_to_end(&mut buf).await;
        }
        buf
    });

    let sleep = tokio::time::sleep(std::time::Duration::from_secs(timeout_secs));
    tokio::pin!(sleep);

    let (status, killed) = tokio::select! {
        res = child.wait() => {
            let st = res.map_err(|e| {
                let msg = format!("wait failed for '{command}': {e}");
                tracing::error!("{msg}");
                msg
            })?;
            (Some(st), false)
        }
        _ = &mut kill_rx => {
            tracing::warn!(command = %command, ?pid, "command killed by user or agent");
            kill_process_tree(pid, &mut child).await;
            (None, true)
        }
        _ = &mut sleep => {
            tracing::error!(command = %command, timeout_secs, ?pid, "command timed out");
            kill_process_tree(pid, &mut child).await;
            let _ = stdout_task.abort();
            let _ = stderr_task.abort();
            return Err(format!("command timed out after {timeout_secs}s: {command}"));
        }
    };

    let stdout_bytes = stdout_task.await.unwrap_or_default();
    let stderr_bytes = stderr_task.await.unwrap_or_default();
    let duration_ms = started.elapsed().as_millis() as u64;
    let exit_code = status.and_then(|s| s.code()).unwrap_or(-1);
    let stdout = String::from_utf8_lossy(&stdout_bytes).into_owned();
    let stderr = String::from_utf8_lossy(&stderr_bytes).into_owned();

    tracing::info!(exit_code, duration_ms, killed, "shell command finished");
    Ok(CmdExecOutput {
        exit_code,
        stdout,
        stderr,
        duration_ms,
        killed,
    })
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
