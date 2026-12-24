mod connector;
mod parser;
mod tools;

use connector::{spawn_connector, BridgeState, PendingApprovalEvent};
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

pub struct PendingApprovals(pub Arc<Mutex<HashMap<String, oneshot::Sender<bool>>>>);

pub struct BridgeControls(pub BridgeState);

#[tauri::command]
async fn resolve_read_approval(
    state: State<'_, PendingApprovals>,
    id: String,
    approved: bool,
) -> Result<(), String> {
    if let Some(tx) = state.0.lock().await.remove(&id) {
        let _ = tx.send(approved);
    }
    Ok(())
}

#[tauri::command]
async fn set_auto_read_dirs(
    controls: State<'_, BridgeControls>,
    enabled: bool,
) -> Result<(), String> {
    controls
        .0
        .auto_read_in_approved_dirs
        .store(enabled, Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
async fn clear_session_dirs(
    controls: State<'_, BridgeControls>,
) -> Result<Vec<String>, String> {
    controls.0.approved_dirs.lock().await.clear();
    let _ = controls
        .0
        .app
        .emit("session-dirs-updated", Vec::<String>::new());
    Ok(Vec::new())
}

#[tauri::command]
async fn get_bridge_mode(
    controls: State<'_, BridgeControls>,
) -> Result<connector::BridgeModePayload, String> {
    let fast = controls.0.auto_approve_edits.load(Ordering::Relaxed);
    let auto_send = controls.0.auto_send_in_fast_mode.load(Ordering::Relaxed) && fast;
    Ok(connector::BridgeModePayload {
        mode: if fast { "fast".into() } else { "safe".into() },
        auto_read_dirs: controls.0.auto_read_in_approved_dirs.load(Ordering::Relaxed),
        auto_approve_edits: fast,
        auto_send,
    })
}

#[tauri::command]
async fn set_bridge_mode(
    controls: State<'_, BridgeControls>,
    mode: String,
) -> Result<connector::BridgeModePayload, String> {
    let is_fast = mode == "fast";
    controls
        .0
        .auto_approve_edits
        .store(is_fast, Ordering::Relaxed);
    controls
        .0
        .auto_send_in_fast_mode
        .store(is_fast, Ordering::Relaxed);

    let payload = connector::BridgeModePayload {
        mode: if is_fast { "fast".into() } else { "safe".into() },
        auto_read_dirs: controls.0.auto_read_in_approved_dirs.load(Ordering::Relaxed),
        auto_approve_edits: is_fast,
        auto_send: is_fast,
    };
    let _ = controls.0.app.emit("bridge-mode-updated", payload.clone());
    Ok(payload)
}
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let pending: Arc<Mutex<HashMap<String, oneshot::Sender<bool>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let approved_dirs: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
    let auto_read_in_approved_dirs = Arc::new(AtomicBool::new(true));
let auto_approve_edits = Arc::new(AtomicBool::new(false));
let auto_send_in_fast_mode = Arc::new(AtomicBool::new(false));
    let pending_for_cmd = pending.clone();

    tauri::Builder::default()
        .manage(PendingApprovals(pending_for_cmd))
        .setup(move |app| {
            let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .map(|p| p.to_path_buf())
                .unwrap_or_else(|| PathBuf::from("."));

        let state = BridgeState {
    app: app.handle().clone(),
    root: root.clone(),
    pending,
    approved_dirs,
    auto_read_in_approved_dirs,
    auto_approve_edits,
    auto_send_in_fast_mode,
};
            app.manage(BridgeControls(state.clone()));

            let _ = app.emit(
                "connector-ready",
                PendingApprovalEvent {
                    id: "init".into(),
                    path: root.to_string_lossy().into_owned(),
                    origin: "local".into(),
                    kind: "meta".into(),
                    dir: ".".into(),
                },
            );

            spawn_connector(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            resolve_read_approval,
            set_auto_read_dirs,
            clear_session_dirs,
            get_bridge_mode,
            set_bridge_mode
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}