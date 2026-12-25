(() => {
  console.info("[browser-mcp] content script active on", location.origin);
  // tracks code blocks already executed, scheduled, or present in chat history
  const EXECUTED_TEXT = new WeakMap();
  const SCHEDULED_TEXT = new WeakMap();
  const DEBOUNCE_TIMERS = new WeakMap();
  let inFlightCount = 0;
  let uploadedInBurst = 0;
  let autoSendTimer = null;
  let scanTimer = null;
  let lastRouteKey = `${location.origin}${location.pathname}`;
  let routeLoadedAt = Date.now();

  function hashStr(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function seenStorageKey() {
    return `bmcp_seen_${location.origin}${location.pathname}`;
  }

  function loadSeenHashes() {
    try {
      const raw = sessionStorage.getItem(seenStorageKey());
      return new Set(raw ? JSON.parse(raw) : []);
    } catch {
      return new Set();
    }
  }

  function loadSeenCounts() {
    try {
      return JSON.parse(sessionStorage.getItem(`${seenStorageKey()}_counts`)) || {};
    } catch {
      return {};
    }
  }

  // 1 for the first block with this text on the page, 2 for the next identical one, and so on
  function occurrenceOf(raw, codeEl) {
    const text = raw.trim();
    const same = Array.from(document.querySelectorAll("pre code")).filter(
      (b) => !b.closest(".bmcp-status-line") && (b.textContent || "").trim() === text
    );
    return same.indexOf(codeEl) + 1;
  }

  function markHashSeen(raw, codeEl) {
    try {
      const counts = loadSeenCounts();
      const key = hashStr(raw.trim());
      counts[key] = Math.max(counts[key] || 0, occurrenceOf(raw, codeEl));
      sessionStorage.setItem(`${seenStorageKey()}_counts`, JSON.stringify(counts));
    } catch {
      // ignore storage quota errors
    }
  }

  function isHashSeen(raw, codeEl) {
    return occurrenceOf(raw, codeEl) <= (loadSeenCounts()[hashStr(raw.trim())] || 0);
  }

  function isInsideUserMessage(el) {
    return Boolean(
      el.closest(
        [
          "user-query",
          ".user-query-container",
          '[data-is-user-message="true"]',
          '[data-testid="user-message"]',
          '[data-message-author-role="user"]',
        ].join(",")
      )
    );
  }

  function isExampleOrDocBlock(codeEl, raw) {
    if (raw.includes("0123456789abcdef0123456789abcdef")) return true;
    const msgContainer = codeEl.closest("model-response, .response-container, article, [data-message-author-role='assistant']");
    if (msgContainer && (msgContainer.textContent || "").includes("Local Bridge Tool Protocol")) {
      return true;
    }
    return false;
  }

  function isAiGeneratingNow() {
    const stopSelectors = [
      'button[aria-label*="Stop" i]',
      'button[aria-label*="Cancel" i]',
      'button[data-testid="stop-button"]',
    ];
    for (const sel of stopSelectors) {
      const el = document.querySelector(sel);
      if (el && el.offsetParent !== null) return true;
    }
    return false;
  }

  function parseViewCall(raw) {
    const text = raw.trim();
    if (!text.startsWith("local_tool_call::view")) return null;

    const pathMatch = text.match(/path="([^"]+)"/);
    if (!pathMatch) return null;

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
    if (headerIdx === -1) return null;

    const headerBlob = lines.slice(headerIdx, headerIdx + 5).join(" ");
    const pathMatch = headerBlob.match(/\bpath="([^"]+)"/);
    const shaMatch = headerBlob.match(/\bsha256=([a-f0-9]{16,})\b/i);
    const linesMatch = headerBlob.match(/\blines=(\d+)\.\.(\d+)\b/);

    if (!pathMatch || !shaMatch || !linesMatch) return null;

    let bodyStart = headerIdx + 1;
    while (
      bodyStart < lines.length &&
      /^\s*(path=|sha256=|lines=)/i.test(lines[bodyStart].trim())
    ) {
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
    if (headerIdx === -1) return null;

    const headerLine = lines[headerIdx].trim();
    if (
      headerLine.startsWith("local_tool_call::cmd_status") ||
      headerLine.startsWith("local_tool_call::cmd_kill")
    ) {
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

    if (!command) return null;

    return {
      kind: "cmd",
      command,
      timeout_secs: timeoutMatch ? Number(timeoutMatch[1]) : undefined,
      background,
    };
  }

  function parseCmdStatusCall(raw) {
    const text = raw.trim();
    if (!text.startsWith("local_tool_call::cmd_status")) return null;
    const idMatch = text.match(/\bid="([^"]+)"/);
    return {
      kind: "cmd_status",
      id: idMatch ? idMatch[1] : undefined,
    };
  }

  function parseCmdKillCall(raw) {
    const text = raw.trim();
    if (!text.startsWith("local_tool_call::cmd_kill")) return null;
    const idMatch = text.match(/\bid="([^"]+)"/);
    if (!idMatch) return null;
    return {
      kind: "cmd_kill",
      id: idMatch[1],
    };
  }

  function parseWaitCall(raw) {
    const text = raw.trim();
    if (!text.startsWith("local_tool_call::wait")) return null;
    const secMatch = text.match(/\bseconds=(\d+)\b/);
    const seconds = secMatch ? Math.max(1, Math.min(30, Number(secMatch[1]))) : 3;
    return {
      kind: "wait",
      seconds,
    };
  }

  function parseToolCall(raw) {
    return (
      parseEditCall(raw) ||
      parseCmdStatusCall(raw) ||
      parseCmdKillCall(raw) ||
      parseWaitCall(raw) ||
      parseCmdCall(raw) ||
      parseViewCall(raw)
    );
  }

  function sendBg(type, payload) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type, payload }, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          resolve(response ?? { ok: false, error: "empty extension response" });
        }
      });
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
      if (el) return el;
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
      '.ds-icon-button[role="button"]',
    ];
    for (const sel of selectors) {
      const btns = document.querySelectorAll(sel);
      for (const btn of btns) {
        const label = (btn.getAttribute("aria-label") || "").toLowerCase();
        if (label.includes("stop") || label.includes("cancel")) continue;
        const ariaDisabled = btn.getAttribute("aria-disabled") === "true";
        if (!btn.disabled && !ariaDisabled && btn.offsetParent !== null) {
          return btn;
        }
      }
    }
    return null;
  }

  function hasPendingUploadSpinner() {
    const composer = findComposer();
    const scope = composer?.closest("form") || composer?.parentElement?.parentElement || document;
    return Boolean(
      scope.querySelector('[role="progressbar"], mat-progress-spinner, [aria-busy="true"]')
    );
  }

  function composerHasContentOrAttachments() {
    const composer = findComposer();
    if (!composer) return false;
    const text =
      composer.tagName === "TEXTAREA" || composer.tagName === "INPUT"
        ? composer.value.trim()
        : (composer.innerText || "").trim();
    if (text.length > 0) return true;
    const scope = composer.closest("form") || composer.parentElement?.parentElement;
    if (!scope) return false;
    return Boolean(scope.querySelector('[data-test-id*="file" i], [class*="file" i], [class*="attachment" i]'));
  }

  // waits until dom mutations settle or condition becomes true instead of relying on a blind fixed delay
  function waitForCondition(predicate, timeoutMs = 10000) {
    return new Promise((resolve) => {
      if (predicate()) {
        resolve(true);
        return;
      }
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        obs.disconnect();
        clearTimeout(timer);
        clearInterval(poller);
        resolve(ok);
      };
      const check = () => {
        if (predicate()) done(true);
      };
      const obs = new MutationObserver(check);
      obs.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["disabled", "aria-disabled", "aria-busy", "class"],
      });
      const poller = setInterval(check, 250);
      const timer = setTimeout(() => done(false), timeoutMs);
    });
  }

  function placeCaretAtEnd(el) {
    el.focus();
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      const len = el.value.length;
      el.setSelectionRange(len, len);
      return;
    }
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function triggerEnterOnComposer() {
    const composer = findComposer();
    if (!composer) return;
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
      const header = `[local_tool_result kind="view" path="${res.path ?? call.path}" total_lines=${res.total_lines ?? "?"} sha256=${res.sha256 ?? ""}]`;
      const body =
        res.ok === false
          ? `ERROR: ${res.error ?? "read failed"}`
          : res.meta_only
            ? "metadata only (request lines=A..B to slice)"
            : (res.content ?? "");
      return `${header}\n${body}\n[/local_tool_result]\n`;
    }

    if (call.kind === "edit") {
      const header = `[local_tool_result kind="edit" path="${res.path ?? call.path}" total_lines=${res.total_lines ?? "?"} sha256=${res.new_sha256 ?? ""}]`;
      const body = res.ok === false ? `ERROR: ${res.error ?? "edit failed"}` : "updated";
      return `${header}\n${body}\n[/local_tool_result]\n`;
    }

    if (call.kind === "cmd_status") {
      const list = Array.isArray(res) ? res : [];
      const header = `[local_tool_result kind="cmd_status" count=${list.length}]`;
      const body =
        list.length === 0
          ? "no running or recent commands"
          : JSON.stringify(list, null, 2);
      return `${header}\n${body}\n[/local_tool_result]\n`;
    }

    if (call.kind === "cmd_kill") {
      const header = `[local_tool_result kind="cmd_kill" id="${call.id}" ok=${Boolean(res?.ok)}]`;
      const body = res?.ok ? "kill signal sent" : `ERROR: ${res?.error ?? "kill failed"}`;
      return `${header}\n${body}\n[/local_tool_result]\n`;
    }

    if (call.kind === "wait") {
      return `[local_tool_result kind="wait" seconds=${call.seconds}]\nwaited ${call.seconds}s\n[/local_tool_result]\n`;
    }

    const header = `[local_tool_result kind="cmd" id="${res.id ?? ""}" status="${res.status ?? ""}" command=${JSON.stringify(call.command)} exit_code=${res.exit_code ?? "?"} duration_ms=${res.duration_ms ?? "?"}]`;
    if (res.status === "running") {
      return `${header}\nrunning in background (check with local_tool_call::cmd_status id="${res.id}")\n[/local_tool_result]\n`;
    }
    if (res.ok === false && !res.stdout && !res.stderr) {
      return `${header}\nERROR: ${res.error ?? "command failed"}\n[/local_tool_result]\n`;
    }
    const parts = [];
    if (res.stdout) parts.push(`--- STDOUT ---\n${res.stdout}`);
    if (res.stderr) parts.push(`--- STDERR ---\n${res.stderr}`);
    if (res.error) parts.push(`--- ERROR ---\n${res.error}`);
    if (parts.length === 0) parts.push("(no output)");
    return `${header}\n${parts.join("\n")}\n[/local_tool_result]\n`;
  }

  function buildTxtFilename(call) {
    const stamp = Date.now().toString().slice(-5);
    if (call.kind === "cmd") {
      const slug =
        call.command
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
      if (seenInputs.has(input)) continue;
      seenInputs.add(input);
      const accept = (input.getAttribute("accept") || "").toLowerCase();
      // skip image/media-only file inputs (e.g. chatgpt's image upload input)
      if (accept && accept.includes("image/") && !accept.includes("text") && !accept.includes("*/*")) {
        continue;
      }
      try {
        input.files = dt.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return { ok: true, method: "file-input" };
      } catch (err) {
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
    } catch (err) {
      console.warn("[browser-mcp] paste-file failed, trying drop:", err);
    }

    try {
      const dropTarget = form || composer.parentElement || composer;
      dropTarget.dispatchEvent(new DragEvent("dragenter", { dataTransfer: dt, bubbles: true }));
      dropTarget.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true }));
      dropTarget.dispatchEvent(
        new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true })
      );
      return { ok: true, method: "drop-file" };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  function ensurePromptTextIfEmpty(text) {
    const composer = findComposer();
    if (!composer) return;
    const current =
      composer.tagName === "TEXTAREA" || composer.tagName === "INPUT"
        ? composer.value.trim()
        : (composer.innerText || "").trim();
    if (current.length > 0) return;

    composer.focus();
    if (composer.tagName === "TEXTAREA" || composer.tagName === "INPUT") {
      composer.value = text;
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    document.execCommand("insertText", false, text);
    composer.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function readBlockText(el) {
    // codemirror and bare <pre> blocks often wrap lines in divs/spans, so innerText preserves newlines
    if (el.classList.contains("cm-content") || el.tagName === "PRE") {
      return el.innerText || el.textContent || "";
    }
    return el.textContent || "";
  }

  function setStatus(codeEl, text, tone = "idle") {
    const container = codeEl.closest("pre, .cm-editor") || codeEl.parentElement;
    if (!container || !container.parentElement) return;

    // place status bar right before <pre> or .cm-editor so react-managed reconcilers do not wipe it
    let bar = container.previousElementSibling;
    if (!bar || !bar.classList.contains("bmcp-status-line")) {
      bar = document.createElement("div");
      bar.className = "bmcp-status-line";
      container.parentElement.insertBefore(bar, container);
    }
    const nextText = `[bmcp] ${text}`;
    if (bar.dataset.tone !== tone) bar.dataset.tone = tone;
    if (bar.textContent !== nextText) bar.textContent = nextText;
  }

  // declining buffer per attached file: 1000ms + 500ms + 250ms + ... so multi-file bursts register before enter
  function calcAttachBufferMs(fileCount) {
    let total = 0;
    for (let i = 0; i < fileCount; i++) {
      total += Math.max(50, Math.round(1000 / Math.pow(2, i)));
    }
    return total;
  }

  async function tryAutoSendWhenIdle() {
    if (inFlightCount > 0 || uploadedInBurst === 0) return;
    const modeRes = await sendBg("GET_MODE");
    if (!modeRes || !modeRes.auto_send) {
      uploadedInBurst = 0;
      return;
    }

    const bufferMs = calcAttachBufferMs(uploadedInBurst);
    await new Promise((r) => setTimeout(r, bufferMs));
    if (inFlightCount > 0) return;

    ensurePromptTextIfEmpty("tool results attached");

    // retry Enter + Send click up to 4 times if the message stays unsent in the composer
    for (let attempt = 0; attempt < 4; attempt++) {
      if (inFlightCount > 0) return;

      triggerEnterOnComposer();
      const clearedAfterEnter = await waitForCondition(() => !composerHasContentOrAttachments(), 1200);
      if (clearedAfterEnter) {
        uploadedInBurst = 0;
        return;
      }

      if (inFlightCount > 0) return;
      const btn = findSendButton();
      if (btn) btn.click();

      const clearedAfterClick = await waitForCondition(() => !composerHasContentOrAttachments(), 1200);
      if (clearedAfterClick) {
        uploadedInBurst = 0;
        return;
      }
    }

    uploadedInBurst = 0;
  }

  function scheduleAutoSend() {
    if (autoSendTimer) clearTimeout(autoSendTimer);
    autoSendTimer = setTimeout(() => {
      autoSendTimer = null;
      tryAutoSendWhenIdle();
    }, 120);
  }

  async function runCall(codeEl, call) {
    inFlightCount++;
    const label =
      call.kind === "cmd"
        ? `cmd: ${call.command}`
        : call.kind === "wait"
          ? `wait ${call.seconds}s`
          : call.kind === "cmd_status" || call.kind === "cmd_kill"
            ? `${call.kind}${call.id ? ` (${call.id})` : ""}`
            : `${call.kind}: ${call.path}`;

    setStatus(
      codeEl,
      call.kind === "cmd" ? `awaiting permission / running ${label}...` : `running ${label}...`,
      "running"
    );

    try {
      let res;
      if (call.kind === "wait") {
        await new Promise((r) => setTimeout(r, call.seconds * 1000));
        res = { ok: true, seconds: call.seconds };
      } else {
        const msgType =
          call.kind === "edit"
            ? "EDIT_FILE"
            : call.kind === "cmd"
              ? "EXEC_CMD"
              : call.kind === "cmd_status"
                ? "CMD_STATUS"
                : call.kind === "cmd_kill"
                  ? "CMD_KILL"
                  : "READ_FILE";

        const payload =
          call.kind === "edit"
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

        res = await sendBg(msgType, payload);
      }

      const filename = buildTxtFilename(call);
      const resultText = formatResult(call, res);
      const upload = await uploadTxtFile(filename, resultText);

      if (!upload.ok) {
        setStatus(codeEl, `${label} -> upload failed: ${upload.error}`, "error");
        return;
      }

      uploadedInBurst++;
      if (res?.ok === false) {
        setStatus(codeEl, `${label} -> error attached (${filename})`, "error");
      } else {
        setStatus(codeEl, `${label} -> attached ${filename}`, "ok");
      }
    } finally {
      inFlightCount = Math.max(0, inFlightCount - 1);
      if (inFlightCount === 0) {
        scheduleAutoSend();
      }
    }
  }

  function scheduleExecution(codeEl, raw, call) {
    if (SCHEDULED_TEXT.get(codeEl) === raw) return;
    SCHEDULED_TEXT.set(codeEl, raw);

    const prevTimer = DEBOUNCE_TIMERS.get(codeEl);
    if (prevTimer) clearTimeout(prevTimer);

    // never run a half-streamed block: the closing tag must be at the very end
    const closingTag = "[/local_tool_" + "call]";
    if (!raw.trimEnd().endsWith(closingTag)) {
      SCHEDULED_TEXT.delete(codeEl);
      setStatus(codeEl, "waiting for closing tag...", "idle");
      return;
    }
    const delay = 150;

    setStatus(codeEl, `detected ${call.kind}, waiting for stream settle...`, "idle");

    const timer = setTimeout(() => {
      DEBOUNCE_TIMERS.delete(codeEl);
      const latestRaw = readBlockText(codeEl);
      if (EXECUTED_TEXT.get(codeEl) === latestRaw) return;
      const latestCall = parseToolCall(latestRaw);
      if (!latestCall) return;

      EXECUTED_TEXT.set(codeEl, latestRaw);
      markHashSeen(latestRaw, codeEl);
      runCall(codeEl, latestCall);
    }, delay);

    DEBOUNCE_TIMERS.set(codeEl, timer);
  }

  function scan() {
    const currentRoute = `${location.origin}${location.pathname}`;
    if (currentRoute !== lastRouteKey) {
      lastRouteKey = currentRoute;
      routeLoadedAt = Date.now();
    }

    const withinHydrationWindow = Date.now() - routeLoadedAt < 4500;
    const generating = isAiGeneratingNow();

    const blocks = document.querySelectorAll("pre code, .cm-content, pre, code");
    for (const codeEl of blocks) {
      if (codeEl.closest(".bmcp-status-line")) continue;
      // avoid double-visiting a <code> or <pre> that wraps an inner target we already visit
      if (codeEl.tagName === "PRE" && codeEl.querySelector("code, .cm-content")) continue;
      if (codeEl.tagName === "CODE" && codeEl.parentElement?.closest(".cm-content, pre")) continue;
      const raw = readBlockText(codeEl);
      if (!raw.includes("local_tool_call::")) continue;
      if (EXECUTED_TEXT.get(codeEl) === raw) continue;

      const call = parseToolCall(raw);
      if (!call) continue;

      // never execute examples pasted in user messages or quoted from AGENT_INSTRUCTIONS.md
      if (isInsideUserMessage(codeEl) || isExampleOrDocBlock(codeEl, raw)) {
        EXECUTED_TEXT.set(codeEl, raw);
        setStatus(codeEl, "instruction / user block (ignored)", "idle");
        continue;
      }

      // skip historical blocks only during initial page/route hydration when not actively streaming
      if (withinHydrationWindow && !generating) {
        EXECUTED_TEXT.set(codeEl, raw);
        setStatus(codeEl, `historical ${call.kind} (skipped)`, "idle");
        continue;
      }

      scheduleExecution(codeEl, raw, call);
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== "ATTACH_INSTRUCTIONS") return;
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
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scan();
    }, 250);
  }

  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.target instanceof Element && m.target.closest(".bmcp-status-line")) {
        continue;
      }
      scheduleScan();
      break;
    }
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });

  setTimeout(scan, 800);
})();
