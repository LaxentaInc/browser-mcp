const BRIDGE_URL = "http://127.0.0.1:49300";

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "HEALTH") {
    fetch(`${BRIDGE_URL}/health`)
      .then((r) => r.text())
      .then((text) => sendResponse({ ok: true, status: text }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (msg?.type === "READ_FILE") {
    fetch(`${BRIDGE_URL}/read`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(msg.payload),
    })
      .then(async (r) => ({ status: r.status, data: await r.json() }))
      .then((res) => sendResponse({ ok: res.status >= 200 && res.status < 300, ...res }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "READ_FILE") {
    fetch(`${BRIDGE_URL}/read`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(msg.payload), }) .then((r) => r.json()) .then(sendResponse) .catch((err) => sendResponse({ ok: false, error: String(err) })); return true; }  if (msg?.type === "EDIT_FILE") { fetch(`${BRIDGE_URL}/edit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(msg.payload),
    })
      .then((r) => r.json())
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
});