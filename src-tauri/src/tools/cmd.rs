use std::{collections::HashSet, path::Path, time::Instant};
use tokio::process::Command;

/// captured result from running a shell command inside the workspace root
#[derive(Debug)]
pub struct CmdExecOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub duration_ms: u64,
    pub killed: bool,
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

/// executes a shell command inside the workspace root with optional timeout and external kill support
#[tracing::instrument(level = "info", skip(root, kill_rx), fields(root = %root.display(), command = %command, ?timeout_secs))]
pub async fn run_shell_command_cancellable(
    root: &Path,
    command: &str,
    timeout_secs: Option<u64>,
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

    let sleep_fut = async {
        match timeout_secs {
            Some(secs) => tokio::time::sleep(std::time::Duration::from_secs(secs)).await,
            None => std::future::pending::<()>().await,
        }
    };
    tokio::pin!(sleep_fut);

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
        _ = &mut sleep_fut => {
            let secs = timeout_secs.unwrap_or(0);
            tracing::error!(command = %command, timeout_secs = secs, ?pid, "command timed out");
            kill_process_tree(pid, &mut child).await;
            let _ = stdout_task.abort();
            let _ = stderr_task.abort();
            return Err(format!("command timed out after {secs}s: {command}"));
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
