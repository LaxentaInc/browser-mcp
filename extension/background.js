"use strict";
const BRIDGE_URL = "http://127.0.0.1:49300";
// shared fetch wrapper so bridge http errors are never swallowed silently
async function bridgeRequest(endpoint, method, payload) {
    try {
        const init = {
            method,
            headers: { "Content-Type": "application/json" },
        };
        if (payload !== undefined && method !== "GET") {
            init.body = JSON.stringify(payload);
        }
        const res = await fetch(`${BRIDGE_URL}${endpoint}`, init);
        const text = await res.text();
        try {
            return JSON.parse(text);
        }
        catch {
            return { ok: false, error: `HTTP ${res.status}: ${text}` };
        }
    }
    catch (err) {
        console.error(`[browser-mcp] bridge ${endpoint} failed:`, err);
        return { ok: false, error: String(err) };
    }
}
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object")
        return;
    if (msg.type === "CMD_STATUS") {
        const id = typeof msg.payload?.id === "string" ? msg.payload.id : "";
        const qs = id ? `?id=${encodeURIComponent(id)}` : "";
        bridgeRequest(`/cmd/status${qs}`, "GET").then(sendResponse);
        return true;
    }
    const routes = {
        GET_MODE: ["/mode", "GET"],
        READ_FILE: ["/read", "POST"],
        EDIT_FILE: ["/edit", "POST"],
        EXEC_CMD: ["/cmd", "POST"],
        CMD_KILL: ["/cmd/kill", "POST"],
    };
    const route = routes[msg.type];
    if (!route)
        return;
    bridgeRequest(route[0], route[1], msg.payload).then(sendResponse);
    return true;
});
