# Local Bridge Tool Status

Verified against the `browser-mcp` local Tauri bridge. All tools tested end-to-end.

## Tool results

| Tool | Status | Notes |
|---|---|---|
| `view` (meta=true) | PASS | Returns `total_lines` + 64-char `sha256` without file contents |
| `view` (lines=A..B) | PASS | Numbered line slice, exact ranges |
| `view` (full) | PASS | Full file + hash |
| `edit` | PASS | Applied with correct hash; stale hash correctly rejected with `sha256 mismatch` |
| `cmd` (inline) | PASS | `echo hello from the bridge` -> exit 0 |
| `cmd` (background=true) | PASS | Returns immediately with `id` + `status: running` |
| `cmd_status` (by id) | PASS | Shows running / done / killed with elapsed_ms, exit_code, stdout |
| `cmd_status` (no id) | PASS | Lists recent command history |
| `cmd_kill` | PASS | Killed running job (`ok=true`); status -> `killed`, exit_code -1, error `command killed` |
| `wait` | PASS | Paused 3s as requested |

## Environment notes

- Shell is **PowerShell on Windows** (`sh` per docs, but actually PowerShell).
  - `ls -la` FAILS (`Get-ChildItem` has no `-la` param).
  - Use `Get-ChildItem -Force`, `Start-Sleep -Seconds N`, etc.
- `edit` enforces **optimistic concurrency**: a hash mismatch aborts and asks for a re-read.
- `cmd_kill` on an already-finished job returns `ok=false` ("no running command with id ...").
- Multiple `local_tool_call::` blocks in one message execute sequentially.

## Test artifacts

- `bridge_test.txt` — 3 lines; line 3 rewritten by the edit test. sha256 `3a8f315358f3c4ad296e8d9593c996885b0a287fb1b0be471622db8d5289cce6`
- `AGENT_INSTRUCTIONS.md` — 121 lines, sha256 `6e935046f22f8ac48c311fc65a33394776ea39c044f50ae884aebb545853b73c`

Generated during a live bridge test session.
