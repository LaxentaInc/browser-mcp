pub mod jsonl;
pub mod settings;

use crate::connector::types::{BridgeActivityEvent, CmdOutputEvent};
use crate::tools::{sha256_hex, EditDiffEvent};
use serde::Serialize;
use std::path::{Path, PathBuf};

pub use jsonl::{append_jsonl_record, read_jsonl_tail};
pub use settings::{load_settings, save_settings_atomic, PersistedSettings};

/// per-workspace history snapshot loaded when opening or switching folders
#[derive(Serialize, Clone, Debug)]
pub struct WorkspaceHistoryPayload {
    pub root: String,
    pub diffs: Vec<EditDiffEvent>,
    pub cmds: Vec<CmdOutputEvent>,
    pub activity: Vec<BridgeActivityEvent>,
}

/// manages global settings and isolated per-workspace jsonl session logs inside app_data_dir
#[derive(Clone, Debug)]
pub struct StorageManager {
    pub data_dir: PathBuf,
}

impl StorageManager {
    pub fn new(data_dir: PathBuf) -> Self {
        Self { data_dir }
    }

    pub fn settings_path(&self) -> PathBuf {
        self.data_dir.join("settings.json")
    }

    /// derives a collision-free folder name from the canonical workspace path so each repo has isolated logs
    pub fn workspace_session_dir(&self, root: &Path) -> PathBuf {
        let canon = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
        let norm = canon.to_string_lossy().replace('\\', "/");
        let hash = &sha256_hex(norm.as_bytes())[..12];
        let name = canon
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "root".into());
        let safe_name: String = name
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect();
        self.data_dir
            .join("sessions")
            .join(format!("{safe_name}_{hash}"))
    }

    pub fn diffs_path(&self, root: &Path) -> PathBuf {
        self.workspace_session_dir(root).join("diffs.jsonl")
    }

    pub fn cmds_path(&self, root: &Path) -> PathBuf {
        self.workspace_session_dir(root).join("cmds.jsonl")
    }

    pub fn activity_path(&self, root: &Path) -> PathBuf {
        self.workspace_session_dir(root).join("activity.jsonl")
    }

    #[tracing::instrument(level = "debug", skip(self, root), fields(root = %root.display()))]
    pub fn load_workspace_history(&self, root: &Path) -> WorkspaceHistoryPayload {
        let diffs = read_jsonl_tail::<EditDiffEvent>(&self.diffs_path(root), 50).unwrap_or_else(|e| {
            tracing::error!(error = %e, "failed reading diffs.jsonl");
            Vec::new()
        });
        let cmds = read_jsonl_tail::<CmdOutputEvent>(&self.cmds_path(root), 50).unwrap_or_else(|e| {
            tracing::error!(error = %e, "failed reading cmds.jsonl");
            Vec::new()
        });
        let activity =
            read_jsonl_tail::<BridgeActivityEvent>(&self.activity_path(root), 80).unwrap_or_else(|e| {
                tracing::error!(error = %e, "failed reading activity.jsonl");
                Vec::new()
            });

        WorkspaceHistoryPayload {
            root: root.to_string_lossy().into_owned(),
            diffs,
            cmds,
            activity,
        }
    }
}
