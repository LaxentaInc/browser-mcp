use super::{emit_loud, new_id, now_ms, request_approval, BridgeState};
use super::types::{
    BridgeActivityEvent, EditRequest, EditResponse, ReadRequest, ReadResponse,
};
use crate::storage::append_jsonl_record;
use crate::tools::{
    build_edit_diff, relative_dir_key, resolve_jailed_path, sha256_hex, EditDiffEvent,
};
use axum::{extract::State, http::StatusCode, Json};
use std::{path::Path, sync::atomic::Ordering};

fn record_activity(state: &BridgeState, root: &Path, ev: BridgeActivityEvent) {
    if let Err(e) = append_jsonl_record(&state.storage.activity_path(root), &ev) {
        tracing::error!(error = %e, "failed appending activity.jsonl");
    }
    emit_loud(&state.app, "bridge-activity", ev);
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

/// reads a jailed workspace file (or metadata only) and emits bridge-activity to tauri
#[tracing::instrument(level = "info", skip(state, req), fields(path = %req.path))]
pub async fn read_file(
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

            record_activity(
                &state,
                &root,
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

/// splices a line range in a jailed workspace file after verifying sha256 and streams edit-diff to tauri
#[tracing::instrument(level = "info", skip(state, req), fields(path = %req.path, start = req.start_line, end = req.end_line))]
pub async fn edit_file(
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

    if let Err(e) = append_jsonl_record(&state.storage.diffs_path(&root), &diff_event) {
        tracing::error!(error = %e, "failed appending diffs.jsonl");
    }
    emit_loud(&state.app, "edit-diff", diff_event);
    record_activity(
        &state,
        &root,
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
