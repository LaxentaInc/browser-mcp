(() => {
  // tracks code blocks already executed, scheduled, or present on initial page load
  const EXECUTED_TEXT = new WeakMap();
  const SCHEDULED_TEXT = new WeakMap();
  const DEBOUNCE_TIMERS = new WeakMap();
  const PENDING_QUEUE = [];
  let isDraining = false;
  let scanTimer = null;
  let initialScanDone = false;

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
    const timeoutMatch = headerLine.match(/\btimeout=(\d+)\b/);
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
    };
  }

  function parseToolCall(raw) {
    return parseEditCall(raw) || parseCmdCall(raw) || parseViewCall(raw);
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
      'button[type="submit"]',
    ];
    for (const sel of selectors) {
      const btns = document.querySelectorAll(sel);
      for (const btn of btns) {
        if (!btn.disabled && btn.offsetParent !== null) {
          return btn;
        }
      }
    }
    return null;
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

    const header = `[local_tool_result kind="cmd" command=${JSON.stringify(call.command)} exit_code=${res.exit_code ?? "?"} duration_ms=${res.duration_ms ?? "?"}]`;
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
    const base = (call.path || "file").split(/[\\/]/).pop() || "file";
    const safe = base.replace(/[^a-z0-9._-]+/gi, "_");
    return `tool_${call.kind}_${safe}_${stamp}.txt`;
  }

  async function uploadTxtFile(filename, content) {
    const file = new File([content], filename, { type: "text/plain" });
    const dt = new DataTransfer();
    dt.items.add(file);

    const fileInputs = Array.from(document.querySelectorAll('input[type="file"]'));
    for (const input of fileInputs) {
      try {
        input.files = dt.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return { ok: true, method: "file-input" };
      } catch (err) {
        console.warn("[browser-mcp] file input attach failed:", err);
      }
    }

    const composer = findComposer();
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
      const dropTarget = composer.closest("form") || composer.parentElement || composer;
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

  function setStatus(codeEl, text, tone = "idle") {
    const container = codeEl.closest("pre") || codeEl.parentElement;
    if (!container) return;

    let bar = container.querySelector(":scope > .bmcp-status-line");
    if (!bar) {
      bar = document.createElement("div");
      bar.className = "bmcp-status-line";
      container.prepend(bar);
    }
    const nextText = `[bmcp] ${text}`;
    if (bar.dataset.tone !== tone) bar.dataset.tone = tone;
    if (bar.textContent !== nextText) bar.textContent = nextText;
  }

  async function executeCall(item) {
    const { codeEl, call } = item;
    const label = call.kind === "cmd" ? `cmd: ${call.command}` : `${call.kind}: ${call.path}`;

    setStatus(
      codeEl,
      call.kind === "cmd" ? `awaiting permission / running ${label}...` : `running ${label}...`,
      "running"
    );

    const msgType =
      call.kind === "edit" ? "EDIT_FILE" : call.kind === "cmd" ? "EXEC_CMD" : "READ_FILE";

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
            }
          : {
              path: call.path,
              origin: location.origin,
              meta_only: call.meta_only,
              start_line: call.start_line,
              end_line: call.end_line,
            };

    const res = await sendBg(msgType, payload);
    const filename = buildTxtFilename(call);
    const resultText = formatResult(call, res);
    const upload = await uploadTxtFile(filename, resultText);

    if (!upload.ok) {
      setStatus(codeEl, `${label} -> upload failed: ${upload.error}`, "error");
      return false;
    }

    if (res?.ok === false) {
      setStatus(codeEl, `${label} -> error attached (${filename})`, "error");
    } else {
      setStatus(codeEl, `${label} -> attached ${filename}`, "ok");
    }
    return true;
  }

  async function drainQueue() {
    if (isDraining) return;
    isDraining = true;
    let uploadedCount = 0;

    try {
      while (PENDING_QUEUE.length > 0) {
        const next = PENDING_QUEUE.shift();
        const uploaded = await executeCall(next);
        if (uploaded) uploadedCount++;
      }

      if (uploadedCount > 0) {
        const modeRes = await sendBg("GET_MODE");
        if (modeRes && modeRes.auto_send) {
          await new Promise((r) => setTimeout(r, 500));
          ensurePromptTextIfEmpty("tool results attached");
          await new Promise((r) => setTimeout(r, 200));
          const sendBtn = findSendButton();
          if (sendBtn) {
            sendBtn.click();
          } else {
            console.warn("[browser-mcp] auto-send enabled but send button not found or disabled");
          }
        }
      }
    } finally {
      isDraining = false;
      if (PENDING_QUEUE.length > 0) {
        drainQueue();
      }
    }
  }

  function scheduleExecution(codeEl, raw, call) {
    // guard against re-scheduling identical text while status updates mutate the dom
    if (SCHEDULED_TEXT.get(codeEl) === raw) return;
    SCHEDULED_TEXT.set(codeEl, raw);

    const prevTimer = DEBOUNCE_TIMERS.get(codeEl);
    if (prevTimer) clearTimeout(prevTimer);

    const isExplicitlyClosed = raw.includes("[/local_tool_call");
    const delay = isExplicitlyClosed ? 150 : 900;

    setStatus(codeEl, `detected ${call.kind}, waiting for stream settle...`, "idle");

    const timer = setTimeout(() => {
      DEBOUNCE_TIMERS.delete(codeEl);
      const latestRaw = codeEl.textContent || "";
      if (EXECUTED_TEXT.get(codeEl) === latestRaw) return;
      const latestCall = parseToolCall(latestRaw);
      if (!latestCall) return;

      EXECUTED_TEXT.set(codeEl, latestRaw);
      PENDING_QUEUE.push({ codeEl, call: latestCall });
      drainQueue();
    }, delay);

    DEBOUNCE_TIMERS.set(codeEl, timer);
  }

  function scan() {
    const blocks = document.querySelectorAll("pre code");
    for (const codeEl of blocks) {
      if (codeEl.closest(".bmcp-status-line")) continue;
      const raw = codeEl.textContent || "";
      if (!raw.includes("local_tool_call::")) continue;
      if (EXECUTED_TEXT.get(codeEl) === raw) continue;

      const call = parseToolCall(raw);
      if (!call) continue;

      // skip historical blocks already present when the tab first loads
      if (!initialScanDone) {
        EXECUTED_TEXT.set(codeEl, raw);
        setStatus(codeEl, `historical ${call.kind} (skipped on load)`, "idle");
        continue;
      }

      scheduleExecution(codeEl, raw, call);
    }
    initialScanDone = true;
  }

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scan();
    }, 250);
  }

  // throttle dom scans and ignore our own status-line mutations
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

  // mark existing history after initial render settles
  setTimeout(scan, 800);
})();
