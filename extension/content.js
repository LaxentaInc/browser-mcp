(() => {
  const PROCESSED_TEXT = new WeakMap();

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
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.replace(/\r$/, ""));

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

  function parseToolCall(raw) {
    return parseEditCall(raw) || parseViewCall(raw);
  }

  function findComposer() {
    const selectors = [
      'rich-textarea [contenteditable="true"]',
      'div[contenteditable="true"][role="textbox"]',
      'div.ql-editor[contenteditable="true"]',
      'textarea',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  function insertIntoComposer(text) {
    const el = findComposer();
    if (!el) {
      console.warn("[browser-mcp] composer not found");
      return false;
    }

    el.focus();

    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      const start = el.selectionStart ?? el.value.length;
      const end = el.selectionEnd ?? el.value.length;
      el.value = el.value.slice(0, start) + text + el.value.slice(end);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }

    // Try execCommand first, then clipboard-paste fallback so newlines survive
    const before = el.innerText;
    document.execCommand("insertText", false, text);
    if (el.innerText !== before && el.innerText.includes("[/local_tool_result]")) {
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }

    try {
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      const pasteEvent = new ClipboardEvent("paste", {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      });
      el.dispatchEvent(pasteEvent);
    } catch {
      el.textContent = `${el.textContent ?? ""}\n${text}`;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return true;
  }

  function formatResult(call, res) {
    if (call.kind === "view") {
      const header = `[local_tool_result path="${res.path ?? call.path}" total_lines=${res.total_lines ?? "?"} sha256=${res.sha256 ?? ""}]`;
      const body =
        res.ok === false
          ? `ERROR: ${res.error ?? "read failed"}`
          : res.meta_only
            ? "metadata only (request lines=A..B to slice)"
            : (res.content ?? "");
      return `${header}\n${body}\n[/local_tool_result]\n`;
    }

    const header = `[local_tool_result kind="edit" path="${res.path ?? call.path}" total_lines=${res.total_lines ?? "?"} sha256=${res.new_sha256 ?? ""}]`;
    const body =
      res.ok === false
        ? `ERROR: ${res.error ?? "edit failed"}`
        : "updated";
    return `${header}\n${body}\n[/local_tool_result]\n`;
  }

  function attachBar(codeEl, call) {
    const container = codeEl.closest("pre") || codeEl.parentElement;
    if (!container) return;

    let bar = container.querySelector(":scope > .bmcp-bar");
    if (!bar) {
      bar = document.createElement("div");
      bar.className = "bmcp-bar";
      container.prepend(bar);
    }

    const label =
      call.kind === "edit"
        ? `Run Edit: ${call.path} L${call.start_line}..${call.end_line}`
        : call.meta_only
          ? `Meta: ${call.path}`
          : `Read: ${call.path}${call.start_line ? ` L${call.start_line}..${call.end_line}` : ""}`;

    bar.innerHTML = "";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `bmcp-btn bmcp-${call.kind}`;
    btn.textContent = label;

    btn.addEventListener("click", async () => {
      btn.disabled = true;
      const prevText = btn.textContent;
      btn.textContent = call.kind === "edit" ? "Waiting for HUD approval..." : "Reading...";

      const msgType = call.kind === "edit" ? "EDIT_FILE" : "READ_FILE";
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
          : {
              path: call.path,
              origin: location.origin,
              meta_only: call.meta_only,
              start_line: call.start_line,
              end_line: call.end_line,
            };

      const res = await new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: msgType, payload }, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(response ?? { ok: false, error: "empty extension response" });
          }
        });
      });

      insertIntoComposer(formatResult(call, res));
      btn.textContent = res?.ok ? `${prevText} ✓` : `${prevText} ✕`;
      btn.disabled = false;
    });

    bar.appendChild(btn);
  }

  function scan() {
    const blocks = document.querySelectorAll("pre code, code");
    for (const codeEl of blocks) {
      if (codeEl.closest(".bmcp-bar")) continue;
      const raw = codeEl.textContent || "";
      if (!raw.includes("local_tool_call::")) continue;

      if (PROCESSED_TEXT.get(codeEl) === raw) continue;
      const call = parseToolCall(raw);
      if (!call) continue;

      PROCESSED_TEXT.set(codeEl, raw);
      attachBar(codeEl, call);
    }
  }

  const observer = new MutationObserver(() => scan());
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  scan();
})();