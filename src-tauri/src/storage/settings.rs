use serde::{Deserialize, Serialize};
use std::{
    io::Write,
    path::Path,
};

/// persisted bridge preferences and last active workspace root stored in app_data_dir/settings.json
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct PersistedSettings {
    pub root: Option<String>,
    pub mode: String, // "safe" | "fast"
    pub auto_read_dirs: bool,
    pub auto_send: bool,
    pub auto_accept_cmds: bool,
}

impl Default for PersistedSettings {
    fn default() -> Self {
        Self {
            root: None,
            mode: "fast".into(),
            auto_read_dirs: true,
            auto_send: true,
            auto_accept_cmds: false,
        }
    }
}

#[tracing::instrument(level = "info", skip_all, fields(path = %path.display()))]
pub fn load_settings(path: &Path) -> Result<PersistedSettings, String> {
    if !path.exists() {
        return Ok(PersistedSettings::default());
    }
    let raw = std::fs::read_to_string(path).map_err(|e| {
        let msg = format!("failed reading settings {}: {e}", path.display());
        tracing::error!("{msg}");
        msg
    })?;
    serde_json::from_str::<PersistedSettings>(&raw).map_err(|e| {
        let msg = format!("failed parsing settings {}: {e}", path.display());
        tracing::error!("{msg}");
        msg
    })
}

/// writes settings atomically via temp file + sync + rename so a write failure never corrupts settings.json
#[tracing::instrument(level = "info", skip(settings), fields(path = %path.display()))]
pub fn save_settings_atomic(path: &Path, settings: &PersistedSettings) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            let msg = format!("failed creating settings dir {}: {e}", parent.display());
            tracing::error!("{msg}");
            msg
        })?;
    }

    let payload = serde_json::to_string_pretty(settings).map_err(|e| {
        let msg = format!("failed serializing settings: {e}");
        tracing::error!("{msg}");
        msg
    })?;

    let tmp_path = path.with_extension("json.tmp");
    let mut file = std::fs::File::create(&tmp_path).map_err(|e| {
        let msg = format!("failed creating temp settings {}: {e}", tmp_path.display());
        tracing::error!("{msg}");
        msg
    })?;

    file.write_all(payload.as_bytes()).map_err(|e| {
        let msg = format!("failed writing temp settings {}: {e}", tmp_path.display());
        tracing::error!("{msg}");
        msg
    })?;

    file.sync_all().map_err(|e| {
        let msg = format!("failed syncing temp settings {}: {e}", tmp_path.display());
        tracing::error!("{msg}");
        msg
    })?;
    drop(file);

    std::fs::rename(&tmp_path, path).map_err(|e| {
        let msg = format!("failed replacing settings {}: {e}", path.display());
        tracing::error!("{msg}");
        msg
    })
}
