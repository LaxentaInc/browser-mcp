use axum::{
    extract::State,
    http::{Method, StatusCode},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    net::SocketAddr,
    path::{Component, PathBuf},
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

#[derive(Clone)]
pub struct BridgeState {
    pub app: AppHandle,
    pub root: PathBuf,
    pub pending: Arc<Mutex<HashMap<String, oneshot::Sender<bool>>>>,
    pub approved_dirs: Arc<Mutex<HashSet<String>>>,
    pub auto_read_in_approved_dirs: Arc<AtomicBool>,
    pub auto_approve_edits: Arc<AtomicBool>,
    pub auto_send_in_fast_mode: Arc<AtomicBool>,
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

#[derive(Serialize, Clone)]
pub struct PendingApprovalEvent {
    pub id: String,
    pub path: String,
    pub origin: String,
    pub kind: String, // "read" | "edit"
    pub dir: String,
}

#[derive(Serialize, Clone)]
pub struct BridgeModePayload {
    pub mode: String, // "safe" | "fast"
    pub auto_read_dirs: bool,
    pub auto_approve_edits: bool,
    pub auto_send: bool,
}

#[derive(Deserialize)]
pub struct SetModeRequest {
    pub mode: String, // "safe" | "fast"
}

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
            .layer(cors)
            .with_state(state);

        let addr = SocketAddr::from(([127, 0, 0, 1], 49300));
        let listener = tokio::net::TcpListener::bind(addr)
            .await
            .expect("failed to bind 127.0.0.1:49300");

        println!("[bridge] listening on http://{addr}");
        axum::serve(listener, router)
            .await
            .expect("connector server exited");
    });
}

async fn health() -> &'static str {
    "ok"
}

fn current_mode_payload(state: &BridgeState) -> BridgeModePayload {
    let fast = state.auto_approve_edits.load(Ordering::Relaxed);
    let auto_send = state.auto_send_in_fast_mode.load(Ordering::Relaxed) && fast;
    BridgeModePayload {
        mode: if fast { "fast".into() } else { "safe".into() },
        auto_read_dirs: state.auto_read_in_approved_dirs.load(Ordering::Relaxed),
        auto_approve_edits: fast,
        auto_send,
    }
}

async fn get_mode(State(state): State<BridgeState>) -> Json<BridgeModePayload> {
    Json(current_mode_payload(&state))
}

async fn set_mode_http(
    State(state): State<BridgeState>,
    Json(req): Json<SetModeRequest>,
) -> Json<BridgeModePayload> {
    let is_fast = req.mode == "fast";
    state.auto_approve_edits.store(is_fast, Ordering::Relaxed);
    state
        .auto_send_in_fast_mode
        .store(is_fast, Ordering::Relaxed);

    let payload = current_mode_payload(&state);
    let _ = state.app.emit("bridge-mode-updated", payload.clone());
    Json(payload)
}

fn resolve_jailed_path(root: &PathBuf, rel: &str) -> Result<PathBuf, String> {
    let root_canon = root.canonicalize().map_err(|e| format!("bad root: {e}"))?;
    let rel_path = PathBuf::from(rel);

    if rel_path.is_absolute()
        || rel_path
            .components()
            .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("path escape rejected".into());
    }

    let full = root_canon.join(rel_path);
    let canon = full.canonicalize().map_err(|e| format!("stat failed: {e}"))?;

    if !canon.starts_with(&root_canon) {
        return Err("outside repo root".into());
    }
    Ok(canon)
}

fn relative_dir_key(root: &PathBuf, canon_file: &PathBuf) -> String {
    let root_canon = root.canonicalize().unwrap_or_else(|_| root.clone());
    let parent = canon_file.parent().unwrap_or(&root_canon);
    parent
        .strip_prefix(&root_canon)
        .ok()
        .map(|p| {
            let s = p.to_string_lossy().replace('\\', "/");
            if s.is_empty() {
                ".".into()
            } else {
                s
            }
        })
        .unwrap_or_else(|| ".".into())
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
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

async fn request_approval(
    state: &BridgeState,
    label_path: String,
    origin: Option<String>,
    kind: &str,
    dir: String,
) -> bool {
    let id = format!(
        "{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );

    let (tx, rx) = oneshot::channel::<bool>();
    state.pending.lock().await.insert(id.clone(), tx);

    let _ = state.app.emit(
        "read-approval-request",
        PendingApprovalEvent {
            id: id.clone(),
            path: label_path,
            origin: origin.unwrap_or_else(|| "unknown".into()),
            kind: kind.into(),
            dir: dir.clone(),
        },
    );

    let approved = rx.await.unwrap_or(false);
    println!("[bridge] id={id} kind={kind} dir={dir} approved={approved}");

    if approved && kind == "read" {
        state.approved_dirs.lock().await.insert(dir.clone());
        let _ = state.app.emit("session-dirs-updated", {
            let mut v: Vec<String> = state.approved_dirs.lock().await.iter().cloned().collect();
            v.sort();
            v
        });
    }

    approved
}

async fn read_file(
    State(state): State<BridgeState>,
    Json(req): Json<ReadRequest>,
) -> (StatusCode, Json<ReadResponse>) {
    let meta_only = req.meta_only.unwrap_or(false);
    let canon = match resolve_jailed_path(&state.root, &req.path) {
        Ok(p) => p,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(err_read_response(req.path, meta_only, e)),
            )
        }
    };

    let dir_key = relative_dir_key(&state.root, &canon);
    let auto_ok = state.auto_read_in_approved_dirs.load(Ordering::Relaxed)
        && state.approved_dirs.lock().await.contains(&dir_key);

    if !auto_ok {
        let approved = request_approval(&state, req.path.clone(), req.origin, "read", dir_key).await;
        if !approved {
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
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(err_read_response(req.path, meta_only, e.to_string())),
        ),
    }
}

async fn edit_file(
    State(state): State<BridgeState>,
    Json(req): Json<EditRequest>,
) -> (StatusCode, Json<EditResponse>) {
    let canon = match resolve_jailed_path(&state.root, &req.path) {
        Ok(p) => p,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(EditResponse {
                    ok: false,
                    path: req.path,
                    new_sha256: None,
                    total_lines: None,
                    error: Some(e),
                }),
            )
        }
    };

    let dir_key = relative_dir_key(&state.root, &canon);
    let auto_edit = state.auto_approve_edits.load(Ordering::Relaxed);
    if !auto_edit {
        let label = format!("EDIT {} ({}..{})", req.path, req.start_line, req.end_line);
        if !request_approval(&state, label, req.origin, "edit", dir_key).await {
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
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(EditResponse {
                    ok: false,
                    path: req.path,
                    new_sha256: None,
                    total_lines: None,
                    error: Some(e.to_string()),
                }),
            )
        }
    };

    let current_hash = sha256_hex(original.as_bytes());
    if current_hash != req.expected_sha256 {
        return (
            StatusCode::CONFLICT,
            Json(EditResponse {
                ok: false,
                path: req.path,
                new_sha256: Some(current_hash),
                total_lines: None,
                error: Some("sha256 mismatch — re-read file before editing".into()),
            }),
        );
    }

    let had_crlf = original.contains("\r\n");
    let had_trailing_newline = original.ends_with('\n');
    let mut lines: Vec<String> = original.lines().map(|l| l.to_string()).collect();

    if req.start_line == 0 || req.end_line < req.start_line || req.end_line > lines.len() {
        return (
            StatusCode::BAD_REQUEST,
            Json(EditResponse {
                ok: false,
                path: req.path,
                new_sha256: Some(current_hash),
                total_lines: Some(lines.len()),
                error: Some("invalid line range".into()),
            }),
        );
    }

    let replacement_lines: Vec<String> = if req.replacement.is_empty() {
        Vec::new()
    } else {
        req.replacement.lines().map(|l| l.to_string()).collect()
    };

    lines.splice((req.start_line - 1)..req.end_line, replacement_lines);

    let joiner = if had_crlf { "\r\n" } else { "\n" };
    let mut updated = lines.join(joiner);
    if had_trailing_newline && !updated.is_empty() {
        updated.push_str(joiner);
    }

    if let Err(e) = std::fs::write(&canon, updated.as_bytes()) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(EditResponse {
                ok: false,
                path: req.path,
                new_sha256: None,
                total_lines: None,
                error: Some(e.to_string()),
            }),
        );
    }

    let new_hash = sha256_hex(updated.as_bytes());
    let total_lines = updated.lines().count();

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