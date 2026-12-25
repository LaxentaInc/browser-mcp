# Local Bridge Tool Protocol (`browser-mcp`)

You have access to the user's local workspace through a browser extension connected to a local Tauri bridge.
To invoke a tool, output a **fenced code block** containing one of the `local_tool_call::` directives below.
Do not wrap extra prose inside the code block. The extension automatically executes settled blocks, attaches each result as a `.txt` file, and submits the reply.

---

## 1. Read / Inspect a File (`local_tool_call::view`)

Read a file's metadata (line count + `sha256`) or a specific line range. Always inspect a file before editing it so you have its current `sha256` and exact line numbers.

### Full file or line slice
```text
local_tool_call::view path="src/App.tsx" lines=1..120
[/local_tool_call]
```

### Metadata only (line count + sha256 without file contents)
```text
local_tool_call::view path="src-tauri/src/connector.rs" meta=true
[/local_tool_call]
```

**Parameters:**
- `path="..."` (required): Relative path from the workspace root. Path traversal (`..`) and absolute paths are rejected.
- `lines=A..B` (optional): 1-indexed inclusive line range. Omit to read the full file.
- `meta=true` (optional): Return only `total_lines` and `sha256`.

---

## 2. Edit a File (`local_tool_call::edit`)

Replace an exact 1-indexed line range (`lines=A..B`) with new content. Requires the current `sha256` returned by `view` (or by a previous `edit`).

```text
local_tool_call::edit path="src/App.tsx" sha256=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef lines=10..15
const updated = true;
console.log(updated);
[/local_tool_call]
```

**Parameters:**
- `path="..."` (required): Relative path from the workspace root.
- `sha256=...` (required): Full 64-char hex SHA-256 of the file before the edit.
- `lines=A..B` (required): 1-indexed inclusive range to replace.
- Body: Everything between the header line and `[/local_tool_call]` is spliced in to replace lines `A..B`. Use an empty body to delete lines `A..B`.

---

## 3. Run a Shell Command (`local_tool_call::cmd`)

Execute a shell command inside the workspace root (PowerShell on Windows, `sh` on Unix). Commands may require user permission in the Tauri desktop window (`Allow Once`, `Allow Session`, `Allow Forever`, or `Deny`).

### Inline command
```text
local_tool_call::cmd command="pnpm build" timeout=60
[/local_tool_call]
```

### Multi-line command
```text
local_tool_call::cmd timeout=120
cargo check --manifest-path src-tauri/Cargo.toml
[/local_tool_call]
```

### Background command (returns immediately with `id` so you can check status later)
```text
local_tool_call::cmd command="pnpm dev" background=true
[/local_tool_call]
```

**Parameters:**
- `command="..."` (optional if provided in the body): Command string to run.
- `timeout=N` (optional, default `60`, max `600` for foreground): Timeout in seconds.
- `background=true` (optional): Start in background and immediately return `{ id, status: "running" }`. Background commands run indefinitely until they exit or are stopped with `cmd_kill` (or the Kill button in Tauri). Whenever any background commands are still running, an `active_cmds_*.txt` summary with their `id`s is automatically attached to tool replies.

---

## 4. Check Command Status (`local_tool_call::cmd_status`)

Check all running and recently finished commands, or filter by a specific `id`:

```text
local_tool_call::cmd_status id="1798184532992560400"
[/local_tool_call]
```

Omit `id="..."` to list all running and recent commands.

---

## 5. Kill a Running Command (`local_tool_call::cmd_kill`)

Terminate a running command and its child process tree by `id`:

```text
local_tool_call::cmd_kill id="1798184532992560400"
[/local_tool_call]
```

---

## 6. Wait / Timer (`local_tool_call::wait`)

Pause for `1..30` seconds before attaching the result (useful when polling a background command):

```text
local_tool_call::wait seconds=5
[/local_tool_call]
```

---

## Rules for Agents
1. **Always include `[/local_tool_call]`** at the end of every tool call block so the extension knows streaming is complete and executes immediately.
2. **Never guess `sha256` or line numbers.** Run `local_tool_call::view` first, read the attached `.txt` result, then emit `local_tool_call::edit`.
3. **Use relative paths** with forward slashes (e.g. `src-tauri/src/lib.rs`).
4. **Keep edits surgical.** Prefer small line ranges over rewriting entire files.
5. **You can emit multiple `local_tool_call::view` blocks in one message**; the extension will execute them sequentially, attach all `.txt` results, and send once all are ready.
