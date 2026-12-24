import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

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

type BridgeModePayload = {
  mode: "safe" | "fast";
  auto_read_dirs: boolean;
  auto_approve_edits: boolean;
  auto_send: boolean;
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
  const [mode, setMode] = useState<"safe" | "fast">("safe");
  const [ipcError, setIpcError] = useState<string | null>(null);

  useEffect(() => {
    if (!hasTauriInternals()) {
      setIpcError("Tauri IPC missing — open via tauri dev window.");
      return;
    }

    let cancelled = false;
    const unlisteners: Array<() => void> = [];

    invoke<BridgeModePayload>("get_bridge_mode")
      .then((payload) => {
        if (cancelled) return;
        setMode(payload.mode === "fast" ? "fast" : "safe");
        setAutoReadDirs(payload.auto_read_dirs);
      })
      .catch(() => {});

    listen<ApprovalReq>("read-approval-request", (event) => {
      if (cancelled) return;
      setQueue((prev) =>
        prev.some((x) => x.id === event.payload.id) ? prev : [...prev, event.payload]
      );
    }).then((fn) => (cancelled ? fn() : unlisteners.push(fn)));

    listen<string[]>("session-dirs-updated", (event) => {
      if (!cancelled) setDirs(event.payload);
    }).then((fn) => (cancelled ? fn() : unlisteners.push(fn)));

    listen<BridgeModePayload>("bridge-mode-updated", (event) => {
      if (!cancelled) {
        setMode(event.payload.mode === "fast" ? "fast" : "safe");
        setAutoReadDirs(event.payload.auto_read_dirs);
      }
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

  async function switchMode(nextMode: "safe" | "fast") {
    const payload = await invoke<BridgeModePayload>("set_bridge_mode", { mode: nextMode });
    setMode(payload.mode === "fast" ? "fast" : "safe");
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

  const isFast = mode === "fast";

  return (
    <main className="min-h-screen bg-[#0c0c0e] px-4 py-3 font-mono text-[12px] text-[#e7e5e4] antialiased selection:bg-amber-400/20 selection:text-amber-200">
      <div className="mx-auto flex max-w-2xl flex-col gap-4">
        {/* Masthead */}
        <header className="flex flex-wrap items-baseline justify-between gap-3 border-b border-stone-800 pb-3">
          <div className="flex items-baseline gap-3">
            <h1 className="font-serif text-lg font-normal tracking-tight text-stone-100">
              Bridge Dispatch
            </h1>
            <span className="text-[10px] tracking-[0.16em] text-stone-500 uppercase tabular-nums">
              127.0.0.1:49300
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Segmented Mode Control */}
            <div
              role="group"
              aria-label="Bridge execution mode"
              className="inline-flex overflow-hidden rounded-sm border border-stone-700 bg-stone-950"
            >
              <button
                type="button"
                onClick={() => switchMode("safe")}
                className={`px-2.5 py-1 text-[10px] tracking-[0.14em] uppercase transition-colors ${
                  !isFast
                    ? "bg-stone-100 text-stone-950 font-medium"
                    : "text-stone-400 hover:bg-stone-900 hover:text-stone-200"
                }`}
              >
                safe
              </button>
              <button
                type="button"
                onClick={() => switchMode("fast")}
                className={`border-l border-stone-700 px-2.5 py-1 text-[10px] tracking-[0.14em] uppercase transition-colors ${
                  isFast
                    ? "bg-amber-400 text-stone-950 font-medium"
                    : "text-stone-400 hover:bg-stone-900 hover:text-amber-200"
                }`}
              >
                fast + send
              </button>
            </div>

            <button
              type="button"
              onClick={toggleAutoRead}
              className={`rounded-sm border px-2.5 py-1 text-[10px] tracking-[0.12em] uppercase transition-colors ${
                autoReadDirs
                  ? "border-emerald-500/40 bg-emerald-950/30 text-emerald-300"
                  : "border-stone-800 bg-stone-950 text-stone-400 hover:border-stone-700 hover:text-stone-200"
              }`}
            >
              auto-dir {autoReadDirs ? "on" : "off"}
            </button>

            <button
              type="button"
              onClick={clearDirs}
              className="rounded-sm border border-stone-800 bg-stone-950 px-2.5 py-1 text-[10px] tracking-[0.12em] uppercase text-stone-400 transition-colors hover:border-stone-700 hover:text-stone-200"
            >
              reset dirs
            </button>
          </div>
        </header>

        {/* Status Strip */}
        <div className="flex items-center justify-between border-b border-stone-900 pb-2 text-[10px] tracking-[0.12em] text-stone-500 uppercase">
          <span>
            mode:{" "}
            <strong className={isFast ? "font-medium text-amber-300" : "font-medium text-stone-200"}>
              {isFast ? "autonomous + send" : "manual edit gate"}
            </strong>
          </span>
          <span className="tabular-nums">sha256 guard active</span>
        </div>

        {ipcError && (
          <div className="rounded-sm border border-rose-500/40 bg-rose-950/25 px-3 py-2 text-[11px] text-rose-300">
            {ipcError}
          </div>
        )}

        {/* Queue */}
        <section className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between border-b border-stone-800/80 pb-1">
            <h2 className="text-[10px] tracking-[0.18em] text-stone-400 uppercase">
              Pending Queue
            </h2>
            <span className="text-[10px] tracking-[0.12em] text-stone-500 uppercase tabular-nums">
              {queue.length} {queue.length === 1 ? "item" : "items"}
            </span>
          </div>

          {queue.length === 0 ? (
            <div className="border border-dashed border-stone-800 bg-[#111114] px-3 py-2.5 text-[11px] italic text-stone-500">
              No pending approvals in buffer.
            </div>
          ) : (
            <div className="flex flex-col divide-y divide-stone-800 border border-stone-800 bg-[#111114]">
              {queue.map((req) => {
                const isEdit = req.kind === "edit";
                return (
                  <article
                    key={req.id}
                    className={`flex flex-col gap-2 px-3 py-2.5 ${
                      isEdit ? "border-l-2 border-l-amber-400 bg-amber-950/10" : "border-l-2 border-l-stone-600"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={`rounded-sm px-1.5 py-0.5 text-[9px] tracking-[0.14em] uppercase ${
                            isEdit
                              ? "bg-amber-400/15 text-amber-300"
                              : "bg-stone-800 text-stone-300"
                          }`}
                        >
                          {req.kind}
                        </span>
                        <span className="truncate text-[12px] text-stone-100">{req.path}</span>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => decide(req, true)}
                          className="rounded-sm border border-emerald-500/50 bg-emerald-600/90 px-2.5 py-1 text-[10px] tracking-[0.12em] text-stone-950 font-medium uppercase transition-colors hover:bg-emerald-500"
                        >
                          approve
                        </button>
                        <button
                          type="button"
                          onClick={() => decide(req, false)}
                          className="rounded-sm border border-stone-700 bg-stone-900 px-2.5 py-1 text-[10px] tracking-[0.12em] text-stone-300 uppercase transition-colors hover:border-rose-500/50 hover:text-rose-300"
                        >
                          deny
                        </button>
                      </div>
                    </div>

                    <div className="truncate text-[10px] text-stone-500">
                      origin: {req.origin} · dir: {req.dir}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        {/* Approved Session Directories */}
        <section className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between border-b border-stone-800/80 pb-1">
            <h2 className="text-[10px] tracking-[0.18em] text-stone-400 uppercase">
              Session Directories
            </h2>
            <span className="text-[10px] tracking-[0.12em] text-stone-500 uppercase tabular-nums">
              {dirs.length} cached
            </span>
          </div>

          {dirs.length === 0 ? (
            <div className="text-[11px] italic text-stone-500">None approved this session.</div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {dirs.map((d) => (
                <span
                  key={d}
                  className="rounded-sm border border-stone-800 bg-[#141418] px-2 py-0.5 text-[11px] text-stone-300"
                >
                  {d}
                </span>
              ))}
            </div>
          )}
        </section>

        {/* Dispatch Log */}
        <section className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between border-b border-stone-800/80 pb-1">
            <h2 className="text-[10px] tracking-[0.18em] text-stone-400 uppercase">
              Dispatch Log
            </h2>
            <span className="text-[10px] tracking-[0.12em] text-stone-500 uppercase tabular-nums">
              last {logs.length}
            </span>
          </div>

          {logs.length === 0 ? (
            <div className="text-[11px] italic text-stone-500">No decisions recorded yet.</div>
          ) : (
            <div className="flex max-h-44 flex-col divide-y divide-stone-900 overflow-y-auto border-t border-stone-800/60">
              {logs.map((entry) => (
                <div
                  key={`${entry.id}-${entry.decision}`}
                  className="flex items-center justify-between gap-3 py-1.5 text-[11px]"
                >
                  <span className="truncate text-stone-300">
                    <span className="text-stone-500 uppercase">[{entry.kind}]</span> {entry.path}
                  </span>
                  <span
                    className={`shrink-0 text-[10px] tracking-[0.12em] uppercase ${
                      entry.decision === "approved" ? "text-emerald-400" : "text-rose-400"
                    }`}
                  >
                    {entry.decision}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}