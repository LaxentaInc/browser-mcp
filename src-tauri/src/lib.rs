mod connector;
mod storage;
mod tools;

use connector::{
    current_mode_payload, kill_cmd_by_id, persist_current_settings, spawn_connector,
    ApprovalDecision, BridgeModePayload, BridgeState, CmdStatusSnapshot, PendingApprovalEvent,
};
use storage::{load_settings, StorageManager, WorkspaceHistoryPayload, WorkspaceUiState};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use tauri::{Emitter, Manager, State};
use tokio::sync::{oneshot, Mutex};
use tools::{
    list_workspace_entries, load_allowed_cmds, read_workspace_preview, save_allowed_cmds,
    WorkspaceEntry, WorkspaceFilePreview,
};

pub struct PendingApprovals(pub Arc<Mutex<HashMap<String, oneshot::Sender<ApprovalDecision>>>>);

pub struct BridgeControls(pub BridgeState);

/// resolves a pending approval item from the tauri ui with scope ("once" | "session" | "forever" | "deny")
#[tauri::command]
#[tracing::instrument(level = "info", skip(state))]
async fn resolve_approval(
    state: State<'_, PendingApprovals>,
    id: String,
    approved: bool,
    scope: Option<String>,
) -> Result<(), String> {
    let resolved_scope = scope.unwrap_or_else(|| {
        if approved {
            "once".into()
        } else {
            "deny".into()
        }
    });
    if let Some(tx) = state.0.lock().await.remove(&id) {
        if tx
            .send(ApprovalDecision {
                approved,
                scope: resolved_scope,
            })
            .is_err()
        {
            tracing::warn!(id = %id, "approval receiver already dropped");
        }
    } else {
        tracing::warn!(id = %id, "attempted to resolve unknown or already-resolved approval id");
    }
    Ok(())
}

#[tauri::command]
#[tracing::instrument(level = "info", skip(controls))]
async fn set_auto_read_dirs(
    controls: State<'_, BridgeControls>,
    enabled: bool,
) -> Result<BridgeModePayload, String> {
    controls
        .0
        .auto_read_in_approved_dirs
        .store(enabled, Ordering::Relaxed);
    let payload = current_mode_payload(&controls.0).await;
    if let Err(e) = controls.0.app.emit("bridge-mode-updated", payload.clone()) {
        tracing::error!(error = %e, "failed emitting bridge-mode-updated");
    }
    Ok(payload)
}

#[tauri::command]
#[tracing::instrument(level = "info", skip(controls))]
async fn clear_session_dirs(controls: State<'_, BridgeControls>) -> Result<Vec<String>, String> {
    controls.0.approved_dirs.lock().await.clear();
    if let Err(e) = controls
        .0
        .app
        .emit("session-dirs-updated", Vec::<String>::new())
    {
        tracing::error!(error = %e, "failed emitting session-dirs-updated");
    }
    Ok(Vec::new())
}

#[tauri::command]
#[tracing::instrument(level = "info", skip(controls))]
async fn clear_session_cmds(controls: State<'_, BridgeControls>) -> Result<Vec<String>, String> {
    controls.0.session_cmds.lock().await.clear();
    if let Err(e) = controls
        .0
        .app
        .emit("session-cmds-updated", Vec::<String>::new())
    {
        tracing::error!(error = %e, "failed emitting session-cmds-updated");
    }
    Ok(Vec::new())
}

#[tauri::command]
#[tracing::instrument(level = "info", skip(controls))]
async fn remove_forever_cmd(
    controls: State<'_, BridgeControls>,
    command: String,
) -> Result<Vec<String>, String> {
    let mut guard = controls.0.forever_cmds.lock().await;
    guard.remove(&command);
    save_allowed_cmds(&controls.0.forever_cmds_path, &guard)?;
    let mut list: Vec<String> = guard.iter().cloned().collect();
    list.sort();
    if let Err(e) = controls.0.app.emit("forever-cmds-updated", list.clone()) {
        tracing::error!(error = %e, "failed emitting forever-cmds-updated");
    }
    Ok(list)
}

#[tauri::command]
#[tracing::instrument(level = "debug", skip(controls))]
async fn get_allowed_cmds(
    controls: State<'_, BridgeControls>,
) -> Result<(Vec<String>, Vec<String>), String> {
    let mut session: Vec<String> = controls.0.session_cmds.lock().await.iter().cloned().collect();
    session.sort();
    let mut forever: Vec<String> = controls.0.forever_cmds.lock().await.iter().cloned().collect();
    forever.sort();
    Ok((session, forever))
}

#[tauri::command]
#[tracing::instrument(level = "debug", skip(controls))]
async fn get_bridge_mode(controls: State<'_, BridgeControls>) -> Result<BridgeModePayload, String> {
    Ok(current_mode_payload(&controls.0).await)
}

#[tauri::command]
#[tracing::instrument(level = "info", skip(controls))]
async fn set_bridge_mode(
    controls: State<'_, BridgeControls>,
    mode: Option<String>,
    auto_send: Option<bool>,
    auto_accept_cmds: Option<bool>,
) -> Result<BridgeModePayload, String> {
    if let Some(m) = mode {
        let is_fast = m == "fast";
        controls
            .0
            .auto_approve_edits
            .store(is_fast, Ordering::Relaxed);
    }
    if let Some(send) = auto_send {
        controls
            .0
            .auto_send_in_fast_mode
            .store(send, Ordering::Relaxed);
    }
    if let Some(cmds) = auto_accept_cmds {
        controls.0.auto_accept_cmds.store(cmds, Ordering::Relaxed);
    }

    let payload = current_mode_payload(&controls.0).await;
    persist_current_settings(&controls.0).await;
    if let Err(e) = controls.0.app.emit("bridge-mode-updated", payload.clone()) {
        tracing::error!(error = %e, "failed emitting bridge-mode-updated");
    }
    Ok(payload)
}

#[tauri::command]
#[tracing::instrument(level = "info", skip(controls))]
async fn set_workspace_root(
    controls: State<'_, BridgeControls>,
    path: String,
) -> Result<BridgeModePayload, String> {
    let candidate = PathBuf::from(path.trim());
    let canon = candidate.canonicalize().map_err(|e| {
        let msg = format!("invalid workspace root {}: {e}", candidate.display());
        tracing::warn!("{msg}");
        msg
    })?;
    if !canon.is_dir() {
        return Err(format!("not a directory: {}", canon.display()));
    }
    *controls.0.root.lock().await = canon;
    persist_current_settings(&controls.0).await;
    let payload = current_mode_payload(&controls.0).await;
    if let Err(e) = controls.0.app.emit("bridge-mode-updated", payload.clone()) {
        tracing::error!(error = %e, "failed emitting bridge-mode-updated");
    }
    Ok(payload)
}

#[tauri::command]
#[tracing::instrument(level = "debug", skip(controls))]
async fn get_workspace_history(
    controls: State<'_, BridgeControls>,
) -> Result<WorkspaceHistoryPayload, String> {
    let root = controls.0.root.lock().await.clone();
    Ok(controls.0.storage.load_workspace_history(&root))
}

#[tauri::command]
#[tracing::instrument(level = "debug", skip(controls))]
async fn save_workspace_ui_state(
    controls: State<'_, BridgeControls>,
    expanded_dirs: Vec<String>,
    open_file: Option<String>,
) -> Result<(), String> {
    let root = controls.0.root.lock().await.clone();
    controls.0.storage.save_ui_state(
        &root,
        &WorkspaceUiState {
            expanded_dirs,
            open_file,
        },
    )
}

#[tauri::command]
#[tracing::instrument(level = "info", skip(controls))]
async fn kill_running_cmd(controls: State<'_, BridgeControls>, id: String) -> Result<(), String> {
    kill_cmd_by_id(&controls.0, &id).await
}

#[tauri::command]
#[tracing::instrument(level = "debug", skip(controls))]
async fn get_running_cmds(
    controls: State<'_, BridgeControls>,
) -> Result<Vec<CmdStatusSnapshot>, String> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let running = controls.0.running_cmds.lock().await;
    let mut list: Vec<CmdStatusSnapshot> = running
        .values()
        .map(|h| CmdStatusSnapshot {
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
        })
        .collect();
    list.sort_by(|a, b| b.started_at_ms.cmp(&a.started_at_ms));
    Ok(list)
}

#[tauri::command]
#[tracing::instrument(level = "debug", skip(controls))]
async fn list_workspace_dir(
    controls: State<'_, BridgeControls>,
    rel_dir: Option<String>,
) -> Result<Vec<WorkspaceEntry>, String> {
    let root = controls.0.root.lock().await.clone();
    list_workspace_entries(&root, rel_dir.as_deref().unwrap_or("."))
}

#[tauri::command]
#[tracing::instrument(level = "debug", skip(controls))]
async fn read_workspace_file(
    controls: State<'_, BridgeControls>,
    rel_path: String,
) -> Result<WorkspaceFilePreview, String> {
    let root = controls.0.root.lock().await.clone();
    read_workspace_preview(&root, &rel_path)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "browser_mcp_lib=info,tower_http=warn".into()),
        )
        .try_init();

    let pending: Arc<Mutex<HashMap<String, oneshot::Sender<ApprovalDecision>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let approved_dirs: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
    let session_cmds: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));

    // default to fast + auto-send for reads/edits, while keeping commands gated unless toggled on
    let auto_read_in_approved_dirs = Arc::new(AtomicBool::new(true));
    let auto_approve_edits = Arc::new(AtomicBool::new(true));
    let auto_send_in_fast_mode = Arc::new(AtomicBool::new(true));
    let auto_accept_cmds = Arc::new(AtomicBool::new(false));
    let pending_for_cmd = pending.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(PendingApprovals(pending_for_cmd))
        .setup(move |app| {
            let default_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .map(|p| p.to_path_buf())
                .unwrap_or_else(|| PathBuf::from("."));

            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|e| {
                    tracing::warn!(error = %e, "app_data_dir unavailable, falling back to repo root");
                    default_root.clone()
                });
            let storage = StorageManager::new(data_dir.clone());
            let persisted = load_settings(&storage.settings_path()).unwrap_or_else(|e| {
                tracing::error!(error = %e, "failed loading settings.json, using defaults");
                Default::default()
            });

            auto_read_in_approved_dirs.store(persisted.auto_read_dirs, Ordering::Relaxed);
            auto_approve_edits.store(persisted.mode == "fast", Ordering::Relaxed);
            auto_send_in_fast_mode.store(persisted.auto_send, Ordering::Relaxed);
            auto_accept_cmds.store(persisted.auto_accept_cmds, Ordering::Relaxed);

            let initial_root = persisted
                .root
                .as_deref()
                .map(PathBuf::from)
                .filter(|p| p.is_dir())
                .unwrap_or_else(|| default_root.clone());

            let forever_cmds_path = data_dir.join("allowed_cmds.json");
            let initial_forever = load_allowed_cmds(&forever_cmds_path).unwrap_or_else(|e| {
                tracing::error!(error = %e, "failed loading persisted allowed_cmds, starting empty");
                HashSet::new()
            });

            let state = BridgeState {
                app: app.handle().clone(),
                root: Arc::new(Mutex::new(initial_root.clone())),
                pending,
                approved_dirs,
                session_cmds,
                forever_cmds: Arc::new(Mutex::new(initial_forever)),
                running_cmds: Arc::new(Mutex::new(HashMap::new())),
                finished_cmds: Arc::new(Mutex::new(HashMap::new())),
                forever_cmds_path,
                storage,
                auto_read_in_approved_dirs,
                auto_approve_edits,
                auto_send_in_fast_mode,
                auto_accept_cmds,
            };
            app.manage(BridgeControls(state.clone()));

            if let Err(e) = app.emit(
                "connector-ready",
                PendingApprovalEvent {
                    id: "init".into(),
                    path: initial_root.to_string_lossy().into_owned(),
                    origin: "local".into(),
                    kind: "meta".into(),
                    dir: ".".into(),
                    command: None,
                },
            ) {
                tracing::error!(error = %e, "failed emitting connector-ready");
            }

            spawn_connector(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            resolve_approval,
            set_auto_read_dirs,
            clear_session_dirs,
            clear_session_cmds,
            remove_forever_cmd,
            get_allowed_cmds,
            get_bridge_mode,
            set_bridge_mode,
            set_workspace_root,
            kill_running_cmd,
            get_running_cmds,
            list_workspace_dir,
            read_workspace_file,
            get_workspace_history,
            save_workspace_ui_state
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
