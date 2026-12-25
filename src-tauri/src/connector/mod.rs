pub mod exec;
pub mod files;
pub mod types;

pub use exec::kill_cmd_by_id;
pub use types::{
    ApprovalDecision, BridgeModePayload, CmdStatusSnapshot, PendingApprovalEvent, RunningCmdHandle,
};

use crate::storage::{save_settings_atomic, PersistedSettings, StorageManager};
use axum::{
    extract::State,
    http::Method,
    routing::{get, post},
    Json, Router,
};
use serde::Serialize;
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

const ALLOWED_ORIGINS: [&str; 5] = [
    "https://gemini.google.com",
    "https://claude.ai",
    "https://chat.mistral.ai",
    "https://chatgpt.com",
    "https://chat.deepseek.com",
];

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
    pub storage: StorageManager,
    pub auto_read_in_approved_dirs: Arc<AtomicBool>,
    pub auto_approve_edits: Arc<AtomicBool>,
    pub auto_send_in_fast_mode: Arc<AtomicBool>,
    pub auto_accept_cmds: Arc<AtomicBool>,
}

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn new_id() -> String {
    format!(
        "{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    )
}

/// helper to emit tauri events without silently discarding ipc failures
pub(crate) fn emit_loud<S: Serialize + Clone>(app: &AppHandle, event: &str, payload: S) {
    if let Err(e) = app.emit(event, payload) {
        tracing::error!(event, error = %e, "failed to emit tauri event");
    }
}

/// persists current mode flags and active workspace root atomically to settings.json
pub async fn persist_current_settings(state: &BridgeState) {
    let payload = current_mode_payload(state).await;
    let settings = PersistedSettings {
        root: Some(payload.root),
        mode: payload.mode,
        auto_read_dirs: payload.auto_read_dirs,
        auto_send: payload.auto_send,
        auto_accept_cmds: payload.auto_accept_cmds,
    };
    if let Err(e) = save_settings_atomic(&state.storage.settings_path(), &settings) {
        tracing::error!(error = %e, "failed persisting bridge settings");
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

/// sends an approval prompt to the tauri ui and awaits the user's decision
#[tracing::instrument(level = "info", skip(state), fields(kind = %kind, dir = %dir))]
pub(crate) async fn request_approval(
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

#[tracing::instrument(level = "debug")]
async fn health() -> &'static str {
    "ok"
}

#[tracing::instrument(level = "debug", skip(state))]
async fn get_mode(State(state): State<BridgeState>) -> Json<BridgeModePayload> {
    Json(current_mode_payload(&state).await)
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
            .route("/mode", get(get_mode))
            .route("/read", post(files::read_file))
            .route("/edit", post(files::edit_file))
            .route("/cmd", post(exec::exec_cmd))
            .route("/cmd/status", get(exec::cmd_status_http))
            .route("/cmd/kill", post(exec::cmd_kill_http))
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
