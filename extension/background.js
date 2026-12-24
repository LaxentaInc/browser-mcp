const BRIDGE_URL = "http://127.0.0.1:49300";

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "READ_FILE") {
    fetch(`${BRIDGE_URL}/read`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(msg.payload), }) .then(async (r) => { const text = await r.text(); try { return JSON.parse(text); } catch { return { ok: false, error: `HTTP ${r.status}: ${text}` }; } }) .then(sendResponse) .catch((err) => sendResponse({ ok: false, error: String(err) })); return true; }  if (msg.type === "EDIT_FILE") { fetch(`${BRIDGE_URL}/edit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(msg.payload),
    })
      .then(async (r) => {
        const text = await r.text();
        try {
          return JSON.parse(text);
        } catch {
          return { ok: false, error: `HTTP ${r.status}:${text}` };
        }
      })
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
});