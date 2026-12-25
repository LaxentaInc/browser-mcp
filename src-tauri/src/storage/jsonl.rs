use serde::{de::DeserializeOwned, Serialize};
use std::{
    fs::OpenOptions,
    io::{Read, Seek, SeekFrom, Write},
    path::Path,
};

/// rotate active jsonl file once it reaches 50mb so logs never bloat to 200-500mb
const MAX_JSONL_BYTES: u64 = 50 * 1024 * 1024;
/// cap tail reads to the final 512kb of the file so ui hydration stays instant even on large logs
const TAIL_READ_WINDOW_BYTES: u64 = 512 * 1024;

/// appends one serialized json record as a single line, rotating if over 50mb and never truncating existing data
#[tracing::instrument(level = "debug", skip(record), fields(path = %path.display()))]
pub fn append_jsonl_record<T: Serialize>(path: &Path, record: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            let msg = format!("failed creating log dir {}: {e}", parent.display());
            tracing::error!("{msg}");
            msg
        })?;
    }

    if let Ok(meta) = std::fs::metadata(path) {
        if meta.len() >= MAX_JSONL_BYTES {
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let rotated = path.with_extension(format!("{ts}.jsonl"));
            if let Err(e) = std::fs::rename(path, &rotated) {
                tracing::warn!(error = %e, "failed rotating jsonl log, continuing append");
            } else {
                tracing::info!(from = %path.display(), to = %rotated.display(), "rotated jsonl log");
            }
        }
    }

    let mut line = serde_json::to_string(record).map_err(|e| {
        let msg = format!("failed serializing jsonl record: {e}");
        tracing::error!("{msg}");
        msg
    })?;
    line.push('\n');

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| {
            let msg = format!("failed opening jsonl {}: {e}", path.display());
            tracing::error!("{msg}");
            msg
        })?;

    file.write_all(line.as_bytes()).map_err(|e| {
        let msg = format!("failed appending jsonl {}: {e}", path.display());
        tracing::error!("{msg}");
        msg
    })
}

/// reads the newest `limit` records from the tail of a jsonl file without loading the whole file into memory
#[tracing::instrument(level = "debug", skip_all, fields(path = %path.display(), limit))]
pub fn read_jsonl_tail<T: DeserializeOwned>(path: &Path, limit: usize) -> Result<Vec<T>, String> {
    if !path.exists() || limit == 0 {
        return Ok(Vec::new());
    }

    let mut file = std::fs::File::open(path).map_err(|e| {
        let msg = format!("failed opening jsonl {}: {e}", path.display());
        tracing::error!("{msg}");
        msg
    })?;

    let len = file
        .metadata()
        .map_err(|e| format!("stat failed for {}: {e}", path.display()))?
        .len();

    let offset = len.saturating_sub(TAIL_READ_WINDOW_BYTES);
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("seek failed for {}: {e}", path.display()))?;

    let mut buf = Vec::new();
    file.read_to_end(&mut buf)
        .map_err(|e| format!("read failed for {}: {e}", path.display()))?;

    let text = String::from_utf8_lossy(&buf);
    let mut lines_iter = text.lines();
    // if we sought into the middle of the file, discard the potentially partial first line
    if offset > 0 {
        lines_iter.next();
    }

    let mut parsed = Vec::new();
    for line in lines_iter {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        match serde_json::from_str::<T>(trimmed) {
            Ok(item) => parsed.push(item),
            Err(e) => {
                tracing::warn!(error = %e, "skipping malformed jsonl line");
            }
        }
    }

    // return newest first to match the live ui feed order
    parsed.reverse();
    parsed.truncate(limit);
    Ok(parsed)
}
