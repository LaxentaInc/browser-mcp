import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";

type ApprovalReq = {
  id: string;
  path: string;
  origin: string;
  kind: "read" | "edit" | string;
  dir: string;
};

type LogEntry = {
  id: string;
  kind: string;
  path: string;
  decision: "approved" | "denied";
};

function hasTauriInternals(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  );
}

export function App() {
  const [queue, setQueue] = useState<ApprovalReq[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [dirs, setDirs] = useState<string[]>([]);
  const [autoReadDirs, setAutoReadDirs] = useState(true);
  const [ipcError, setIpcError] = useState<string | null>(null);

  useEffect(() => {
    if (!hasTauriInternals()) {
      setIpcError("Tauri IPC missing — open via tauri dev window.");
      return;
    }

    let cancelled = false;
    const unlisteners: Array<() => void> = [];

    listen<ApprovalReq>("read-approval-request", (event) => {
      if (cancelled) return;
      setQueue((prev) =>
        prev.some((x) => x.id === event.payload.id) ? prev : [...prev, event.payload]
      );
    }).then((fn) => (cancelled ? fn() : unlisteners.push(fn)));

    listen<string[]>("session-dirs-updated", (event) => {
      if (!cancelled) setDirs(event.payload);
    }).then((fn) => (cancelled ? fn() : unlisteners.push(fn)));

    return () => {
      cancelled = true;
      unlisteners.forEach((fn) => fn());
    };
  }, []);

  async function decide(req: ApprovalReq, approved: boolean) {
    await invoke("resolve_read_approval", { id: req.id, approved });
    setQueue((prev) => prev.filter((item) => item.id !== req.id));
    setLogs((prev) => [
      { id: req.id, kind: req.kind, path: req.path, decision: approved ? "approved" : "denied" },
      ...prev.slice(0, 24),
    ]);
  }

  async function toggleAutoRead() {
    const next = !autoReadDirs;
    setAutoReadDirs(next);
    await invoke("set_auto_read_dirs", { enabled: next });
  }

  async function clearDirs() {
    const next = await invoke<string[]>("clear_session_dirs");
    setDirs(next);
  }

  return (
    <main className="min-h-screen bg-zinc-950 text-zinc-100 p-3 text-xs font-mono space-y-3 select-none">
      <header className="flex items-center justify-between border-b border-zinc-800 pb-2">
        <div className="flex items-center gap-2">
          <span
            className={`h-2 w-2 rounded-full ${
              ipcError ? "bg-rose-500" : queue.length > 0 ? "bg-amber-400" : "bg-emerald-400"
            }`}
          />
          <span className="font-semibold tracking-tight">bridge :49300</span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            onClick={toggleAutoRead}
            className={`px-2 py-0.5 rounded border ${
              autoReadDirs
                ? "border-emerald-500/50 bg-emerald-500/10 text-emerald-300"
                : "border-zinc-700 text-zinc-400"
            }`}
          >
            auto-dir: {autoReadDirs ? "on" : "off"}
          </button>
          <button
            onClick={clearDirs}
            className="px-2 py-0.5 rounded border border-zinc-700 text-zinc-300 hover:bg-zinc-900"
          >
            reset dirs
          </button>
        </div>
      </header>

      {ipcError && (
        <div className="rounded border border-rose-500/50 bg-rose-950/40 px-2.5 py-2 text-rose-200">
          {ipcError}
        </div>
      )}

      <section className="space-y-1.5">
        <div className="flex items-center justify-between text-[11px] text-zinc-400">
          <span>approvals ({queue.length})</span>
          <span>edits always gated</span>
        </div>

        {queue.length === 0 ? (
          <div className="rounded border border-zinc-900 bg-zinc-900/50 px-2.5 py-2 text-zinc-500">
            No pending requests.
          </div>
        ) : (
          queue.map((req) => (
            <div
              key={req.id}
              className={`rounded border p-2.5 space-y-2 ${
                req.kind === "edit"
                  ? "border-amber-500/50 bg-amber-950/20"
                  : "border-zinc-700 bg-zinc-900/80"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-semibold text-zinc-100">{req.path}</span>
                <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] uppercase text-zinc-300">
                  {req.kind}
                </span>
              </div>
              <div className="text-[11px] text-zinc-400 truncate">
                dir: {req.dir} · {req.origin}
              </div>
              <div className="flex gap-2">
                <button
                  onClick={() => decide(req, true)}
                  className="rounded bg-emerald-600 px-2.5 py-1 text-white hover:bg-emerald-500"
                >
                  Approve
                </button>
                <button
                  onClick={() => decide(req, false)}
                  className="rounded border border-zinc-700 px-2.5 py-1 text-zinc-300 hover:bg-zinc-800"
                >
                  Deny
                </button>
              </div>
            </div>
          ))
        )}
      </section>

      <section className="space-y-1 border-t border-zinc-800 pt-2">
        <div className="text-[11px] text-zinc-400">session dirs ({dirs.length})</div>
        <div className="flex flex-wrap gap-1">
          {dirs.length === 0 ? (
            <span className="text-[11px] text-zinc-600">none yet</span>
          ) : (
            dirs.map((d) => (
              <span
                key={d}
                className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 text-[11px] text-zinc-300"
              >
                {d}
              </span>
            ))
          )}
        </div>
      </section>

      {logs.length > 0 && (
        <section className="space-y-1 border-t border-zinc-800 pt-2">
          <div className="text-[11px] text-zinc-400">log</div>
          <div className="max-h-36 overflow-y-auto space-y-1">
            {logs.map((entry) => (
              <div key={entry.id} className="flex items-center justify-between gap-2 text-[11px]">
                <span className="truncate text-zinc-300">
                  [{entry.kind}] {entry.path}
                </span>
                <span
                  className={
                    entry.decision === "approved" ? "text-emerald-400" : "text-rose-400"
                  }
                >
                  {entry.decision}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </main>
  );
}

export default App;