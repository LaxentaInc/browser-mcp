use serde::{Deserialize, Serialize};
use tokio::sync::oneshot;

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
