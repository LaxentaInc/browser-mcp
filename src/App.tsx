import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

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
  const [activeTab, setActiveTab] = useState<"diffs" | "cmds" | "rules">("diffs");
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

  async function applyRoot() {
    try {
      const payload = await invoke<BridgeModePayload>("set_workspace_root", { path: rootInput });
      setModeState(payload);
      setRootInput(payload.root);
      setIpcError(null);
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
    <div className="relative flex h-screen flex-col overflow-hidden bg-[#0c0a0f] font-mono text-[12px] text-stone-200 selection:bg-violet-400/25 selection:text-violet-100">
      {/* Subtle atmospheric backdrop inspired by ColorWall */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-0 opacity-45"
        style={{
          backgroundImage:
            "radial-gradient(circle at 12% 0%, rgba(139, 92, 246, 0.22), transparent 45%), radial-gradient(circle at 88% 12%, rgba(245, 158, 11, 0.14), transparent 42%), linear-gradient(to bottom, rgba(12, 10, 15, 0.72), rgba(9, 9, 11, 0.98))",
        }}
      />

      {/* Top Control Bar */}
      <header className="relative z-10 flex flex-wrap items-center justify-between gap-3 border-b border-violet-500/20 bg-[#120f18]/90 px-4 py-2.5 backdrop-blur-md">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 rounded-full bg-violet-400 shadow-[0_0_10px_rgba(167,139,250,0.9)]" />
            <span className="font-sans text-[14px] font-bold tracking-tight text-stone-50">
              browser-mcp
            </span>
          </div>
          <span className="border border-stone-800 bg-stone-950/80 px-1.5 py-0.5 text-[10px] tracking-wider text-stone-400 tabular-nums">
            127.0.0.1:49300
          </span>
          <div className="flex items-center rounded-sm border border-stone-800 bg-[#09080c]/90">
            <input
              type="text"
              value={rootInput}
              onChange={(e) => setRootInput(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && applyRoot()}
              placeholder="Workspace root..."
              className="w-60 bg-transparent px-2.5 py-1 text-[11px] text-stone-200 outline-none placeholder:text-stone-600 focus:text-white"
            />
            <button
              type="button"
              onClick={applyRoot}
              className="border-l border-stone-800 px-2.5 py-1 text-[10px] tracking-[0.14em] text-stone-400 uppercase transition-colors hover:bg-violet-500/15 hover:text-violet-200"
            >
              set root
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => updateBridge({ mode: isFast ? "safe" : "fast" })}
            className={`rounded-sm border px-2.5 py-1 text-[10px] tracking-[0.14em] uppercase transition-colors ${
              isFast
                ? "border-emerald-400/50 bg-emerald-500/15 text-emerald-200"
                : "border-stone-700 bg-stone-900 text-stone-300"
            }`}
          >
            edits: {isFast ? "auto" : "gate"}
          </button>

          <button
            type="button"
            onClick={() => updateBridge({ auto_send: !modeState.auto_send })}
            className={`rounded-sm border px-2.5 py-1 text-[10px] tracking-[0.14em] uppercase transition-colors ${
              modeState.auto_send
                ? "border-violet-400/50 bg-violet-500/15 text-violet-200"
                : "border-stone-800 bg-stone-950 text-stone-500 hover:text-stone-300"
            }`}
          >
            auto-send: {modeState.auto_send ? "on" : "off"}
          </button>

          <button
            type="button"
            onClick={() => updateBridge({ auto_accept_cmds: !modeState.auto_accept_cmds })}
            className={`rounded-sm border px-2.5 py-1 text-[10px] tracking-[0.14em] uppercase transition-colors ${
              modeState.auto_accept_cmds
                ? "border-amber-400/60 bg-amber-500/15 text-amber-200"
                : "border-stone-800 bg-stone-950 text-stone-400 hover:border-stone-700 hover:text-stone-200"
            }`}
          >
            cmds: {modeState.auto_accept_cmds ? "auto-accept" : "ask"}
          </button>
        </div>
      </header>

      {ipcError && (
        <div className="relative z-10 border-b border-rose-500/40 bg-rose-950/35 px-4 py-2 text-[11px] text-rose-200 backdrop-blur-sm">
          {ipcError}
        </div>
      )}

      {/* Live Running Commands */}
      {runningCmds.length > 0 && (
        <section className="relative z-10 border-b border-violet-500/25 bg-[#120e1c]/85 px-4 py-2.5 backdrop-blur-md">
          <div className="mb-1.5 flex items-center justify-between text-[10px] tracking-[0.16em] text-violet-300 uppercase">
            <span className="flex items-center gap-2">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-violet-400" />
              running commands ({runningCmds.length})
            </span>
            <span className="text-violet-400/80">live</span>
          </div>
          <div className="flex flex-col gap-1.5">
            {runningCmds.map((cmd) => {
              const secs = Math.max(0, Math.floor((nowMs - cmd.started_at_ms) / 1000));
              return (
                <div
                  key={cmd.id}
                  className="flex items-center justify-between gap-3 rounded-sm border border-violet-500/25 bg-[#0a0810]/90 px-3 py-1.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[11px] font-medium text-violet-100">
                      $ {cmd.command}
                    </div>
                    <div className="text-[10px] text-stone-500 tabular-nums">
                      id: {cmd.id} | scope: {cmd.scope} | elapsed: {secs}s
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => killRunningCmd(cmd.id)}
                    className="shrink-0 rounded-sm border border-rose-400/50 bg-rose-500/15 px-2.5 py-1 text-[10px] font-semibold tracking-[0.14em] text-rose-200 uppercase transition-colors hover:bg-rose-500 hover:text-stone-950"
                  >
                    kill
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Pending Command / Gated Approval Queue */}
      {queue.length > 0 && (
        <section className="relative z-10 border-b border-amber-400/35 bg-[#19130c]/90 px-4 py-3 backdrop-blur-md">
          <div className="mb-2 flex items-center justify-between text-[10px] tracking-[0.16em] text-amber-300 uppercase">
            <span>permission required ({queue.length})</span>
            <span className="text-amber-400/80">gated action</span>
          </div>
          <div className="flex flex-col gap-2">
            {queue.map((req) => (
              <div
                key={req.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-sm border border-amber-400/30 bg-[#0d0a0c]/90 px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-[10px] tracking-[0.12em] text-stone-500 uppercase">
                    [{req.kind}] from {req.origin}
                  </div>
                  <div className="mt-0.5 truncate text-[12px] font-medium text-amber-200">
                    {req.command ? `$ ${req.command}` : req.path}
                  </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => decide(req, true, "once")}
                    className="rounded-sm border border-emerald-400/60 bg-emerald-400/90 px-2.5 py-1 text-[10px] font-semibold tracking-[0.12em] text-stone-950 uppercase transition-colors hover:bg-emerald-300"
                  >
                    allow once
                  </button>
                  {req.kind === "cmd" && (
                    <>
                      <button
                        type="button"
                        onClick={() => decide(req, true, "session")}
                        className="rounded-sm border border-violet-400/45 bg-violet-500/15 px-2.5 py-1 text-[10px] tracking-[0.12em] text-violet-200 uppercase transition-colors hover:bg-violet-500/25"
                      >
                        allow session
                      </button>
                      <button
                        type="button"
                        onClick={() => decide(req, true, "forever")}
                        className="rounded-sm border border-amber-400/50 bg-amber-500/15 px-2.5 py-1 text-[10px] tracking-[0.12em] text-amber-200 uppercase transition-colors hover:bg-amber-500/25"
                      >
                        allow forever
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => decide(req, false, "deny")}
                    className="rounded-sm border border-stone-700 bg-stone-900/90 px-2.5 py-1 text-[10px] tracking-[0.12em] text-stone-300 uppercase transition-colors hover:border-rose-400/60 hover:text-rose-200"
                  >
                    deny
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Main Split Workspace */}
      <div className="relative z-10 grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[1fr_300px]">
        {/* Left: Diffs / Command Output / Allowed Rules */}
        <main className="flex min-h-0 flex-col border-r border-violet-500/15 bg-[#0c0a0f]/75">
          <div className="flex items-center justify-between border-b border-violet-500/15 bg-[#120f18]/80 px-4 backdrop-blur-md">
            <div className="flex">
              <button
                type="button"
                onClick={() => setActiveTab("diffs")}
                className={`border-b-2 px-3.5 py-2.5 text-[10px] tracking-[0.15em] uppercase transition-colors ${
                  activeTab === "diffs"
                    ? "border-emerald-400 text-stone-50"
                    : "border-transparent text-stone-500 hover:text-stone-300"
                }`}
              >
                diffs ({diffs.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("cmds")}
                className={`border-b-2 px-3.5 py-2.5 text-[10px] tracking-[0.15em] uppercase transition-colors ${
                  activeTab === "cmds"
                    ? "border-amber-400 text-stone-50"
                    : "border-transparent text-stone-500 hover:text-stone-300"
                }`}
              >
                cmd output ({cmdOutputs.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("rules")}
                className={`border-b-2 px-3.5 py-2.5 text-[10px] tracking-[0.15em] uppercase transition-colors ${
                  activeTab === "rules"
                    ? "border-violet-400 text-stone-50"
                    : "border-transparent text-stone-500 hover:text-stone-300"
                }`}
              >
                allowed cmds ({sessionCmds.length + foreverCmds.length})
              </button>
            </div>

            {activeTab === "diffs" && diffs.length > 0 && (
              <button
                type="button"
                onClick={() => setDiffs([])}
                className="text-[10px] tracking-[0.14em] text-stone-500 uppercase transition-colors hover:text-stone-200"
              >
                clear
              </button>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            {activeTab === "diffs" && (
              <div className="flex flex-col gap-4">
                {diffs.length === 0 ? (
                  <div className="border border-dashed border-zinc-800 px-4 py-8 text-center text-[11px] text-zinc-500">
                    Waiting for file edits. Every edit from the browser AI will stream its diff here automatically.
                  </div>
                ) : (
                  diffs.map((d) => (
                    <article key={d.id} className="border border-zinc-800 bg-[#0c0c0f]">
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-[#121216] px-3 py-2">
                        <div className="flex items-center gap-3">
                          <span className="font-semibold text-zinc-100">{d.path}</span>
                          <span className="text-[11px] text-zinc-500 tabular-nums">
                            L{d.start_line}..{d.end_line}
                          </span>
                          <span className="text-[11px] text-emerald-400 tabular-nums">+{d.added}</span>
                          <span className="text-[11px] text-rose-400 tabular-nums">-{d.removed}</span>
                        </div>
                        <div className="flex items-center gap-3 text-[10px] text-zinc-500 tabular-nums">
                          <span>
                            {d.old_sha256.slice(0, 7)} -&gt; {d.new_sha256.slice(0, 7)}
                          </span>
                          <span>{fmtTime(d.timestamp_ms)}</span>
                        </div>
                      </div>

                      <div className="overflow-x-auto text-[11px] leading-[1.45]">
                        {d.lines.map((line, idx) => {
                          const rowClass =
                            line.kind === "add"
                              ? "bg-emerald-950/35 text-emerald-200"
                              : line.kind === "del"
                                ? "bg-rose-950/35 text-rose-200"
                                : "text-zinc-500";
                          const marker = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";

                          return (
                            <div key={idx} className={`flex whitespace-pre ${rowClass}`}>
                              <span className="w-10 shrink-0 select-none border-r border-zinc-800/80 px-1.5 text-right text-zinc-600 tabular-nums">
                                {line.old_line ?? ""}
                              </span>
                              <span className="w-10 shrink-0 select-none border-r border-zinc-800/80 px-1.5 text-right text-zinc-600 tabular-nums">
                                {line.new_line ?? ""}
                              </span>
                              <span className="w-5 shrink-0 select-none text-center">{marker}</span>
                              <span className="pr-3">{line.text}</span>
                            </div>
                          );
                        })}
                      </div>
                    </article>
                  ))
                )}
              </div>
            )}

            {activeTab === "cmds" && (
              <div className="flex flex-col gap-3">
                {cmdOutputs.length === 0 ? (
                  <div className="border border-dashed border-zinc-800 px-4 py-8 text-center text-[11px] text-zinc-500">
                    No commands executed yet.
                  </div>
                ) : (
                  cmdOutputs.map((c) => (
                    <article key={c.id} className="border border-zinc-800 bg-[#0c0c0f]">
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-[#121216] px-3 py-2">
                        <span className="font-medium text-amber-200">$ {c.command}</span>
                        <div className="flex items-center gap-3 text-[10px] tabular-nums">
                          <span className={c.exit_code === 0 ? "text-emerald-400" : "text-rose-400"}>
                            exit {c.exit_code}
                          </span>
                          <span className="text-zinc-500">{c.duration_ms}ms</span>
                          <span className="text-zinc-500 uppercase">{c.scope}</span>
                          <span className="text-zinc-500">{fmtTime(c.timestamp_ms)}</span>
                        </div>
                      </div>
                      {c.stdout && (
                        <pre className="max-h-60 overflow-auto border-b border-zinc-900 p-3 text-[11px] whitespace-pre-wrap text-zinc-300">
                          {c.stdout}
                        </pre>
                      )}
                      {c.stderr && (
                        <pre className="max-h-48 overflow-auto bg-rose-950/15 p-3 text-[11px] whitespace-pre-wrap text-rose-300">
                          {c.stderr}
                        </pre>
                      )}
                    </article>
                  ))
                )}
              </div>
            )}

            {activeTab === "rules" && (
              <div className="flex flex-col gap-6">
                <section>
                  <div className="mb-2 flex items-center justify-between border-b border-zinc-800 pb-1.5">
                    <h3 className="text-[11px] tracking-wider text-zinc-400 uppercase">
                      session commands ({sessionCmds.length})
                    </h3>
                    {sessionCmds.length > 0 && (
                      <button
                        type="button"
                        onClick={clearSessionCmds}
                        className="text-[10px] tracking-wider text-zinc-500 uppercase hover:text-zinc-200"
                      >
                        clear session
                      </button>
                    )}
                  </div>
                  {sessionCmds.length === 0 ? (
                    <div className="text-[11px] text-zinc-600">None allowed for session yet.</div>
                  ) : (
                    <div className="flex flex-col divide-y divide-zinc-900 border border-zinc-800">
                      {sessionCmds.map((cmd) => (
                        <div key={cmd} className="px-3 py-1.5 text-[11px] text-sky-300">
                          $ {cmd}
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                <section>
                  <div className="mb-2 border-b border-zinc-800 pb-1.5">
                    <h3 className="text-[11px] tracking-wider text-zinc-400 uppercase">
                      forever commands ({foreverCmds.length})
                    </h3>
                  </div>
                  {foreverCmds.length === 0 ? (
                    <div className="text-[11px] text-zinc-600">None persisted permanently yet.</div>
                  ) : (
                    <div className="flex flex-col divide-y divide-zinc-900 border border-zinc-800">
                      {foreverCmds.map((cmd) => (
                        <div key={cmd} className="flex items-center justify-between gap-2 px-3 py-1.5">
                          <span className="truncate text-[11px] text-amber-300">$ {cmd}</span>
                          <button
                            type="button"
                            onClick={() => removeForeverCmd(cmd)}
                            className="shrink-0 text-[10px] tracking-wider text-zinc-500 uppercase hover:text-rose-400"
                          >
                            revoke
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

        {/* Right: Compact Live Activity Feed */}
        <aside className="flex min-h-0 flex-col bg-[#0b0b0e]">
          <div className="flex items-center justify-between border-b border-zinc-800 bg-[#0d0d10] px-3 py-2">
            <span className="text-[11px] tracking-wider text-zinc-400 uppercase">
              activity ({activity.length})
            </span>
            {activity.length > 0 && (
              <button
                type="button"
                onClick={() => setActivity([])}
                className="text-[10px] tracking-wider text-zinc-500 uppercase hover:text-zinc-300"
              >
                clear
              </button>
            )}
          </div>

          <div className="min-h-0 flex-1 divide-y divide-zinc-900 overflow-y-auto">
            {activity.length === 0 ? (
              <div className="px-3 py-6 text-center text-[11px] text-zinc-600">
                No bridge events yet.
              </div>
            ) : (
              activity.map((item) => (
                <div key={`${item.id}-${item.timestamp_ms}`} className="px-3 py-2">
                  <div className="flex items-center justify-between gap-2 text-[10px]">
                    <span
                      className={
                        item.status === "ok"
                          ? "text-emerald-400 uppercase"
                          : item.status === "denied"
                            ? "text-amber-400 uppercase"
                            : "text-rose-400 uppercase"
                      }
                    >
                      [{item.kind}] {item.status}
                    </span>
                    <span className="text-zinc-600 tabular-nums">{fmtTime(item.timestamp_ms)}</span>
                  </div>
                  <div className="mt-0.5 truncate text-[11px] text-zinc-200">{item.target}</div>
                  <div className="mt-0.5 truncate text-[10px] text-zinc-500">{item.detail}</div>
                </div>
              ))
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
