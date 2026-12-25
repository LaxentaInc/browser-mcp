import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";

type ApprovalReq = {
  id: string;
  path: string;
  origin: string;
  kind: "read" | "edit" | "cmd" | string;
  dir: string;
  command?: string | null;
};

type DiffLine = {
  kind: "ctx" | "del" | "add" | string;
  old_line: number | null;
  new_line: number | null;
  text: string;
};

type EditDiffEvent = {
  id: string;
  path: string;
  start_line: number;
  end_line: number;
  old_sha256: string;
  new_sha256: string;
  added: number;
  removed: number;
  lines: DiffLine[];
  timestamp_ms: number;
};

type CmdOutputEvent = {
  id: string;
  command: string;
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
  scope: string;
  timestamp_ms: number;
};

type CmdStatusSnapshot = {
  id: string;
  command: string;
  status: string;
  scope: string;
  started_at_ms: number;
  elapsed_ms: number;
  exit_code: number | null;
  stdout: string | null;
  stderr: string | null;
  error: string | null;
};

type BridgeActivityEvent = {
  id: string;
  kind: string;
  target: string;
  status: "ok" | "denied" | "error" | string;
  detail: string;
  timestamp_ms: number;
};

type BridgeModePayload = {
  mode: "safe" | "fast";
  auto_read_dirs: boolean;
  auto_approve_edits: boolean;
  auto_send: boolean;
  auto_accept_cmds: boolean;
  root: string;
};

type WorkspaceEntry = {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
};

type WorkspaceFilePreview = {
  path: string;
  sha256: string;
  total_lines: number;
  content: string;
  truncated: boolean;
};

type WorkspaceUiState = {
  expanded_dirs: string[];
  open_file: string | null;
};

type WorkspaceHistoryPayload = {
  root: string;
  diffs: EditDiffEvent[];
  cmds: CmdOutputEvent[];
  activity: BridgeActivityEvent[];
  ui_state: WorkspaceUiState;
};

function hasTauriInternals(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  );
}

function fmtTime(ms: number): string {
  const d = new Date(ms);
  return d.toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function App() {
  const [queue, setQueue] = useState<ApprovalReq[]>([]);
  const [runningCmds, setRunningCmds] = useState<CmdStatusSnapshot[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [diffs, setDiffs] = useState<EditDiffEvent[]>([]);
  const [cmdOutputs, setCmdOutputs] = useState<CmdOutputEvent[]>([]);
  const [activity, setActivity] = useState<BridgeActivityEvent[]>([]);
  const [sessionCmds, setSessionCmds] = useState<string[]>([]);
  const [foreverCmds, setForeverCmds] = useState<string[]>([]);

  const [modeState, setModeState] = useState<BridgeModePayload>({
    mode: "fast",
    auto_read_dirs: true,
    auto_approve_edits: true,
    auto_send: true,
    auto_accept_cmds: false,
    root: "",
  });
  const [rootInput, setRootInput] = useState("");
  const [activeTab, setActiveTab] = useState<"diffs" | "files" | "cmds" | "rules">("diffs");
  const [treeCache, setTreeCache] = useState<Record<string, WorkspaceEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<string[]>([]);
  const [openFile, setOpenFile] = useState<WorkspaceFilePreview | null>(null);
  const [ipcError, setIpcError] = useState<string | null>(null);

  useEffect(() => {
    if (!hasTauriInternals()) {
      setIpcError("Tauri IPC missing - launch inside the Tauri desktop window.");
      return;
    }

    let cancelled = false;
    const unlisteners: Array<() => void> = [];

    invoke<BridgeModePayload>("get_bridge_mode")
      .then((payload) => {
        if (cancelled) return;
        setModeState(payload);
        setRootInput(payload.root);
        loadWorkspaceHistory();
      })
      .catch((err) => setIpcError(String(err)));

    invoke<[string[], string[]]>("get_allowed_cmds")
      .then(([session, forever]) => {
        if (cancelled) return;
        setSessionCmds(session);
        setForeverCmds(forever);
      })
      .catch((err) => setIpcError(String(err)));

    invoke<CmdStatusSnapshot[]>("get_running_cmds")
      .then((list) => {
        if (!cancelled) setRunningCmds(list);
      })
      .catch((err) => setIpcError(String(err)));

    listen<ApprovalReq>("read-approval-request", (event) => {
      if (cancelled) return;
      setQueue((prev) =>
        prev.some((x) => x.id === event.payload.id) ? prev : [...prev, event.payload]
      );
    }).then((fn) => (cancelled ? fn() : unlisteners.push(fn)));

    listen<CmdStatusSnapshot>("cmd-started", (event) => {
      if (cancelled) return;
      setRunningCmds((prev) =>
        prev.some((x) => x.id === event.payload.id) ? prev : [event.payload, ...prev]
      );
    }).then((fn) => (cancelled ? fn() : unlisteners.push(fn)));

    listen<CmdStatusSnapshot>("cmd-finished", (event) => {
      if (cancelled) return;
      setRunningCmds((prev) => prev.filter((x) => x.id !== event.payload.id));
    }).then((fn) => (cancelled ? fn() : unlisteners.push(fn)));

    listen<EditDiffEvent>("edit-diff", (event) => {
      if (cancelled) return;
      setDiffs((prev) => [event.payload, ...prev.slice(0, 49)]);
    }).then((fn) => (cancelled ? fn() : unlisteners.push(fn)));

    listen<CmdOutputEvent>("cmd-output", (event) => {
      if (cancelled) return;
      setCmdOutputs((prev) => [event.payload, ...prev.slice(0, 49)]);
    }).then((fn) => (cancelled ? fn() : unlisteners.push(fn)));

    listen<BridgeActivityEvent>("bridge-activity", (event) => {
      if (cancelled) return;
      setActivity((prev) => [event.payload, ...prev.slice(0, 79)]);
    }).then((fn) => (cancelled ? fn() : unlisteners.push(fn)));

    listen<BridgeModePayload>("bridge-mode-updated", (event) => {
      if (cancelled) return;
      setModeState(event.payload);
      setRootInput(event.payload.root);
    }).then((fn) => (cancelled ? fn() : unlisteners.push(fn)));

    listen<string[]>("session-cmds-updated", (event) => {
      if (!cancelled) setSessionCmds(event.payload);
    }).then((fn) => (cancelled ? fn() : unlisteners.push(fn)));

    listen<string[]>("forever-cmds-updated", (event) => {
      if (!cancelled) setForeverCmds(event.payload);
    }).then((fn) => (cancelled ? fn() : unlisteners.push(fn)));

    return () => {
      cancelled = true;
      unlisteners.forEach((fn) => fn());
    };
  }, []);

  useEffect(() => {
    if (runningCmds.length === 0) return;
    const timer = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(timer);
  }, [runningCmds.length]);

  async function killRunningCmd(id: string) {
    try {
      await invoke("kill_running_cmd", { id });
    } catch (err) {
      setIpcError(String(err));
    }
  }

  async function decide(
    req: ApprovalReq,
    approved: boolean,
    scope: "once" | "session" | "forever" | "deny"
  ) {
    try {
      await invoke("resolve_approval", { id: req.id, approved, scope });
      setQueue((prev) => prev.filter((item) => item.id !== req.id));
    } catch (err) {
      setIpcError(String(err));
    }
  }

  async function updateBridge(patch: {
    mode?: "safe" | "fast";
    auto_send?: boolean;
    auto_accept_cmds?: boolean;
  }) {
    try {
      const payload = await invoke<BridgeModePayload>("set_bridge_mode", {
        mode: patch.mode ?? null,
        autoSend: patch.auto_send ?? null,
        autoAcceptCmds: patch.auto_accept_cmds ?? null,
      });
      setModeState(payload);
      setIpcError(null);
    } catch (err) {
      setIpcError(String(err));
    }
  }

  async function fetchDir(relDir: string): Promise<WorkspaceEntry[]> {
    try {
      const entries = await invoke<WorkspaceEntry[]>("list_workspace_dir", { relDir });
      setTreeCache((prev) => ({ ...prev, [relDir]: entries }));
      return entries;
    } catch (err) {
      setIpcError(String(err));
      return [];
    }
  }

  async function persistUiState(nextExpanded: string[], nextOpenFile: string | null) {
    try {
      await invoke("save_workspace_ui_state", {
        expandedDirs: nextExpanded,
        openFile: nextOpenFile,
      });
    } catch (err) {
      setIpcError(String(err));
    }
  }

  async function toggleDir(relDir: string) {
    const isExpanded = expandedDirs.includes(relDir);
    const nextExpanded = isExpanded
      ? expandedDirs.filter((d) => d !== relDir)
      : [...expandedDirs, relDir];
    setExpandedDirs(nextExpanded);
    if (!isExpanded && !treeCache[relDir]) {
      await fetchDir(relDir);
    }
    await persistUiState(nextExpanded, openFile?.path ?? null);
  }

  async function refreshTree(dirsOverride?: string[]) {
    const targets = [".", ...(dirsOverride ?? expandedDirs)];
    const entriesList = await Promise.all(
      targets.map(async (dir) => [dir, await invoke<WorkspaceEntry[]>("list_workspace_dir", { relDir: dir }).catch(() => [])] as const)
    );
    const nextCache: Record<string, WorkspaceEntry[]> = {};
    for (const [dir, list] of entriesList) {
      nextCache[dir] = list;
    }
    setTreeCache(nextCache);
  }

  async function openWorkspaceFile(relPath: string, persist = true) {
    try {
      const preview = await invoke<WorkspaceFilePreview>("read_workspace_file", { relPath });
      setOpenFile(preview);
      setIpcError(null);
      if (persist) {
        await persistUiState(expandedDirs, preview.path);
      }
    } catch (err) {
      setIpcError(String(err));
    }
  }

  async function loadWorkspaceHistory() {
    try {
      const history = await invoke<WorkspaceHistoryPayload>("get_workspace_history");
      setDiffs(history.diffs);
      setCmdOutputs(history.cmds);
      setActivity(history.activity);

      const savedExpanded = history.ui_state?.expanded_dirs ?? [];
      const savedFile = history.ui_state?.open_file ?? null;
      setExpandedDirs(savedExpanded);
      await refreshTree(savedExpanded);
      if (savedFile) {
        await openWorkspaceFile(savedFile, false);
      } else {
        setOpenFile(null);
      }
    } catch (err) {
      setIpcError(String(err));
    }
  }

  async function applyRoot(overridePath?: string) {
    try {
      const target = (overridePath ?? rootInput).trim();
      if (!target) return;
      const payload = await invoke<BridgeModePayload>("set_workspace_root", { path: target });
      setModeState(payload);
      setRootInput(payload.root);
      setTreeCache({});
      setExpandedDirs([]);
      setOpenFile(null);
      await loadWorkspaceHistory();
      setIpcError(null);
    } catch (err) {
      setIpcError(String(err));
    }
  }

  async function browseFolder() {
    try {
      const selected = await openDialog({
        directory: true,
        multiple: false,
        title: "Select Workspace Root",
        defaultPath: rootInput || undefined,
      });
      if (typeof selected === "string" && selected.length > 0) {
        await applyRoot(selected);
      }
    } catch (err) {
      setIpcError(String(err));
    }
  }

  async function clearSessionCmds() {
    const next = await invoke<string[]>("clear_session_cmds");
    setSessionCmds(next);
  }

  async function removeForeverCmd(command: string) {
    const next = await invoke<string[]>("remove_forever_cmd", { command });
    setForeverCmds(next);
  }

  const isFast = modeState.mode === "fast";

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[#f8f9fb] font-sans text-[14px] leading-relaxed text-slate-800 antialiased selection:bg-slate-900 selection:text-white">
      {/* Top Control Bar */}
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 bg-white px-6 py-3.5">
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex items-center gap-2.5">
            <span className="text-[15px] font-semibold tracking-tight text-slate-900">
              browser-mcp
            </span>
          </div>
          <span className="text-[12px] text-slate-400 tabular-nums">127.0.0.1:49300</span>
          <div className="flex items-center border-b border-slate-300 focus-within:border-slate-900">
            <input
              type="text"
              value={rootInput}
              onChange={(e) => setRootInput(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && applyRoot()}
              placeholder="Workspace root..."
              className="w-60 bg-transparent py-1 text-[13px] text-slate-800 outline-none placeholder:text-slate-400"
            />
            <button
              type="button"
              onClick={browseFolder}
              className="pl-3 py-1 text-[12px] font-medium text-slate-700 transition-colors hover:text-slate-900"
            >
              Browse
            </button>
            <button
              type="button"
              onClick={() => applyRoot()}
              className="pl-3 py-1 text-[12px] font-medium text-slate-500 transition-colors hover:text-slate-900"
            >
              Set
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-5 text-[13px]">
          <button
            type="button"
            onClick={() => updateBridge({ mode: isFast ? "safe" : "fast" })}
            className={`border-b pb-0.5 transition-colors ${
              isFast
                ? "border-slate-900 font-medium text-slate-900"
                : "border-transparent text-slate-500 hover:text-slate-900"
            }`}
          >
            Edits: {isFast ? "Auto" : "Gate"}
          </button>

          <button
            type="button"
            onClick={() => updateBridge({ auto_send: !modeState.auto_send })}
            className={`border-b pb-0.5 transition-colors ${
              modeState.auto_send
                ? "border-slate-900 font-medium text-slate-900"
                : "border-transparent text-slate-500 hover:text-slate-900"
            }`}
          >
            Auto-send: {modeState.auto_send ? "On" : "Off"}
          </button>

          <button
            type="button"
            onClick={() => updateBridge({ auto_accept_cmds: !modeState.auto_accept_cmds })}
            className={`border-b pb-0.5 transition-colors ${
              modeState.auto_accept_cmds
                ? "border-slate-900 font-medium text-slate-900"
                : "border-transparent text-slate-500 hover:text-slate-900"
            }`}
          >
            Cmds: {modeState.auto_accept_cmds ? "Auto" : "Ask"}
          </button>
        </div>
      </header>

      {ipcError && (
        <div className="border-b border-rose-200 bg-rose-50 px-6 py-2.5 text-[13px] text-rose-700">
          {ipcError}
        </div>
      )}
      {runningCmds.length > 0 && (
        <section className="border-b border-slate-200 bg-white px-6 py-3">
          <div className="mb-2 flex items-center justify-between text-[12px] font-medium text-slate-600">
            <span className="flex items-center gap-2">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-slate-900" />
              Running commands ({runningCmds.length})
            </span>
            <span className="text-slate-400">Live</span>
          </div>
          <div className="divide-y divide-slate-100 border border-slate-200 bg-[#f8f9fb]">
            {runningCmds.map((cmd) => {
              const secs = Math.max(0, Math.floor((nowMs - cmd.started_at_ms) / 1000));
              return (
                <div key={cmd.id} className="flex items-center justify-between gap-4 px-4 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-mono text-[13px] text-slate-900">
                      $ {cmd.command}
                    </div>
                    <div className="mt-0.5 text-[12px] text-slate-500 tabular-nums">
                      id {cmd.id} · {cmd.scope} · {secs}s
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => killRunningCmd(cmd.id)}
                    className="shrink-0 border border-slate-300 bg-white px-3 py-1 text-[12px] font-medium text-rose-700 transition-colors hover:border-rose-300 hover:bg-rose-50"
                  >
                    Kill
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Pending Command / Gated Approval Queue */}
      {queue.length > 0 && (
        <section className="border-b border-slate-200 bg-white px-6 py-3.5">
          <div className="mb-2 flex items-center justify-between text-[12px] font-medium text-slate-600">
            <span>Permission required ({queue.length})</span>
            <span className="text-slate-400">Gated action</span>
          </div>
          <div className="divide-y divide-slate-100 border border-slate-200 bg-[#f8f9fb]">
            {queue.map((req) => (
              <div
                key={req.id}
                className="flex flex-wrap items-center justify-between gap-4 px-4 py-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-[12px] text-slate-500">
                    {req.kind} · {req.origin}
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[13px] font-medium text-slate-900">
                    {req.command ? `$ ${req.command}` : req.path}
                  </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-3 text-[12px]">
                  <button
                    type="button"
                    onClick={() => decide(req, true, "once")}
                    className="border border-slate-900 bg-slate-900 px-3 py-1 font-medium text-white transition-colors hover:bg-slate-800"
                  >
                    Allow once
                  </button>
                  {req.kind === "cmd" && (
                    <>
                      <button
                        type="button"
                        onClick={() => decide(req, true, "session")}
                        className="border border-slate-300 bg-white px-3 py-1 text-slate-700 transition-colors hover:border-slate-900 hover:text-slate-900"
                      >
                        Allow session
                      </button>
                      <button
                        type="button"
                        onClick={() => decide(req, true, "forever")}
                        className="border border-slate-300 bg-white px-3 py-1 text-slate-700 transition-colors hover:border-slate-900 hover:text-slate-900"
                      >
                        Allow forever
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => decide(req, false, "deny")}
                    className="px-2 py-1 text-slate-500 transition-colors hover:text-rose-700"
                  >
                    Deny
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Main Split Workspace */}
      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[1fr_320px]">
        {/* Left: Diffs / Command Output / Allowed Rules */}
        <main className="flex min-h-0 flex-col border-r border-slate-200 bg-[#f8f9fb]">
          <div className="flex items-center justify-between border-b border-slate-200 bg-white px-6">
            <div className="flex gap-6">
              <button
                type="button"
                onClick={() => setActiveTab("diffs")}
                className={`border-b-2 py-3 text-[13px] transition-colors ${
                  activeTab === "diffs"
                    ? "border-slate-900 font-medium text-slate-900"
                    : "border-transparent text-slate-500 hover:text-slate-900"
                }`}
              >
                Diffs ({diffs.length})
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveTab("files");
                  refreshTree();
                }}
                className={`border-b-2 py-3 text-[13px] transition-colors ${
                  activeTab === "files"
                    ? "border-slate-900 font-medium text-slate-900"
                    : "border-transparent text-slate-500 hover:text-slate-900"
                }`}
              >
                Files
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("cmds")}
                className={`border-b-2 py-3 text-[13px] transition-colors ${
                  activeTab === "cmds"
                    ? "border-slate-900 font-medium text-slate-900"
                    : "border-transparent text-slate-500 hover:text-slate-900"
                }`}
              >
                Command output ({cmdOutputs.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("rules")}
                className={`border-b-2 py-3 text-[13px] transition-colors ${
                  activeTab === "rules"
                    ? "border-slate-900 font-medium text-slate-900"
                    : "border-transparent text-slate-500 hover:text-slate-900"
                }`}
              >
                Allowed commands ({sessionCmds.length + foreverCmds.length})
              </button>
            </div>

            {activeTab === "diffs" && diffs.length > 0 && (
              <button
                type="button"
                onClick={() => setDiffs([])}
                className="text-[12px] text-slate-500 transition-colors hover:text-slate-900"
              >
                Clear
              </button>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-6">
            {activeTab === "diffs" && (
              <div className="flex flex-col gap-5">
                {diffs.length === 0 ? (
                  <div className="border border-slate-200 bg-white px-6 py-10 text-center text-[13px] text-slate-500">
                    Waiting for file edits. Every edit from the browser AI will stream its diff here automatically.
                  </div>
                ) : (
                  diffs.map((d) => (
                    <article key={d.id} className="border border-slate-200 bg-white">
                      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-[#f8f9fb] px-4 py-2.5">
                        <div className="flex items-center gap-3">
                          <span className="font-mono text-[13px] font-medium text-slate-900">
                            {d.path}
                          </span>
                          <span className="text-[12px] text-slate-500 tabular-nums">
                            L{d.start_line}..{d.end_line}
                          </span>
                          <span className="text-[12px] font-medium text-emerald-700 tabular-nums">
                            +{d.added}
                          </span>
                          <span className="text-[12px] font-medium text-rose-700 tabular-nums">
                            -{d.removed}
                          </span>
                        </div>
                        <div className="flex items-center gap-3 text-[12px] text-slate-400 tabular-nums">
                          <span className="font-mono">
                            {d.old_sha256.slice(0, 7)} -&gt; {d.new_sha256.slice(0, 7)}
                          </span>
                          <span>{fmtTime(d.timestamp_ms)}</span>
                        </div>
                      </div>

                      <div className="overflow-x-auto font-mono text-[12.5px] leading-[1.55]">
                        {d.lines.map((line, idx) => {
                          const rowClass =
                            line.kind === "add"
                              ? "bg-emerald-50/80 text-emerald-950"
                              : line.kind === "del"
                                ? "bg-rose-50/80 text-rose-950"
                                : "text-slate-600";
                          const marker = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";

                          return (
                            <div key={idx} className={`flex whitespace-pre ${rowClass}`}>
                              <span className="w-11 shrink-0 select-none border-r border-slate-200/80 px-2 text-right text-slate-400 tabular-nums">
                                {line.old_line ?? ""}
                              </span>
                              <span className="w-11 shrink-0 select-none border-r border-slate-200/80 px-2 text-right text-slate-400 tabular-nums">
                                {line.new_line ?? ""}
                              </span>
                              <span className="w-6 shrink-0 select-none text-center text-slate-400">
                                {marker}
                              </span>
                              <span className="pr-4">{line.text}</span>
                            </div>
                          );
                        })}
                      </div>
                    </article>
                  ))
                )}
              </div>
            )}

            {activeTab === "files" && (
              <div className="grid h-full min-h-[420px] grid-cols-1 border border-slate-200 bg-white md:grid-cols-[260px_1fr]">
                {/* Expandable Directory Tree */}
                <div className="flex min-h-0 flex-col border-b border-slate-200 md:border-r md:border-b-0">
                  <div className="flex items-center justify-between border-b border-slate-200 bg-[#f8f9fb] px-3 py-2 text-[12px] text-slate-600">
                    <span className="truncate font-mono font-medium">Explorer</span>
                    <button
                      type="button"
                      onClick={() => refreshTree()}
                      className="shrink-0 text-[11px] font-medium text-slate-500 hover:text-slate-900"
                    >
                      Refresh
                    </button>
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto py-1">
                    {(() => {
                      const renderNodes = (dir: string, depth: number) => {
                        const entries = treeCache[dir] ?? [];
                        return entries.map((entry) => {
                          const isExpanded = entry.is_dir && expandedDirs.includes(entry.path);
                          const isSelected = !entry.is_dir && openFile?.path === entry.path;
                          return (
                            <div key={entry.path}>
                              <button
                                type="button"
                                onClick={() =>
                                  entry.is_dir ? toggleDir(entry.path) : openWorkspaceFile(entry.path)
                                }
                                style={{ paddingLeft: `${10 + depth * 14}px` }}
                                className={`flex w-full items-center justify-between pr-3 py-1 text-left text-[12px] transition-colors hover:bg-slate-50 ${
                                  isSelected
                                    ? "bg-slate-100 font-medium text-slate-900"
                                    : "text-slate-700"
                                }`}
                              >
                                <span className="flex min-w-0 items-center gap-1.5 truncate font-mono">
                                  <span className="w-3 shrink-0 text-[10px] text-slate-400">
                                    {entry.is_dir ? (isExpanded ? "v" : ">") : ""}
                                  </span>
                                  <span className="truncate">
                                    {entry.is_dir ? `${entry.name}/` : entry.name}
                                  </span>
                                </span>
                                {!entry.is_dir && (
                                  <span className="ml-2 shrink-0 text-[11px] text-slate-400 tabular-nums">
                                    {entry.size < 1024
                                      ? `${entry.size}B`
                                      : `${Math.round(entry.size / 1024)}K`}
                                  </span>
                                )}
                              </button>
                              {isExpanded && renderNodes(entry.path, depth + 1)}
                            </div>
                          );
                        });
                      };
                      return renderNodes(".", 0);
                    })()}
                  </div>
                </div>

                {/* File Preview */}
                <div className="flex min-h-0 flex-col">
                  {!openFile ? (
                    <div className="flex flex-1 items-center justify-center p-6 text-[13px] text-slate-400">
                      Select a file on the left to inspect it.
                    </div>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-[#f8f9fb] px-4 py-2 text-[12px]">
                        <span className="font-mono font-medium text-slate-900">{openFile.path}</span>
                        <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                          {openFile.total_lines} lines · sha256 {openFile.sha256.slice(0, 10)}
                          {openFile.truncated ? " · truncated 512KB" : ""}
                        </span>
                      </div>
                      <div className="min-h-0 flex-1 overflow-auto py-1 font-mono text-[12px] leading-[1.5]">
                        {openFile.content.split(/\r?\n/).map((line, i) => (
                          <div key={i} className="flex whitespace-pre hover:bg-slate-50">
                            <span className="w-12 shrink-0 select-none border-r border-slate-100 px-2 text-right text-slate-400 tabular-nums">
                              {i + 1}
                            </span>
                            <span className="pl-3 pr-4 text-slate-800">{line}</span>
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}

            {activeTab === "cmds" && (
              <div className="flex flex-col gap-4">
                {cmdOutputs.length === 0 ? (
                  <div className="border border-slate-200 bg-white px-6 py-10 text-center text-[13px] text-slate-500">
                    No commands executed yet.
                  </div>
                ) : (
                  cmdOutputs.map((c) => (
                    <article key={c.id} className="border border-slate-200 bg-white">
                      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-[#f8f9fb] px-4 py-2.5">
                        <span className="font-mono text-[13px] font-medium text-slate-900">
                          $ {c.command}
                        </span>
                        <div className="flex items-center gap-3 text-[12px] tabular-nums">
                          <span
                            className={
                              c.exit_code === 0
                                ? "font-medium text-emerald-700"
                                : "font-medium text-rose-700"
                            }
                          >
                            exit {c.exit_code}
                          </span>
                          <span className="text-slate-500">{c.duration_ms}ms</span>
                          <span className="text-slate-500">{c.scope}</span>
                          <span className="text-slate-400">{fmtTime(c.timestamp_ms)}</span>
                        </div>
                      </div>
                      {c.stdout && (
                        <pre className="max-h-64 overflow-auto border-b border-slate-100 p-4 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap text-slate-800">
                          {c.stdout}
                        </pre>
                      )}
                      {c.stderr && (
                        <pre className="max-h-48 overflow-auto bg-rose-50/70 p-4 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap text-rose-900">
                          {c.stderr}
                        </pre>
                      )}
                    </article>
                  ))
                )}
              </div>
            )}

            {activeTab === "rules" && (
              <div className="flex flex-col gap-7">
                <section>
                  <div className="mb-2.5 flex items-center justify-between border-b border-slate-200 pb-2">
                    <h3 className="text-[13px] font-medium text-slate-700">
                      Session commands ({sessionCmds.length})
                    </h3>
                    {sessionCmds.length > 0 && (
                      <button
                        type="button"
                        onClick={clearSessionCmds}
                        className="text-[12px] text-slate-500 transition-colors hover:text-slate-900"
                      >
                        Clear session
                      </button>
                    )}
                  </div>
                  {sessionCmds.length === 0 ? (
                    <div className="text-[13px] text-slate-400">None allowed for session yet.</div>
                  ) : (
                    <div className="divide-y divide-slate-100 border border-slate-200 bg-white">
                      {sessionCmds.map((cmd) => (
                        <div key={cmd} className="px-4 py-2 font-mono text-[13px] text-slate-800">
                          $ {cmd}
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                <section>
                  <div className="mb-2.5 border-b border-slate-200 pb-2">
                    <h3 className="text-[13px] font-medium text-slate-700">
                      Forever commands ({foreverCmds.length})
                    </h3>
                  </div>
                  {foreverCmds.length === 0 ? (
                    <div className="text-[13px] text-slate-400">None persisted permanently yet.</div>
                  ) : (
                    <div className="divide-y divide-slate-100 border border-slate-200 bg-white">
                      {foreverCmds.map((cmd) => (
                        <div
                          key={cmd}
                          className="flex items-center justify-between gap-3 px-4 py-2"
                        >
                          <span className="truncate font-mono text-[13px] text-slate-800">
                            $ {cmd}
                          </span>
                          <button
                            type="button"
                            onClick={() => removeForeverCmd(cmd)}
                            className="shrink-0 text-[12px] text-slate-500 transition-colors hover:text-rose-700"
                          >
                            Revoke
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            )}
          </div>
        </main>

        {/* Right: Live Activity Feed */}
        <aside className="flex min-h-0 flex-col bg-white">
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
            <span className="text-[13px] font-medium text-slate-700">
              Activity ({activity.length})
            </span>
            {activity.length > 0 && (
              <button
                type="button"
                onClick={() => setActivity([])}
                className="text-[12px] text-slate-500 transition-colors hover:text-slate-900"
              >
                Clear
              </button>
            )}
          </div>

          <div className="min-h-0 flex-1 divide-y divide-slate-100 overflow-y-auto">
            {activity.length === 0 ? (
              <div className="px-4 py-8 text-center text-[13px] text-slate-400">
                No bridge events yet.
              </div>
            ) : (
              activity.map((item) => (
                <div key={`${item.id}-${item.timestamp_ms}`} className="px-4 py-3">
                  <div className="flex items-center justify-between gap-2 text-[12px]">
                    <span
                      className={
                        item.status === "ok"
                          ? "font-medium text-emerald-700"
                          : item.status === "denied"
                            ? "font-medium text-amber-700"
                            : "font-medium text-rose-700"
                      }
                    >
                      {item.kind} · {item.status}
                    </span>
                    <span className="text-slate-400 tabular-nums">
                      {fmtTime(item.timestamp_ms)}
                    </span>
                  </div>
                  <div className="mt-1 truncate font-mono text-[12.5px] text-slate-900">
                    {item.target}
                  </div>
                  <div className="mt-0.5 truncate text-[12px] text-slate-500">{item.detail}</div>
                </div>
              ))
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
