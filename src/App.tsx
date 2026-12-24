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

const HUD_CSS = `
  * { box-sizing: border-box; }
  html, body, #root {
    margin: 0;
    padding: 0;
    background: #09090b;
    color: #f4f4f5;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
  }
  .hud { min-height: 100vh; padding: 12px; display: flex; flex-direction: column; gap: 12px; }
  .hud-top {
    display: flex; align-items: center; justify-content: space-between;
    padding-bottom: 8px; border-bottom: 1px solid #27272a;
  }
  .hud-brand { display: flex; align-items: center; gap: 8px; font-weight: 600; }
  .hud-dot { width: 8px; height: 8px; border-radius: 999px; background: #34d399; }
  .hud-dot.warn { background: #fbbf24; }
  .hud-dot.err { background: #f43f5e; }
  .hud-actions { display: flex; gap: 6px; }
  .btn {
    background: #18181b; color: #e4e4e7; border: 1px solid #3f3f46;
    border-radius: 6px; padding: 4px 8px; font: inherit; font-size: 11px; cursor: pointer;
  }
  .btn:hover { background: #27272a; }
  .btn.on { border-color: rgba(52,211,153,.5); background: rgba(16,185,129,.14); color: #6ee7b7; }
  .btn.approve { background: #059669; border-color: #10b981; color: #fff; }
  .btn.approve:hover { background: #10b981; }
  .sec { display: flex; flex-direction: column; gap: 6px; }
  .sec-hd { display: flex; justify-content: space-between; font-size: 11px; color: #a1a1aa; }
  .empty {
    background: #111114; border: 1px solid #27272a; border-radius: 6px;
    padding: 8px 10px; color: #71717a;
  }
  .card {
    background: #141418; border: 1px solid #3f3f46; border-radius: 8px;
    padding: 10px; display: flex; flex-direction: column; gap: 6px;
  }
  .card.edit { border-color: rgba(245,158,11,.55); background: rgba(120,53,15,.18); }
  .card-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .pill { background: #27272a; color: #e4e4e7; padding: 2px 6px; border-radius: 4px; font-size: 10px; text-transform: uppercase; }
  .sub { font-size: 11px; color: #a1a1aa; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dirs { display: flex; flex-wrap: wrap; gap: 6px; }
  .dir-chip { background: #18181b; border: 1px solid #27272a; border-radius: 5px; padding: 2px 7px; font-size: 11px; color: #d4d4d8; }
  .logs { display: flex; flex-direction: column; gap: 4px; max-height: 180px; overflow-y: auto; border-top: 1px solid #27272a; padding-top: 8px; }
  .log-row { display: flex; justify-content: space-between; gap: 10px; font-size: 11px; }
  .ok { color: #34d399; }
  .no { color: #fb7185; }
`;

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

  const dotClass = ipcError ? "hud-dot err" : queue.length > 0 ? "hud-dot warn" : "hud-dot";

  return (
    <>
      <style>{HUD_CSS}</style>
      <main className="hud">
        <header className="hud-top">
          <div className="hud-brand">
            <span className={dotClass} />
            <span>bridge :49300</span>
          </div>
          <div className="hud-actions">
            <button type="button" onClick={toggleAutoRead} className={`btn ${autoReadDirs ? "on" : ""}`}>
              auto-dir: {autoReadDirs ? "on" : "off"}
            </button>
            <button type="button" onClick={clearDirs} className="btn">
              reset dirs
            </button>
          </div>
        </header>

        {ipcError && <div className="empty">{ipcError}</div>}

        <section className="sec">
          <div className="sec-hd">
            <span>approvals ({queue.length})</span>
            <span>edits always gated</span>
          </div>

          {queue.length === 0 ? (
            <div className="empty">No pending requests.</div>
          ) : (
            queue.map((req) => (
              <div key={req.id} className={`card ${req.kind === "edit" ? "edit" : ""}`}>
                <div className="card-row">
                  <strong className="sub">{req.path}</strong>
                  <span className="pill">{req.kind}</span>
                </div>
                <div className="sub">dir: {req.dir} · {req.origin}</div>
                <div className="hud-actions">
                  <button type="button" onClick={() => decide(req, true)} className="btn approve">
                    Approve
                  </button>
                  <button type="button" onClick={() => decide(req, false)} className="btn">
                    Deny
                  </button>
                </div>
              </div>
            ))
          )}
        </section>

        <section className="sec">
          <div className="sec-hd">
            <span>session dirs ({dirs.length})</span>
          </div>
          <div className="dirs">
            {dirs.length === 0 ? (
              <span className="sub">none yet</span>
            ) : (
              dirs.map((d) => (
                <span key={d} className="dir-chip">{d}</span>
              ))
            )}
          </div>
        </section>

        {logs.length > 0 && (
          <section className="logs">
            <div className="sec-hd"><span>log</span></div>
            {logs.map((entry) => (
              <div key={entry.id} className="log-row">
                <span className="sub">[{entry.kind}] {entry.path}</span>
                <span className={entry.decision === "approved" ? "ok" : "no"}>
                  {entry.decision}
                </span>
              </div>
            ))}
          </section>
        )}
      </main>
    </>
  );
}

export default App;