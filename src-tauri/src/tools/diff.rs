use serde::{Deserialize, Serialize};

/// single line entry emitted inside an edit diff payload for the tauri diff viewer
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct DiffLine {
    pub kind: String, // "ctx" | "del" | "add"
    pub old_line: Option<usize>,
    pub new_line: Option<usize>,
    pub text: String,
}

/// structured diff event emitted to the tauri frontend whenever connector::files::edit_file runs
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct EditDiffEvent {
    pub id: String,
    pub path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub old_sha256: String,
    pub new_sha256: String,
    pub added: usize,
    pub removed: usize,
    pub lines: Vec<DiffLine>,
    pub timestamp_ms: u64,
}

/// builds a contextual line-by-line diff payload around the spliced range for the tauri diff pane
pub fn build_edit_diff(
    id: String,
    path: String,
    start_line: usize,
    end_line: usize,
    old_sha256: String,
    new_sha256: String,
    all_old_lines: &[String],
    replacement_lines: &[String],
    timestamp_ms: u64,
) -> EditDiffEvent {
    let ctx_radius = 3usize;
    let zero_start = start_line.saturating_sub(1);
    let ctx_before_start = zero_start.saturating_sub(ctx_radius);
    let ctx_after_end = (end_line + ctx_radius).min(all_old_lines.len());

    let mut diff_lines = Vec::new();
    let mut old_ln = ctx_before_start + 1;
    let mut new_ln = ctx_before_start + 1;

    for line in &all_old_lines[ctx_before_start..zero_start] {
        diff_lines.push(DiffLine {
            kind: "ctx".into(),
            old_line: Some(old_ln),
            new_line: Some(new_ln),
            text: line.clone(),
        });
        old_ln += 1;
        new_ln += 1;
    }

    let removed_slice = &all_old_lines[zero_start..end_line];
    for line in removed_slice {
        diff_lines.push(DiffLine {
            kind: "del".into(),
            old_line: Some(old_ln),
            new_line: None,
            text: line.clone(),
        });
        old_ln += 1;
    }

    for line in replacement_lines {
        diff_lines.push(DiffLine {
            kind: "add".into(),
            old_line: None,
            new_line: Some(new_ln),
            text: line.clone(),
        });
        new_ln += 1;
    }

    for line in &all_old_lines[end_line..ctx_after_end] {
        diff_lines.push(DiffLine {
            kind: "ctx".into(),
            old_line: Some(old_ln),
            new_line: Some(new_ln),
            text: line.clone(),
        });
        old_ln += 1;
        new_ln += 1;
    }

    EditDiffEvent {
        id,
        path,
        start_line,
        end_line,
        old_sha256,
        new_sha256,
        added: replacement_lines.len(),
        removed: removed_slice.len(),
        lines: diff_lines,
        timestamp_ms,
    }
}
