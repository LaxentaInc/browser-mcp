use crate::tools::{
    build_edit_diff, relative_dir_key, resolve_jailed_path, run_shell_command_cancellable,
    save_allowed_cmds, sha256_hex, EditDiffEvent,
};
use axum::{
    extract::{Query, State},
    http::{Method, StatusCode},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    net::SocketAddr,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use tauri::{AppHandle, Emitter};
use tokio::sync::{oneshot, Mutex};
use tower_http::cors::{AllowOrigin, CorsLayer};

const ALLOWED_ORIGINS: [&str; 3] = [
    "https://gemini.google.com",
    "https://claude.ai",
    "https://chat.mistral.ai",
];

/// decision returned from tauri ui when a gated read, edit, or command is resolved
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ApprovalDecision {
    pub approved: bool,
    pub scope: String, // "once" | "session" | "forever" | "deny"
}

/// live handle for an in-flight shell command so tauri ui or /cmd/kill can terminate it
pub struct RunningCmdHandle {
    pub id: String,
    pub command: String,
    pub scope: String,
    pub started_at_ms: u64,
    pub kill_tx: Option<oneshot::Sender<()>>,
}

/// snapshot returned by /cmd/status and get_running_cmds
#[derive(Serialize, Clone, Debug)]
pub struct CmdStatusSnapshot {
    pub id: String,
    pub command: String,
    pub status: String, // "running" | "done" | "killed" | "error"
    pub scope: String,
    pub started_at_ms: u64,
    pub elapsed_ms: u64,
    pub exit_code: Option<i32>,
    pub stdout: Option<String>,
    pub stderr: Option<String>,
    pub error: Option<String>,
}

/// shared bridge state accessed by both axum http handlers and tauri ipc commands in lib.rs
#[derive(Clone)]
pub struct BridgeState {
    pub app: AppHandle,
    pub root: Arc<Mutex<PathBuf>>,
    pub pending: Arc<Mutex<HashMap<String, oneshot::Sender<ApprovalDecision>>>>,
    pub approved_dirs: Arc<Mutex<HashSet<String>>>,
    pub session_cmds: Arc<Mutex<HashSet<String>>>,
    pub forever_cmds: Arc<Mutex<HashSet<String>>>,
    pub running_cmds: Arc<Mutex<HashMap<String, RunningCmdHandle>>>,
    pub finished_cmds: Arc<Mutex<HashMap<String, CmdStatusSnapshot>>>,
    pub forever_cmds_path: PathBuf,
    pub auto_read_in_approved_dirs: Arc<AtomicBool>,
    pub auto_approve_edits: Arc<AtomicBool>,
    pub auto_send_in_fast_mode: Arc<AtomicBool>,
    pub auto_accept_cmds: Arc<AtomicBool>,
}

#[derive(Deserialize)]
pub struct ReadRequest {
    pub path: String,
    pub origin: Option<String>,
    pub start_line: Option<usize>,
    pub end_line: Option<usize>,
    pub meta_only: Option<bool>,
}

#[derive(Serialize)]
pub struct ReadResponse {
    pub ok: bool,
    pub path: String,
    pub total_lines: Option<usize>,
    pub start_line: Option<usize>,
    pub end_line: Option<usize>,
    pub meta_only: bool,
    pub sha256: Option<String>,
    pub content: Option<String>,
    pub error: Option<String>,
}

#[derive(Deserialize)]
pub struct EditRequest {
    pub path: String,
    pub origin: Option<String>,
    pub expected_sha256: String,
    pub start_line: usize,
    pub end_line: usize,
    pub replacement: String,
}

#[derive(Serialize)]
pub struct EditResponse {
    pub ok: bool,
    pub path: String,
    pub new_sha256: Option<String>,
    pub total_lines: Option<usize>,
    pub error: Option<String>,
}

#[derive(Deserialize)]
pub struct CmdRequest {
    pub command: String,
    pub origin: Option<String>,
    pub timeout_secs: Option<u64>,
    pub background: Option<bool>,
}

#[derive(Serialize)]
pub struct CmdResponse {
    pub ok: bool,
    pub id: Option<String>,
    pub status: Option<String>,
    pub command: String,
    pub exit_code: Option<i32>,
    pub stdout: Option<String>,
    pub stderr: Option<String>,
    pub duration_ms: Option<u64>,
    pub error: Option<String>,
}

#[derive(Deserialize)]
pub struct CmdStatusQuery {
    pub id: Option<String>,
}

#[derive(Deserialize)]
pub struct CmdKillRequest {
    pub id: String,
}

#[derive(Serialize)]
pub struct CmdKillResponse {
    pub ok: bool,
    pub id: String,
    pub error: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct PendingApprovalEvent {
    pub id: String,
    pub path: String,
    pub origin: String,
    pub kind: String, // "read" | "edit" | "cmd"
    pub dir: String,
    pub command: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct CmdOutputEvent {
    pub id: String,
    pub command: String,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub duration_ms: u64,
    pub scope: String,
    pub timestamp_ms: u64,
}

#[derive(Serialize, Clone)]
pub struct BridgeActivityEvent {
    pub id: String,
    pub kind: String, // "read" | "edit" | "cmd"
    pub target: String,
    pub status: String, // "ok" | "denied" | "error"
    pub detail: String,
    pub timestamp_ms: u64,
}

#[derive(Serialize, Clone)]
pub struct BridgeModePayload {
    pub mode: String, // "safe" | "fast"
    pub auto_read_dirs: bool,
    pub auto_approve_edits: bool,
    pub auto_send: bool,
    pub auto_accept_cmds: bool,
    pub root: String,
}

#[derive(Deserialize)]
pub struct SetModeRequest {
    pub mode: Option<String>,
    pub auto_send: Option<bool>,
    pub auto_accept_cmds: Option<bool>,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn new_id() -> String {
    format!(
        "{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    )
}

/// helper to emit tauri events without silently discarding ipc failures
fn emit_loud<S: Serialize + Clone>(app: &AppHandle, event: &str, payload: S) {
    if let Err(e) = app.emit(event, payload) {
        tracing::error!(event, error = %e, "failed to emit tauri event");
    }
}

/// builds current bridge mode snapshot shared with both tauri frontend and browser extension
pub async fn current_mode_payload(state: &BridgeState) -> BridgeModePayload {
    let fast = state.auto_approve_edits.load(Ordering::Relaxed);
    let auto_send = state.auto_send_in_fast_mode.load(Ordering::Relaxed);
    let auto_accept_cmds = state.auto_accept_cmds.load(Ordering::Relaxed);
    let root = state.root.lock().await.to_string_lossy().into_owned();
    BridgeModePayload {
        mode: if fast { "fast".into() } else { "safe".into() },
        auto_read_dirs: state.auto_read_in_approved_dirs.load(Ordering::Relaxed),
        auto_approve_edits: fast,
        auto_send,
        auto_accept_cmds,
        root,
    }
}

/// spawns the localhost axum bridge server on 127.0.0.1:49300 inside tauri's async runtime
pub fn spawn_connector(state: BridgeState) {
    tauri::async_runtime::spawn(async move {
        let cors = CorsLayer::new()
            .allow_origin(AllowOrigin::predicate(|origin, _| {
                origin
                    .to_str()
                    .map(|s| ALLOWED_ORIGINS.contains(&s))
                    .unwrap_or(false)
            }))
            .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
            .allow_headers([axum::http::header::CONTENT_TYPE]);

        let router = Router::new()
            .route("/health", get(health))
            .route("/mode", get(get_mode).post(set_mode_http))
            .route("/read", post(read_file))
            .route("/edit", post(edit_file))
            .route("/cmd", post(exec_cmd))
            .route("/cmd/status", get(cmd_status_http))
            .route("/cmd/kill", post(cmd_kill_http))
            .layer(cors)
            .with_state(state);

        let addr = SocketAddr::from(([127, 0, 0, 1], 49300));
        let listener = match tokio::net::TcpListener::bind(addr).await {
            Ok(l) => l,
            Err(e) => {
                tracing::error!(%addr, error = %e, "failed to bind bridge listener");
                panic!("failed to bind {addr}: {e}");
            }
        };

        tracing::info!(%addr, "bridge listening");
        if let Err(e) = axum::serve(listener, router).await {
            tracing::error!(error = %e, "connector server exited unexpectedly");
        }
    });
}

#[tracing::instrument(level = "debug")]
async fn health() -> &'static str {
    "ok"
}

#[tracing::instrument(level = "debug", skip(state))]
async fn get_mode(State(state): State<BridgeState>) -> Json<BridgeModePayload> {
    Json(current_mode_payload(&state).await)
}

#[tracing::instrument(level = "info", skip(state, req))]
async fn set_mode_http(
    State(state): State<BridgeState>,
    Json(req): Json<SetModeRequest>,
) -> Json<BridgeModePayload> {
    if let Some(m) = req.mode {
        let is_fast = m == "fast";
        state.auto_approve_edits.store(is_fast, Ordering::Relaxed);
    }
    if let Some(auto_send) = req.auto_send {
        state
            .auto_send_in_fast_mode
            .store(auto_send, Ordering::Relaxed);
    }
    if let Some(auto_cmds) = req.auto_accept_cmds {
        state.auto_accept_cmds.store(auto_cmds, Ordering::Relaxed);
    }

    let payload = current_mode_payload(&state).await;
    emit_loud(&state.app, "bridge-mode-updated", payload.clone());
    Json(payload)
}

fn err_read_response(path: String, meta_only: bool, error: String) -> ReadResponse {
    ReadResponse {
        ok: false,
        path,
        total_lines: None,
        start_line: None,
        end_line: None,
        meta_only,
        sha256: None,
        content: None,
        error: Some(error),
    }
}

#[tracing::instrument(level = "info", skip(state), fields(kind = %kind, dir = %dir))]
async fn request_approval(
    state: &BridgeState,
    label_path: String,
    origin: Option<String>,
    kind: &str,
    dir: String,
    command: Option<String>,
) -> ApprovalDecision {
    let id = new_id();
    let (tx, rx) = oneshot::channel::<ApprovalDecision>();
    state.pending.lock().await.insert(id.clone(), tx);

    emit_loud(
        &state.app,
        "read-approval-request",
        PendingApprovalEvent {
            id: id.clone(),
            path: label_path,
            origin: origin.unwrap_or_else(|| "unknown".into()),
            kind: kind.into(),
            dir: dir.clone(),
            command,
        },
    );

    let decision = match rx.await {
        Ok(d) => d,
        Err(e) => {
            tracing::warn!(id = %id, error = %e, "approval channel dropped before decision");
            ApprovalDecision {
                approved: false,
                scope: "deny".into(),
            }
        }
    };

    tracing::info!(id = %id, kind, approved = decision.approved, scope = %decision.scope, "approval resolved");

    if decision.approved && kind == "read" {
        state.approved_dirs.lock().await.insert(dir);
        let mut v: Vec<String> = state.approved_dirs.lock().await.iter().cloned().collect();
        v.sort();
        emit_loud(&state.app, "session-dirs-updated", v);
    }

    decision
}

#[tracing::instrument(level = "info", skip(state, req), fields(path = %req.path))]
async fn read_file(
    State(state): State<BridgeState>,
    Json(req): Json<ReadRequest>,
) -> (StatusCode, Json<ReadResponse>) {
    let id = new_id();
    let meta_only = req.meta_only.unwrap_or(false);
    let root = state.root.lock().await.clone();

    let canon = match resolve_jailed_path(&root, &req.path) {
        Ok(p) => p,
        Err(e) => {
            emit_loud(
                &state.app,
                "bridge-activity",
                BridgeActivityEvent {
                    id,
                    kind: "read".into(),
                    target: req.path.clone(),
                    status: "error".into(),
                    detail: e.clone(),
                    timestamp_ms: now_ms(),
                },
            );
            return (
                StatusCode::BAD_REQUEST,
                Json(err_read_response(req.path, meta_only, e)),
            );
        }
    };

    let dir_key = relative_dir_key(&root, &canon);
    let fast_mode = state.auto_approve_edits.load(Ordering::Relaxed);
    let auto_dir = state.auto_read_in_approved_dirs.load(Ordering::Relaxed)
        && state.approved_dirs.lock().await.contains(&dir_key);

    if !fast_mode && !auto_dir {
        let decision =
            request_approval(&state, req.path.clone(), req.origin, "read", dir_key, None).await;
        if !decision.approved {
            emit_loud(
                &state.app,
                "bridge-activity",
                BridgeActivityEvent {
                    id,
                    kind: "read".into(),
                    target: req.path.clone(),
                    status: "denied".into(),
                    detail: "denied in Tauri UI".into(),
                    timestamp_ms: now_ms(),
                },
            );
            return (
                StatusCode::FORBIDDEN,
                Json(err_read_response(
                    req.path,
                    meta_only,
                    "denied in Tauri UI".into(),
                )),
            );
        }
    }

    match std::fs::read_to_string(&canon) {
        Ok(content) => {
            let hash = sha256_hex(content.as_bytes());
            let lines: Vec<&str> = content.lines().collect();
            let total_lines = lines.len();

            let (slice_content, out_start, out_end) = if meta_only {
                (None, None, None)
            } else if total_lines == 0 {
                (Some(String::new()), Some(0), Some(0))
            } else {
                let start = req.start_line.unwrap_or(1).max(1).min(total_lines);
                let end = req
                    .end_line
                    .unwrap_or(total_lines)
                    .max(start)
                    .min(total_lines);

                let numbered = (start..=end)
                    .map(|ln| format!("{ln}: {}", lines[ln - 1]))
                    .collect::<Vec<_>>()
                    .join("\n");

                (Some(numbered), Some(start), Some(end))
            };

            let detail = match (out_start, out_end) {
                (Some(s), Some(e)) => format!("L{s}..{e} ({total_lines} total)"),
                _ => format!("meta ({total_lines} lines)"),
            };

            emit_loud(
                &state.app,
                "bridge-activity",
                BridgeActivityEvent {
                    id,
                    kind: "read".into(),
                    target: req.path.clone(),
                    status: "ok".into(),
                    detail,
                    timestamp_ms: now_ms(),
                },
            );

            (
                StatusCode::OK,
                Json(ReadResponse {
                    ok: true,
                    path: req.path,
                    total_lines: Some(total_lines),
                    start_line: out_start,
                    end_line: out_end,
                    meta_only,
                    sha256: Some(hash),
                    content: slice_content,
                    error: None,
                }),
            )
        }
        Err(e) => {
            let msg = format!("read failed for {}: {e}", canon.display());
            tracing::error!("{msg}");
            emit_loud(
                &state.app,
                "bridge-activity",
                BridgeActivityEvent {
                    id,
                    kind: "read".into(),
                    target: req.path.clone(),
                    status: "error".into(),
                    detail: msg.clone(),
                    timestamp_ms: now_ms(),
                },
            );
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(err_read_response(req.path, meta_only, msg)),
            )
        }
    }
}

#[tracing::instrument(level = "info", skip(state, req), fields(path = %req.path, start = req.start_line, end = req.end_line))]
async fn edit_file(
    State(state): State<BridgeState>,
    Json(req): Json<EditRequest>,
) -> (StatusCode, Json<EditResponse>) {
    let id = new_id();
    let root = state.root.lock().await.clone();

    let canon = match resolve_jailed_path(&root, &req.path) {
        Ok(p) => p,
        Err(e) => {
            emit_loud(
                &state.app,
                "bridge-activity",
                BridgeActivityEvent {
                    id,
                    kind: "edit".into(),
                    target: req.path.clone(),
                    status: "error".into(),
                    detail: e.clone(),
                    timestamp_ms: now_ms(),
                },
            );
            return (
                StatusCode::BAD_REQUEST,
                Json(EditResponse {
                    ok: false,
                    path: req.path,
                    new_sha256: None,
                    total_lines: None,
                    error: Some(e),
                }),
            );
        }
    };

    let dir_key = relative_dir_key(&root, &canon);
    let auto_edit = state.auto_approve_edits.load(Ordering::Relaxed);
    if !auto_edit {
        let label = format!("EDIT {} ({}..{})", req.path, req.start_line, req.end_line);
        let decision = request_approval(&state, label, req.origin, "edit", dir_key, None).await;
        if !decision.approved {
            emit_loud(
                &state.app,
                "bridge-activity",
                BridgeActivityEvent {
                    id,
                    kind: "edit".into(),
                    target: req.path.clone(),
                    status: "denied".into(),
                    detail: "denied in Tauri UI".into(),
                    timestamp_ms: now_ms(),
                },
            );
            return (
                StatusCode::FORBIDDEN,
                Json(EditResponse {
                    ok: false,
                    path: req.path,
                    new_sha256: None,
                    total_lines: None,
                    error: Some("denied in Tauri UI".into()),
                }),
            );
        }
    }

    let original = match std::fs::read_to_string(&canon) {
        Ok(s) => s,
        Err(e) => {
            let msg = format!("failed reading {}: {e}", canon.display());
            tracing::error!("{msg}");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(EditResponse {
                    ok: false,
                    path: req.path,
                    new_sha256: None,
                    total_lines: None,
                    error: Some(msg),
                }),
            );
        }
    };

    let current_hash = sha256_hex(original.as_bytes());
    if current_hash != req.expected_sha256 {
        let msg = format!(
            "sha256 mismatch (expected {}, current {}) - re-read file before editing",
            req.expected_sha256, current_hash
        );
        tracing::warn!(path = %req.path, "{msg}");
        emit_loud(
            &state.app,
            "bridge-activity",
            BridgeActivityEvent {
                id,
                kind: "edit".into(),
                target: req.path.clone(),
                status: "error".into(),
                detail: msg.clone(),
                timestamp_ms: now_ms(),
            },
        );
        return (
            StatusCode::CONFLICT,
            Json(EditResponse {
                ok: false,
                path: req.path,
                new_sha256: Some(current_hash),
                total_lines: None,
                error: Some(msg),
            }),
        );
    }

    let had_crlf = original.contains("\r\n");
    let had_trailing_newline = original.ends_with('\n');
    let mut lines: Vec<String> = original.lines().map(|l| l.to_string()).collect();

    if req.start_line == 0 || req.end_line < req.start_line || req.end_line > lines.len() {
        let msg = format!(
            "invalid line range {}..{} for file with {} lines",
            req.start_line,
            req.end_line,
            lines.len()
        );
        tracing::warn!(path = %req.path, "{msg}");
        return (
            StatusCode::BAD_REQUEST,
            Json(EditResponse {
                ok: false,
                path: req.path,
                new_sha256: Some(current_hash),
                total_lines: Some(lines.len()),
                error: Some(msg),
            }),
        );
    }

    let replacement_lines: Vec<String> = if req.replacement.is_empty() {
        Vec::new()
    } else {
        req.replacement.lines().map(|l| l.to_string()).collect()
    };

    let old_lines_snapshot = lines.clone();
    lines.splice((req.start_line - 1)..req.end_line, replacement_lines.clone());

    let joiner = if had_crlf { "\r\n" } else { "\n" };
    let mut updated = lines.join(joiner);
    if had_trailing_newline && !updated.is_empty() {
        updated.push_str(joiner);
    }

    if let Err(e) = std::fs::write(&canon, updated.as_bytes()) {
        let msg = format!("failed writing {}: {e}", canon.display());
        tracing::error!("{msg}");
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(EditResponse {
                ok: false,
                path: req.path,
                new_sha256: None,
                total_lines: None,
                error: Some(msg),
            }),
        );
    }

    let new_hash = sha256_hex(updated.as_bytes());
    let total_lines = updated.lines().count();
    let ts = now_ms();

    let diff_event: EditDiffEvent = build_edit_diff(
        id.clone(),
        req.path.clone(),
        req.start_line,
        req.end_line,
        current_hash,
        new_hash.clone(),
        &old_lines_snapshot,
        &replacement_lines,
        ts,
    );

    let detail = format!(
        "L{}..{} (+{} -{})",
        req.start_line, req.end_line, diff_event.added, diff_event.removed
    );

    emit_loud(&state.app, "edit-diff", diff_event);
    emit_loud(
        &state.app,
        "bridge-activity",
        BridgeActivityEvent {
            id,
            kind: "edit".into(),
            target: req.path.clone(),
            status: "ok".into(),
            detail,
            timestamp_ms: ts,
        },
    );

    (
        StatusCode::OK,
        Json(EditResponse {
            ok: true,
            path: req.path,
            new_sha256: Some(new_hash),
            total_lines: Some(total_lines),
            error: None,
        }),
    )
}

/// runs a permitted command while registering its kill handle in running_cmds and recording final status
#[tracing::instrument(level = "info", skip(state, root), fields(id = %id, command = %cmd_trimmed, scope = %scope))]
async fn run_tracked_cmd(
    state: BridgeState,
    id: String,
    root: PathBuf,
    cmd_trimmed: String,
    scope: String,
    timeout: u64,
) -> (StatusCode, Json<CmdResponse>) {
    let started_at_ms = now_ms();
    let (kill_tx, kill_rx) = oneshot::channel::<()>();

    state.running_cmds.lock().await.insert(
        id.clone(),
        RunningCmdHandle {
            id: id.clone(),
            command: cmd_trimmed.clone(),
            scope: scope.clone(),
            started_at_ms,
            kill_tx: Some(kill_tx),
        },
    );

    emit_loud(
        &state.app,
        "cmd-started",
        CmdStatusSnapshot {
            id: id.clone(),
            command: cmd_trimmed.clone(),
            status: "running".into(),
            scope: scope.clone(),
            started_at_ms,
            elapsed_ms: 0,
            exit_code: None,
            stdout: None,
            stderr: None,
            error: None,
        },
    );

    let res = run_shell_command_cancellable(&root, &cmd_trimmed, timeout, kill_rx).await;
    state.running_cmds.lock().await.remove(&id);
    let ts = now_ms();

    match res {
        Ok(out) => {
            let final_status = if out.killed {
                "killed"
            } else if out.exit_code == 0 {
                "done"
            } else {
                "error"
            };
            let err_msg = if out.killed {
                Some("command killed".into())
            } else if out.exit_code == 0 {
                None
            } else {
                Some(format!("exited with code {}", out.exit_code))
            };

            let snap = CmdStatusSnapshot {
                id: id.clone(),
                command: cmd_trimmed.clone(),
                status: final_status.into(),
                scope: scope.clone(),
                started_at_ms,
                elapsed_ms: out.duration_ms,
                exit_code: Some(out.exit_code),
                stdout: Some(out.stdout.clone()),
                stderr: Some(out.stderr.clone()),
                error: err_msg.clone(),
            };
            state.finished_cmds.lock().await.insert(id.clone(), snap.clone());
            emit_loud(&state.app, "cmd-finished", snap);

            emit_loud(
                &state.app,
                "cmd-output",
                CmdOutputEvent {
                    id: id.clone(),
                    command: cmd_trimmed.clone(),
                    exit_code: out.exit_code,
                    stdout: out.stdout.clone(),
                    stderr: out.stderr.clone(),
                    duration_ms: out.duration_ms,
                    scope: scope.clone(),
                    timestamp_ms: ts,
                },
            );
            emit_loud(
                &state.app,
                "bridge-activity",
                BridgeActivityEvent {
                    id: id.clone(),
                    kind: "cmd".into(),
                    target: cmd_trimmed.clone(),
                    status: if !out.killed && out.exit_code == 0 {
                        "ok".into()
                    } else {
                        "error".into()
                    },
                    detail: if out.killed {
                        format!("killed ({}ms, {scope})", out.duration_ms)
                    } else {
                        format!("exit {} ({}ms, {scope})", out.exit_code, out.duration_ms)
                    },
                    timestamp_ms: ts,
                },
            );

            (
                StatusCode::OK,
                Json(CmdResponse {
                    ok: !out.killed && out.exit_code == 0,
                    id: Some(id),
                    status: Some(final_status.into()),
                    command: cmd_trimmed,
                    exit_code: Some(out.exit_code),
                    stdout: Some(out.stdout),
                    stderr: Some(out.stderr),
                    duration_ms: Some(out.duration_ms),
                    error: err_msg,
                }),
            )
        }
        Err(e) => {
            let snap = CmdStatusSnapshot {
                id: id.clone(),
                command: cmd_trimmed.clone(),
                status: "error".into(),
                scope: scope.clone(),
                started_at_ms,
                elapsed_ms: ts.saturating_sub(started_at_ms),
                exit_code: None,
                stdout: None,
                stderr: None,
                error: Some(e.clone()),
            };
            state.finished_cmds.lock().await.insert(id.clone(), snap.clone());
            emit_loud(&state.app, "cmd-finished", snap);
            emit_loud(
                &state.app,
                "bridge-activity",
                BridgeActivityEvent {
                    id: id.clone(),
                    kind: "cmd".into(),
                    target: cmd_trimmed.clone(),
                    status: "error".into(),
                    detail: e.clone(),
                    timestamp_ms: ts,
                },
            );
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(CmdResponse {
                    ok: false,
                    id: Some(id),
                    status: Some("error".into()),
                    command: cmd_trimmed,
                    exit_code: None,
                    stdout: None,
                    stderr: None,
                    duration_ms: None,
                    error: Some(e),
                }),
            )
        }
    }
}

/// triggers cancellation on a running command handle; shared by tauri ipc and http /cmd/kill
#[tracing::instrument(level = "info", skip(state), fields(id = %id))]
pub async fn kill_cmd_by_id(state: &BridgeState, id: &str) -> Result<(), String> {
    let mut guard = state.running_cmds.lock().await;
    let handle = guard
        .get_mut(id)
        .ok_or_else(|| format!("no running command with id {id}"))?;
    if let Some(tx) = handle.kill_tx.take() {
        let _ = tx.send(());
        Ok(())
    } else {
        Err(format!("kill already requested for {id}"))
    }
}

#[tracing::instrument(level = "debug", skip(state, query))]
async fn cmd_status_http(
    State(state): State<BridgeState>,
    Query(query): Query<CmdStatusQuery>,
) -> Json<Vec<CmdStatusSnapshot>> {
    let now = now_ms();
    let mut out = Vec::new();

    {
        let running = state.running_cmds.lock().await;
        for h in running.values() {
            if query.id.as_ref().is_none_or(|target| target == &h.id) {
                out.push(CmdStatusSnapshot {
                    id: h.id.clone(),
                    command: h.command.clone(),
                    status: "running".into(),
                    scope: h.scope.clone(),
                    started_at_ms: h.started_at_ms,
                    elapsed_ms: now.saturating_sub(h.started_at_ms),
                    exit_code: None,
                    stdout: None,
                    stderr: None,
                    error: None,
                });
            }
        }
    }

    {
        let finished = state.finished_cmds.lock().await;
        for snap in finished.values() {
            if query.id.as_ref().is_none_or(|target| target == &snap.id) {
                out.push(snap.clone());
            }
        }
    }

    out.sort_by(|a, b| b.started_at_ms.cmp(&a.started_at_ms));
    Json(out)
}

#[tracing::instrument(level = "info", skip(state, req), fields(id = %req.id))]
async fn cmd_kill_http(
    State(state): State<BridgeState>,
    Json(req): Json<CmdKillRequest>,
) -> (StatusCode, Json<CmdKillResponse>) {
    match kill_cmd_by_id(&state, &req.id).await {
        Ok(()) => (
            StatusCode::OK,
            Json(CmdKillResponse {
                ok: true,
                id: req.id,
                error: None,
            }),
        ),
        Err(e) => (
            StatusCode::NOT_FOUND,
            Json(CmdKillResponse {
                ok: false,
                id: req.id,
                error: Some(e),
            }),
        ),
    }
}

#[tracing::instrument(level = "info", skip(state, req), fields(command = %req.command, background = ?req.background))]
async fn exec_cmd(
    State(state): State<BridgeState>,
    Json(req): Json<CmdRequest>,
) -> (StatusCode, Json<CmdResponse>) {
    let id = new_id();
    let cmd_trimmed = req.command.trim().to_string();
    if cmd_trimmed.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(CmdResponse {
                ok: false,
                id: Some(id),
                status: Some("error".into()),
                command: req.command,
                exit_code: None,
                stdout: None,
                stderr: None,
                duration_ms: None,
                error: Some("empty command rejected".into()),
            }),
        );
    }

    let auto_accept = state.auto_accept_cmds.load(Ordering::Relaxed);
    let in_forever = state.forever_cmds.lock().await.contains(&cmd_trimmed);
    let in_session = state.session_cmds.lock().await.contains(&cmd_trimmed);

    let scope = if auto_accept {
        "auto".to_string()
    } else if in_forever {
        "forever".to_string()
    } else if in_session {
        "session".to_string()
    } else {
        let decision = request_approval(
            &state,
            cmd_trimmed.clone(),
            req.origin,
            "cmd",
            ".".into(),
            Some(cmd_trimmed.clone()),
        )
        .await;

        if !decision.approved {
            emit_loud(
                &state.app,
                "bridge-activity",
                BridgeActivityEvent {
                    id: id.clone(),
                    kind: "cmd".into(),
                    target: cmd_trimmed.clone(),
                    status: "denied".into(),
                    detail: "denied in Tauri UI".into(),
                    timestamp_ms: now_ms(),
                },
            );
            return (
                StatusCode::FORBIDDEN,
                Json(CmdResponse {
                    ok: false,
                    id: Some(id),
                    status: Some("denied".into()),
                    command: cmd_trimmed,
                    exit_code: None,
                    stdout: None,
                    stderr: None,
                    duration_ms: None,
                    error: Some("command denied in Tauri UI".into()),
                }),
            );
        }

        if decision.scope == "session" {
            state.session_cmds.lock().await.insert(cmd_trimmed.clone());
            let mut list: Vec<String> = state.session_cmds.lock().await.iter().cloned().collect();
            list.sort();
            emit_loud(&state.app, "session-cmds-updated", list);
        } else if decision.scope == "forever" {
            let mut guard = state.forever_cmds.lock().await;
            guard.insert(cmd_trimmed.clone());
            if let Err(e) = save_allowed_cmds(&state.forever_cmds_path, &guard) {
                tracing::error!(error = %e, "failed persisting forever_cmds");
            }
            let mut list: Vec<String> = guard.iter().cloned().collect();
            list.sort();
            emit_loud(&state.app, "forever-cmds-updated", list);
        }

        decision.scope
    };

    let root = state.root.lock().await.clone();
    let timeout = req.timeout_secs.unwrap_or(60).clamp(1, 300);

    if req.background.unwrap_or(false) {
        let state_bg = state.clone();
        let id_bg = id.clone();
        let cmd_bg = cmd_trimmed.clone();
        let scope_bg = scope.clone();
        tauri::async_runtime::spawn(async move {
            let _ = run_tracked_cmd(state_bg, id_bg, root, cmd_bg, scope_bg, timeout).await;
        });

        return (
            StatusCode::ACCEPTED,
            Json(CmdResponse {
                ok: true,
                id: Some(id),
                status: Some("running".into()),
                command: cmd_trimmed,
                exit_code: None,
                stdout: None,
                stderr: None,
                duration_ms: None,
                error: None,
            }),
        );
    }

    run_tracked_cmd(state, id, root, cmd_trimmed, scope, timeout).await
}
