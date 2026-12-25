"use strict";
const statusEl = document.getElementById("bridge-status");
const msgEl = document.getElementById("msg");
const sendBtn = document.getElementById("send-instructions");
const copyBtn = document.getElementById("copy-instructions");
fetch("http://127.0.0.1:49300/health")
    .then((r) => {
    if (!statusEl)
        return;
    if (r.ok) {
        statusEl.textContent = "bridge online";
        statusEl.className = "status ok";
    }
    else {
        statusEl.textContent = `http ${r.status}`;
        statusEl.className = "status err";
    }
})
    .catch(() => {
    if (!statusEl)
        return;
    statusEl.textContent = "bridge offline";
    statusEl.className = "status err";
});
async function loadInstructionsText() {
    const url = chrome.runtime.getURL("instructions.md");
    const res = await fetch(url);
    if (!res.ok)
        throw new Error(`failed to load instructions.md (${res.status})`);
    return res.text();
}
sendBtn?.addEventListener("click", async () => {
    if (!sendBtn || !msgEl)
        return;
    sendBtn.disabled = true;
    msgEl.textContent = "attaching...";
    try {
        const text = await loadInstructionsText();
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab?.id) {
            msgEl.textContent = "no active tab";
            return;
        }
        const resp = (await chrome.tabs.sendMessage(tab.id, {
            type: "ATTACH_INSTRUCTIONS",
            text,
        }));
        if (resp?.ok) {
            msgEl.textContent = "attached AGENT_INSTRUCTIONS.md!";
        }
        else {
            msgEl.textContent = resp?.error || "could not attach (open an AI chat tab)";
        }
    }
    catch (err) {
        msgEl.textContent = String(err);
    }
    finally {
        sendBtn.disabled = false;
    }
});
copyBtn?.addEventListener("click", async () => {
    if (!msgEl)
        return;
    try {
        const text = await loadInstructionsText();
        await navigator.clipboard.writeText(text);
        msgEl.textContent = "copied to clipboard!";
    }
    catch (err) {
        msgEl.textContent = String(err);
    }
});
