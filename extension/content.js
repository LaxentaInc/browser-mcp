"use strict";
(() => {
    console.info("[browser-mcp] content script active on", location.origin);
    // tracks code blocks already executed or scheduled per dom element
    const EXECUTED_TEXT = new WeakMap();
    const SCHEDULED_TEXT = new WeakMap();
    const DEBOUNCE_TIMERS = new WeakMap();
    let inFlightCount = 0;
    let uploadedInBurst = 0;
    let autoSendTimer = null;
    let scanTimer = null;
    let lastRouteKey = `${location.origin}${location.pathname}`;
    let armedForNewReplies = false;
    function isInsideUserMessage(el) {
        return Boolean(el.closest([
            "user-query",
            ".user-query-container",
            '[data-is-user-message="true"]',
            '[data-testid="user-message"]',
            '[data-message-author-role="user"]',
        ].join(",")));
    }
    function isExampleOrDocBlock(raw) {
        return raw.includes("0123456789abcdef0123456789abcdef");
    }
    function isAiGeneratingNow() {
        const stopSelectors = [
            'button[aria-label*="Stop" i]',
            'button[aria-label*="Cancel" i]',
            'button[data-testid="stop-button"]',
        ];
        for (const sel of stopSelectors) {
            const el = document.querySelector(sel);
            if (el && el.offsetParent !== null)
                return true;
        }
        return false;
    }
    function parseViewCall(raw) {
        const text = raw.trim();
        if (!text.startsWith("local_tool_call::view"))
            return null;
        const pathMatch = text.match(/path="([^"]+)"/);
        if (!pathMatch)
            return null;
        const meta = /\bmeta=(true|1)\b/i.test(text);
        const linesMatch = text.match(/\blines=(\d+)\.\.(\d+)\b/);
        return {
            kind: "view",
            path: pathMatch[1],
            meta_only: meta,
            start_line: linesMatch ? Number(linesMatch[1]) : undefined,
            end_line: linesMatch ? Number(linesMatch[2]) : undefined,
        };
    }
    function parseEditCall(raw) {
        const lines = raw.split(/\r?\n/).map((l) => l.replace(/\r$/, ""));
        const headerIdx = lines.findIndex((l) => l.trim().startsWith("local_tool_call::edit"));
        if (headerIdx === -1)
            return null;
        const headerBlob = lines.slice(headerIdx, headerIdx + 5).join(" ");
        const pathMatch = headerBlob.match(/\bpath="([^"]+)"/);
        const shaMatch = headerBlob.match(/\bsha256=([a-f0-9]{16,})\b/i);
        const linesMatch = headerBlob.match(/\blines=(\d+)\.\.(\d+)\b/);
        if (!pathMatch || !shaMatch || !linesMatch)
            return null;
        let bodyStart = headerIdx + 1;
        while (bodyStart < lines.length &&
            /^\s*(path=|sha256=|lines=)/i.test(lines[bodyStart].trim())) {
            bodyStart++;
        }
        const replacement = lines
            .slice(bodyStart)
            .filter((l) => {
            const t = l.trim();
            return t !== "```" && !t.startsWith("[/local_tool_call");
        })
            .join("\n");
        return {
            kind: "edit",
            path: pathMatch[1],
            expected_sha256: shaMatch[1],
            start_line: Number(linesMatch[1]),
            end_line: Number(linesMatch[2]),
            replacement,
        };
    }
    function parseCmdCall(raw) {
        const lines = raw.split(/\r?\n/).map((l) => l.replace(/\r$/, ""));
        const headerIdx = lines.findIndex((l) => l.trim().startsWith("local_tool_call::cmd"));
        if (headerIdx === -1)
            return null;
        const headerLine = lines[headerIdx].trim();
        if (headerLine.startsWith("local_tool_call::cmd_status") ||
            headerLine.startsWith("local_tool_call::cmd_kill")) {
            return null;
        }
        const timeoutMatch = headerLine.match(/\btimeout=(\d+)\b/);
        const background = /\bbackground=(true|1)\b/i.test(headerLine);
        const inlineCmdMatch = headerLine.match(/\bcommand="([^"]+)"/);
        let command = inlineCmdMatch ? inlineCmdMatch[1] : "";
        if (!command) {
            command = lines
                .slice(headerIdx + 1)
                .filter((l) => {
                const t = l.trim();
                return t !== "```" && !t.startsWith("[/local_tool_call");
            })
                .join("\n")
                .trim();
        }
        if (!command)
            return null;
        return {
            kind: "cmd",
            command,
            timeout_secs: timeoutMatch ? Number(timeoutMatch[1]) : undefined,
            background,
        };
    }
    function parseCmdStatusCall(raw) {
        const text = raw.trim();
        if (!text.startsWith("local_tool_call::cmd_status"))
            return null;
        const idMatch = text.match(/\bid="([^"]+)"/);
        return {
            kind: "cmd_status",
            id: idMatch ? idMatch[1] : undefined,
        };
    }
    function parseCmdKillCall(raw) {
        const text = raw.trim();
        if (!text.startsWith("local_tool_call::cmd_kill"))
            return null;
        const idMatch = text.match(/\bid="([^"]+)"/);
        if (!idMatch)
            return null;
        return {
            kind: "cmd_kill",
            id: idMatch[1],
        };
    }
    function parseWaitCall(raw) {
        const text = raw.trim();
        if (!text.startsWith("local_tool_call::wait"))
            return null;
        const secMatch = text.match(/\bseconds=(\d+)\b/);
        const seconds = secMatch ? Math.max(1, Math.min(30, Number(secMatch[1]))) : 3;
        return {
            kind: "wait",
            seconds,
        };
    }
    function parseToolCall(raw) {
        return (parseEditCall(raw) ||
            parseCmdStatusCall(raw) ||
            parseCmdKillCall(raw) ||
            parseWaitCall(raw) ||
            parseCmdCall(raw) ||
            parseViewCall(raw));
    }
    function sendBg(type, payload, timeoutMs = 20000) {
        return new Promise((resolve) => {
            let settled = false;
            const timer = window.setTimeout(() => {
                if (settled)
                    return;
                settled = true;
                console.error(`[browser-mcp] sendBg(${type}) timed out after ${timeoutMs}ms`);
                resolve({
                    ok: false,
                    error: `extension bridge timed out after ${Math.round(timeoutMs / 1000)}s`,
                });
            }, timeoutMs);
            try {
                chrome.runtime.sendMessage({ type, payload }, (response) => {
                    if (settled)
                        return;
                    settled = true;
                    clearTimeout(timer);
                    if (chrome.runtime.lastError) {
                        console.error(`[browser-mcp] sendBg(${type}) runtime error:`, chrome.runtime.lastError.message);
                        resolve({ ok: false, error: chrome.runtime.lastError.message });
                    }
                    else {
                        resolve(response ?? { ok: false, error: "empty extension response" });
                    }
                });
            }
            catch (err) {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                console.error(`[browser-mcp] sendBg(${type}) threw:`, err);
                resolve({ ok: false, error: String(err) });
            }
        });
    }
    function findComposer() {
        const selectors = [
            "#prompt-textarea",
            'div.ProseMirror[contenteditable="true"]',
            'rich-textarea [contenteditable="true"]',
            'div[contenteditable="true"][role="textbox"]',
            "div.ql-editor[contenteditable='true']",
            "textarea",
        ];
        for (const sel of selectors) {
            const el = document.querySelector(sel);
            if (el)
                return el;
        }
        return null;
    }
    function findSendButton() {
        const selectors = [
            'button[data-testid="send-button"]',
            "button.send-button",
            'button[aria-label*="Send" i]',
            'button[aria-label*="Submit" i]',
            'button[type="submit"]',
            '[role="button"][aria-label*="Send" i]',
            ".ds-icon-button[role='button']",
        ];
        for (const sel of selectors) {
            const btns = document.querySelectorAll(sel);
            for (const btn of btns) {
                const label = (btn.getAttribute("aria-label") || "").toLowerCase();
                if (label.includes("stop") || label.includes("cancel"))
                    continue;
                const isDisabled = btn.disabled || btn.getAttribute("aria-disabled") === "true";
                if (!isDisabled && btn.offsetParent !== null) {
                    return btn;
                }
            }
        }
        return null;
    }
    function composerHasContentOrAttachments() {
        const composer = findComposer();
        if (!composer)
            return false;
        const text = composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement
            ? composer.value.trim()
            : (composer.innerText || "").trim();
        if (text.length > 0)
            return true;
        const scope = composer.closest("form") || composer.parentElement?.parentElement;
        if (!scope)
            return false;
        return Boolean(scope.querySelector('[data-test-id*="file" i], [class*="file" i], [class*="attachment" i]'));
    }
    function waitForCondition(predicate, timeoutMs = 10000) {
        return new Promise((resolve) => {
            if (predicate()) {
                resolve(true);
                return;
            }
            let settled = false;
            const done = (ok) => {
                if (settled)
                    return;
                settled = true;
                obs.disconnect();
                clearTimeout(timer);
                clearInterval(poller);
                resolve(ok);
            };
            const check = () => {
                if (predicate())
                    done(true);
            };
            const obs = new MutationObserver(check);
            obs.observe(document.body || document.documentElement, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ["disabled", "aria-disabled", "aria-busy", "class"],
            });
            const poller = window.setInterval(check, 250);
            const timer = window.setTimeout(() => done(false), timeoutMs);
        });
    }
    function placeCaretAtEnd(el) {
        el.focus();
        if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
            const len = el.value.length;
            el.setSelectionRange(len, len);
            return;
        }
        const sel = window.getSelection();
        if (!sel)
            return;
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
    }
    function triggerEnterOnComposer() {
        const composer = findComposer();
        if (!composer)
            return;
        armedForNewReplies = true;
        placeCaretAtEnd(composer);
        const evInit = {
            key: "Enter",
            code: "Enter",
            keyCode: 13,
            which: 13,
            bubbles: true,
            cancelable: true,
        };
        composer.dispatchEvent(new KeyboardEvent("keydown", evInit));
        composer.dispatchEvent(new KeyboardEvent("keypress", evInit));
        composer.dispatchEvent(new KeyboardEvent("keyup", evInit));
    }
    function formatResult(call, res) {
        if (call.kind === "view") {
            const r = res;
            const header = `[local_tool_result kind="view" path="${r.path ?? call.path}" total_lines=${r.total_lines ?? "?"} sha256=${r.sha256 ?? ""}]`;
            const body = r.ok === false
                ? `ERROR: ${r.error ?? "read failed"}`
                : call.meta_only
                    ? "metadata only (request lines=A..B to slice)"
                    : (r.content ?? "");
            return `${header}\n${body}\n[/local_tool_result]\n`;
        }
        if (call.kind === "edit") {
            const r = res;
            const header = `[local_tool_result kind="edit" path="${r.path ?? call.path}" total_lines=${r.total_lines ?? "?"} sha256=${r.new_sha256 ?? ""}]`;
            const body = r.ok === false ? `ERROR: ${r.error ?? "edit failed"}` : "updated";
            return `${header}\n${body}\n[/local_tool_result]\n`;
        }
        if (call.kind === "cmd_status") {
            const list = Array.isArray(res) ? res : [];
            const header = `[local_tool_result kind="cmd_status" count=${list.length}]`;
            const body = list.length === 0 ? "no running or recent commands" : JSON.stringify(list, null, 2);
            return `${header}\n${body}\n[/local_tool_result]\n`;
        }
        if (call.kind === "cmd_kill") {
            const r = res;
            const header = `[local_tool_result kind="cmd_kill" id="${call.id}" ok=${Boolean(r?.ok)}]`;
            const body = r?.ok ? "kill signal sent" : `ERROR: ${r?.error ?? "kill failed"}`;
            return `${header}\n${body}\n[/local_tool_result]\n`;
        }
        if (call.kind === "wait") {
            return `[local_tool_result kind="wait" seconds=${call.seconds}]\nwaited ${call.seconds}s\n[/local_tool_result]\n`;
        }
        const r = res;
        const header = `[local_tool_result kind="cmd" id="${r.id ?? ""}" status="${r.status ?? ""}" command=${JSON.stringify(call.command)} exit_code=${r.exit_code ?? "?"} duration_ms=${r.duration_ms ?? "?"}]`;
        if (r.status === "running") {
            return `${header}\nrunning in background (check with local_tool_call::cmd_status id="${r.id}")\n[/local_tool_result]\n`;
        }
        if (r.ok === false && !r.stdout && !r.stderr) {
            return `${header}\nERROR: ${r.error ?? "command failed"}\n[/local_tool_result]\n`;
        }
        const parts = [];
        if (r.stdout)
            parts.push(`--- STDOUT ---\n${r.stdout}`);
        if (r.stderr)
            parts.push(`--- STDERR ---\n${r.stderr}`);
        if (r.error)
            parts.push(`--- ERROR ---\n${r.error}`);
        if (parts.length === 0)
            parts.push("(no output)");
        return `${header}\n${parts.join("\n")}\n[/local_tool_result]\n`;
    }
    function buildTxtFilename(call) {
        const stamp = Date.now().toString().slice(-5);
        if (call.kind === "cmd") {
            const slug = call.command
                .replace(/[^a-z0-9]+/gi, "_")
                .replace(/^_|_$/g, "")
                .slice(0, 24) || "cmd";
            return `tool_cmd_${slug}_${stamp}.txt`;
        }
        if (call.kind === "cmd_status" || call.kind === "cmd_kill" || call.kind === "wait") {
            return `tool_${call.kind}_${stamp}.txt`;
        }
        const base = (call.path || "file").split(/[\\/]/).pop() || "file";
        const safe = base.replace(/[^a-z0-9._-]+/gi, "_");
        return `tool_${call.kind}_${safe}_${stamp}.txt`;
    }
    async function uploadTxtFile(filename, content) {
        const file = new File([content], filename, { type: "text/plain" });
        const dt = new DataTransfer();
        dt.items.add(file);
        const composer = findComposer();
        const form = composer?.closest("form");
        const candidateInputs = [
            ...(form ? Array.from(form.querySelectorAll('input[type="file"]')) : []),
            ...Array.from(document.querySelectorAll('input[type="file"]')),
        ];
        const seenInputs = new Set();
        for (const input of candidateInputs) {
            if (seenInputs.has(input))
                continue;
            seenInputs.add(input);
            const accept = (input.getAttribute("accept") || "").toLowerCase();
            if (accept && accept.includes("image/") && !accept.includes("text") && !accept.includes("*/*")) {
                continue;
            }
            try {
                input.files = dt.files;
                input.dispatchEvent(new Event("change", { bubbles: true }));
                input.dispatchEvent(new Event("input", { bubbles: true }));
                return { ok: true, method: "file-input" };
            }
            catch (err) {
                console.warn("[browser-mcp] file input attach failed:", err);
            }
        }
        if (!composer) {
            return { ok: false, error: "no file input or composer found" };
        }
        composer.focus();
        try {
            const pasteEvent = new ClipboardEvent("paste", {
                clipboardData: dt,
                bubbles: true,
                cancelable: true,
            });
            composer.dispatchEvent(pasteEvent);
            return { ok: true, method: "paste-file" };
        }
        catch (err) {
            console.warn("[browser-mcp] paste-file failed, trying drop:", err);
        }
        try {
            const dropTarget = form || composer.parentElement || composer;
            dropTarget.dispatchEvent(new DragEvent("dragenter", { dataTransfer: dt, bubbles: true }));
            dropTarget.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true }));
            dropTarget.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
            return { ok: true, method: "drop-file" };
        }
        catch (err) {
            return { ok: false, error: String(err) };
        }
    }
    function ensurePromptTextIfEmpty(text) {
        const composer = findComposer();
        if (!composer)
            return;
        const current = composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement
            ? composer.value.trim()
            : (composer.innerText || "").trim();
        if (current.length > 0)
            return;
        composer.focus();
        if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) {
            composer.value = text;
            composer.dispatchEvent(new Event("input", { bubbles: true }));
            return;
        }
        document.execCommand("insertText", false, text);
        composer.dispatchEvent(new Event("input", { bubbles: true }));
    }
    function readBlockText(el) {
        if (el.classList.contains("cm-content") || el.tagName === "PRE") {
            return el.innerText || el.textContent || "";
        }
        return el.textContent || "";
    }
    function setStatus(codeEl, text, tone = "idle") {
        const container = codeEl.closest("pre, .cm-editor") || codeEl.parentElement;
        if (!container || !container.parentElement)
            return;
        let bar = container.previousElementSibling;
        if (!bar || !bar.classList.contains("bmcp-status-line")) {
            bar = document.createElement("div");
            bar.className = "bmcp-status-line";
            container.parentElement.insertBefore(bar, container);
        }
        const nextText = `[bmcp] ${text}`;
        if (bar.dataset.tone !== tone)
            bar.dataset.tone = tone;
        if (bar.textContent !== nextText)
            bar.textContent = nextText;
    }
    function calcAttachBufferMs(fileCount) {
        let total = 0;
        for (let i = 0; i < fileCount; i++) {
            total += Math.max(50, Math.round(1000 / Math.pow(2, i)));
        }
        return total;
    }
    async function attachActiveCmdsSummaryIfAny() {
        try {
            const statusList = await sendBg("CMD_STATUS", undefined, 5000);
            if (!Array.isArray(statusList))
                return false;
            const active = statusList.filter((c) => c && c.status === "running");
            if (active.length === 0)
                return false;
            const lines = active.map((c) => `- id="${c.id}" elapsed=${Math.round((c.elapsed_ms ?? 0) / 1000)}s scope=${c.scope ?? "?"} cmd=${JSON.stringify(c.command ?? "")}`);
            const body = [
                `[active_background_commands count=${active.length}]`,
                ...lines,
                "",
                "Use local_tool_call::cmd_status id=\"...\" to inspect or local_tool_call::cmd_kill id=\"...\" to stop.",
                "[/active_background_commands]",
                "",
            ].join("\n");
            const filename = `active_cmds_${Date.now().toString().slice(-5)}.txt`;
            const up = await uploadTxtFile(filename, body);
            console.info(`[browser-mcp] attached ${filename} (${active.length} active):`, up);
            return up.ok;
        }
        catch (err) {
            console.warn("[browser-mcp] failed checking active cmds:", err);
            return false;
        }
    }
    async function tryAutoSendWhenIdle() {
        if (inFlightCount > 0 || uploadedInBurst === 0)
            return;
        const modeRes = await sendBg("GET_MODE");
        if (!modeRes || !modeRes.auto_send) {
            uploadedInBurst = 0;
            return;
        }
        const attachedActive = await attachActiveCmdsSummaryIfAny();
        const totalFiles = uploadedInBurst + (attachedActive ? 1 : 0);
        const bufferMs = calcAttachBufferMs(totalFiles);
        await new Promise((r) => setTimeout(r, bufferMs));
        if (inFlightCount > 0)
            return;
        ensurePromptTextIfEmpty("tool results attached");
        for (let attempt = 0; attempt < 4; attempt++) {
            if (inFlightCount > 0)
                return;
            triggerEnterOnComposer();
            const clearedAfterEnter = await waitForCondition(() => !composerHasContentOrAttachments(), 1200);
            if (clearedAfterEnter) {
                uploadedInBurst = 0;
                return;
            }
            if (inFlightCount > 0)
                return;
            const btn = findSendButton();
            if (btn) {
                armedForNewReplies = true;
                btn.click();
            }
            const clearedAfterClick = await waitForCondition(() => !composerHasContentOrAttachments(), 1200);
            if (clearedAfterClick) {
                uploadedInBurst = 0;
                return;
            }
        }
        uploadedInBurst = 0;
    }
    function scheduleAutoSend() {
        if (autoSendTimer !== null)
            clearTimeout(autoSendTimer);
        autoSendTimer = window.setTimeout(() => {
            autoSendTimer = null;
            tryAutoSendWhenIdle();
        }, 120);
    }
    async function runCall(codeEl, call) {
        inFlightCount++;
        const label = call.kind === "cmd"
            ? `cmd: ${call.command}`
            : call.kind === "wait"
                ? `wait ${call.seconds}s`
                : call.kind === "cmd_status" || call.kind === "cmd_kill"
                    ? `${call.kind}${call.id ? ` (${call.id})` : ""}`
                    : `${call.kind}: ${call.path}`;
        setStatus(codeEl, call.kind === "cmd" ? `awaiting permission / running ${label}...` : `running ${label}...`, "running");
        try {
            let res;
            if (call.kind === "wait") {
                await new Promise((r) => setTimeout(r, call.seconds * 1000));
                res = { ok: true, seconds: call.seconds };
            }
            else {
                const msgType = call.kind === "edit"
                    ? "EDIT_FILE"
                    : call.kind === "cmd"
                        ? "EXEC_CMD"
                        : call.kind === "cmd_status"
                            ? "CMD_STATUS"
                            : call.kind === "cmd_kill"
                                ? "CMD_KILL"
                                : "READ_FILE";
                const payload = call.kind === "edit"
                    ? {
                        path: call.path,
                        origin: location.origin,
                        expected_sha256: call.expected_sha256,
                        start_line: call.start_line,
                        end_line: call.end_line,
                        replacement: call.replacement,
                    }
                    : call.kind === "cmd"
                        ? {
                            command: call.command,
                            origin: location.origin,
                            timeout_secs: call.timeout_secs,
                            background: call.background,
                        }
                        : call.kind === "cmd_status" || call.kind === "cmd_kill"
                            ? { id: call.id }
                            : {
                                path: call.path,
                                origin: location.origin,
                                meta_only: call.meta_only,
                                start_line: call.start_line,
                                end_line: call.end_line,
                            };
                const timeoutMs = call.kind === "cmd" && !call.background
                    ? ((call.timeout_secs ?? 60) + 20) * 1000
                    : 20000;
                console.info(`[browser-mcp] executing ${label}`, payload);
                res = await sendBg(msgType, payload, timeoutMs);
                console.info(`[browser-mcp] result for ${label}:`, res);
            }
            const filename = buildTxtFilename(call);
            const resultText = formatResult(call, res);
            const upload = await uploadTxtFile(filename, resultText);
            console.info(`[browser-mcp] upload ${filename}:`, upload);
            if (!upload.ok) {
                setStatus(codeEl, `${label} -> upload failed: ${upload.error}`, "error");
                return;
            }
            uploadedInBurst++;
            if (res?.ok === false) {
                setStatus(codeEl, `${label} -> error attached (${filename})`, "error");
            }
            else {
                setStatus(codeEl, `${label} -> attached ${filename}`, "ok");
            }
        }
        catch (err) {
            console.error(`[browser-mcp] runCall(${label}) failed:`, err);
            setStatus(codeEl, `${label} -> failed: ${String(err)}`, "error");
        }
        finally {
            inFlightCount = Math.max(0, inFlightCount - 1);
            if (inFlightCount === 0) {
                scheduleAutoSend();
            }
        }
    }
    function scheduleExecution(codeEl, raw, call) {
        if (SCHEDULED_TEXT.get(codeEl) === raw)
            return;
        SCHEDULED_TEXT.set(codeEl, raw);
        const prevTimer = DEBOUNCE_TIMERS.get(codeEl);
        if (prevTimer !== undefined)
            clearTimeout(prevTimer);
        const closingTag = "[/local_tool_" + "call]";
        if (!raw.trimEnd().endsWith(closingTag)) {
            SCHEDULED_TEXT.delete(codeEl);
            setStatus(codeEl, "waiting for closing tag...", "idle");
            return;
        }
        setStatus(codeEl, `detected ${call.kind}, waiting for stream settle...`, "idle");
        const timer = window.setTimeout(() => {
            DEBOUNCE_TIMERS.delete(codeEl);
            const latestRaw = readBlockText(codeEl);
            if (EXECUTED_TEXT.get(codeEl) === latestRaw)
                return;
            const latestCall = parseToolCall(latestRaw);
            if (!latestCall)
                return;
            EXECUTED_TEXT.set(codeEl, latestRaw);
            runCall(codeEl, latestCall);
        }, 150);
        DEBOUNCE_TIMERS.set(codeEl, timer);
    }
    function getTurnContainer(el) {
        return el.closest("model-response, .response-container, [data-message-author-role], article, .ds-markdown");
    }
    function scan() {
        const currentRoute = `${location.origin}${location.pathname}`;
        if (currentRoute !== lastRouteKey) {
            lastRouteKey = currentRoute;
            armedForNewReplies = false;
        }
        const generating = isAiGeneratingNow();
        if (generating) {
            armedForNewReplies = true;
        }
        const blocks = Array.from(document.querySelectorAll("pre code, .cm-content, pre, code"));
        // find the last assistant turn container so scrolled/lazy-loaded older turns never re-execute
        let lastTurn = null;
        for (let i = blocks.length - 1; i >= 0; i--) {
            const turn = getTurnContainer(blocks[i]);
            if (turn && !isInsideUserMessage(blocks[i])) {
                lastTurn = turn;
                break;
            }
        }
        for (const codeEl of blocks) {
            if (codeEl.closest(".bmcp-status-line"))
                continue;
            if (codeEl.tagName === "PRE" && codeEl.querySelector("code, .cm-content"))
                continue;
            if (codeEl.tagName === "CODE" && codeEl.parentElement?.closest(".cm-content"))
                continue;
            const raw = readBlockText(codeEl);
            if (!raw.includes("local_tool_call::"))
                continue;
            if (EXECUTED_TEXT.get(codeEl) === raw)
                continue;
            const call = parseToolCall(raw);
            if (!call)
                continue;
            if (isInsideUserMessage(codeEl) || isExampleOrDocBlock(raw)) {
                EXECUTED_TEXT.set(codeEl, raw);
                setStatus(codeEl, "instruction / user block (ignored)", "idle");
                continue;
            }
            const turn = getTurnContainer(codeEl);
            const isOlderTurn = Boolean(lastTurn && turn && turn !== lastTurn);
            // never execute anything until a prompt was sent or ai started generating, and never execute older turns
            if (!armedForNewReplies || isOlderTurn) {
                EXECUTED_TEXT.set(codeEl, raw);
                setStatus(codeEl, `historical ${call.kind} (skipped)`, "idle");
                continue;
            }
            scheduleExecution(codeEl, raw, call);
        }
    }
    // arm execution only when the user actually sends a message or attaches instructions
    document.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
            armedForNewReplies = true;
        }
    }, true);
    document.addEventListener("click", (e) => {
        const t = e.target instanceof Element ? e.target : null;
        if (t?.closest('button[aria-label*="Send" i], button.send-button, button[data-testid="send-button"]')) {
            armedForNewReplies = true;
        }
    }, true);
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (!msg || msg.type !== "ATTACH_INSTRUCTIONS")
            return;
        uploadTxtFile("AGENT_INSTRUCTIONS.md", msg.text || "")
            .then((res) => {
            if (res.ok) {
                ensurePromptTextIfEmpty("Use the attached AGENT_INSTRUCTIONS.md tool protocol.");
            }
            sendResponse(res);
        })
            .catch((err) => sendResponse({ ok: false, error: String(err) }));
        return true;
    });
    function scheduleScan() {
        if (scanTimer !== null)
            return;
        scanTimer = window.setTimeout(() => {
            scanTimer = null;
            scan();
        }, 250);
    }
    const observer = new MutationObserver((mutations) => {
        for (const m of mutations) {
            if (m.target instanceof Element && m.target.closest(".bmcp-status-line")) {
                continue;
            }
            const onlyStatusAdded = m.addedNodes.length > 0 &&
                Array.from(m.addedNodes).every((n) => n instanceof Element && n.classList.contains("bmcp-status-line"));
            if (onlyStatusAdded)
                continue;
            scheduleScan();
            break;
        }
    });
    observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
    });
    window.setTimeout(scan, 800);
})();
