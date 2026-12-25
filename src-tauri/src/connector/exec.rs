use super::{emit_loud, new_id, now_ms, request_approval, BridgeState};
use super::types::{
    BridgeActivityEvent, CmdKillRequest, CmdKillResponse, CmdOutputEvent, CmdRequest, CmdResponse,
    CmdStatusQuery, CmdStatusSnapshot, RunningCmdHandle,
};
use crate::storage::append_jsonl_record;
use crate::tools::{run_shell_command_cancellable, save_allowed_cmds};
use axum::{
    extract::{Query, State},
    http::StatusCode,
    Json,
};
use std::{path::PathBuf, sync::atomic::Ordering};
use tokio::sync::oneshot;

/// runs a permitted command while registering its kill handle in running_cmds and recording final status
#[tracing::instrument(level = "info", skip(state, root), fields(id = %id, command = %cmd_trimmed, scope = %scope))]
async fn run_tracked_cmd(
    state: BridgeState,
    id: String,
    root: PathBuf,
    cmd_trimmed: String,
    scope: String,
    timeout: Option<u64>,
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
            state
                .finished_cmds
                .lock()
                .await
                .insert(id.clone(), snap.clone());
            emit_loud(&state.app, "cmd-finished", snap);

            let cmd_ev = CmdOutputEvent {
                id: id.clone(),
                command: cmd_trimmed.clone(),
                exit_code: out.exit_code,
                stdout: out.stdout.clone(),
                stderr: out.stderr.clone(),
                duration_ms: out.duration_ms,
                scope: scope.clone(),
                timestamp_ms: ts,
            };
            if let Err(e) = append_jsonl_record(&state.storage.cmds_path(&root), &cmd_ev) {
                tracing::error!(error = %e, "failed appending cmds.jsonl");
            }
            emit_loud(&state.app, "cmd-output", cmd_ev);

            let act_ev = BridgeActivityEvent {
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
            };
            if let Err(e) = append_jsonl_record(&state.storage.activity_path(&root), &act_ev) {
                tracing::error!(error = %e, "failed appending activity.jsonl");
            }
            emit_loud(&state.app, "bridge-activity", act_ev);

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
            state
                .finished_cmds
                .lock()
                .await
                .insert(id.clone(), snap.clone());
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
pub async fn cmd_status_http(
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
pub async fn cmd_kill_http(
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
pub async fn exec_cmd(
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
    let is_bg = req.background.unwrap_or(false);
    // background commands run until killed unless an explicit non-zero timeout is requested
    let timeout: Option<u64> = if is_bg {
        req.timeout_secs.filter(|&t| t > 0).map(|t| t.clamp(1, 3600))
    } else {
        Some(req.timeout_secs.unwrap_or(60).clamp(1, 600))
    };

    if is_bg {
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
