const seen = new WeakSet();

function parseViewBlock(raw) {
  const firstLine = raw.split(/\r?\n/)[0]?.trim() || "";
  if (!firstLine.startsWith("local_tool_call::view")) return null;

  const pathMatch = firstLine.match(/path="([^"]+)"/);
  if (!pathMatch) return null;

  const linesMatch = firstLine.match(/lines=(\d+)\.\.(\d+)/);
  const metaOnly = /\bmeta=true\b/.test(firstLine);

  return {
    path: pathMatch[1],
    start_line: linesMatch ? Number(linesMatch[1]) : null,
    end_line: linesMatch ? Number(linesMatch[2]) : null,
    meta_only: metaOnly,
  };
}

function formatReadPayload(path, data) {
  if (!data?.ok) {
    return `[local_tool_result path="${path}" ok=false]\nerror: ${data?.error || "unknown error"}\n[/local_tool_result]`;
  }

  const total = data.total_lines ?? "?";
  const sha = data.sha256 ?? "";
  const header = `[local_tool_result path="${path}" total_lines=${total} sha256=${sha}]`;

  if (data.meta_only) {
    return `${header}\nmetadata only (request lines=A..B to slice)\n[/local_tool_result]`;
  }

  const body = data.content ?? "";
  return `${header}\n${body}\n[/local_tool_result]`;
}

function findComposer() {
  const selectors = [
    'div[contenteditable="true"][role="textbox"]',
    'rich-textarea div[contenteditable="true"]',
    'div.ProseMirror[contenteditable="true"]',
    'textarea[data-testid="chat-input"]',
    "textarea",
  ];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el && el.offsetParent !== null) return el;
  }
  return null;
}

function formatToolResult(res) {
  const header = `[local_tool_result path="${res.path}" total_lines=${res.total_lines ?? "?"} sha256=${res.sha256 ?? ""}]`;
  const body = res.content ?? "";
  return `${header}\n${body}\n[/local_tool_result]\n`;
}

function parseEditBlock(text) {
  const cleaned = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\r$/, ""));

  const headerIdx = cleaned.findIndex((l) => l.trim().startsWith("local_tool_call::edit"));
  if (headerIdx === -1) return null;

  const combinedHeader = cleaned.slice(headerIdx, headerIdx + 4).join(" ");
  const pathMatch = combinedHeader.match(/path="([^"]+)"/);
  const shaMatch = combinedHeader.match(/sha256=([a-f0-9]{16,})/i);
  const linesMatch = combinedHeader.match(/lines=(\d+)\.\.(\d+)/);

  if (!pathMatch || !shaMatch || !linesMatch) return null;

  // Find where the header tokens end so replacement starts cleanly
  let bodyStartIdx = headerIdx + 1;
  while (
    bodyStartIdx < cleaned.length &&
    /^\s*(path=|sha256=|lines=)/i.test(cleaned[bodyStartIdx].trim())
  ) {
    bodyStartIdx++;
  }

  const replacement = cleaned
    .slice(bodyStartIdx)
    .filter((l) => {
      const t = l.trim();
      return t !== "```" && !t.startsWith("[/local_tool_call");
    })
    .join("\n");

  return {
    path: pathMatch[1],
    expected_sha256: shaMatch[1],
    start_line: Number(linesMatch[1]),
    end_line: Number(linesMatch[2]),
    replacement,
  };
}

async function runEditCall(payload, badge) {
  badge.textContent = "Editing...";
  const res = await chrome.runtime.sendMessage({
    type: "EDIT_FILE",
    payload: { ...payload, origin: location.origin },
  });

  const formatted = res?.ok
    ? `[local_tool_result kind="edit" path="${res.path}" total_lines=${res.total_lines} sha256=${res.new_sha256}]updated[/local_tool_result]\n`
    : `[local_tool_result kind="edit" path="${payload.path}" error="${res?.error ?? "failed"}"]error[/local_tool_result]\n`;

  insertIntoComposer(formatted);
  badge.textContent = res?.ok ? "Edited" : "Edit Failed";
}

async function pasteIntoComposer(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Clipboard can fail if focus isn't in document; still attempt direct insert.
  }

  const composer = findComposer();
  if (!composer) return false;

  composer.focus();

  if (composer.tagName === "TEXTAREA" || composer.tagName === "INPUT") {
    const start = composer.selectionStart ?? composer.value.length;
    const end = composer.selectionEnd ?? composer.value.length;
    composer.value = composer.value.slice(0, start) + text + composer.value.slice(end);
    composer.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }

  // Contenteditable / ProseMirror / Gemini rich-textarea path
  const selection = window.getSelection();
  if (selection && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0);
    range.deleteContents();
    const lines = text.split("\n");
    const frag = document.createDocumentFragment();
    lines.forEach((line, idx) => {
      frag.appendChild(document.createTextNode(line));
      if (idx < lines.length - 1) frag.appendChild(document.createElement("br"));
    });
    range.insertNode(frag);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  } else {
    composer.textContent = (composer.textContent || "") + text;
  }

  composer.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
  return true;
}

function attachRunButton(codeEl, parsed) {
  const container = codeEl.closest("pre") || codeEl.parentElement;
  if (!container || container.querySelector(".bmcp-bar")) return;

  const bar = document.createElement("div");
  bar.className = "bmcp-bar";

  const btn = document.createElement("button");
  btn.className = "bmcp-btn";
  btn.textContent = parsed.meta_only
    ? `Check lines: ${parsed.path}`
    : `Read: ${parsed.path}${parsed.start_line ? ` L${parsed.start_line}-${parsed.end_line}` : ""}`;

  const status = document.createElement("span");
  status.className = "bmcp-status";

  btn.addEventListener("click", () => {
    btn.disabled = true;
    status.textContent = "waiting for Tauri approval...";

    chrome.runtime.sendMessage(
      {
        type: "READ_FILE",
        payload: {
          path: parsed.path,
          start_line: parsed.start_line,
          end_line: parsed.end_line,
          meta_only: parsed.meta_only,
          origin: location.origin,
        },
      },
      async (res) => {
        btn.disabled = false;
        if (!res?.data) {
          status.textContent = `bridge err: ${res?.error || "no response"}`;
          return;
        }
        const formatted = formatReadPayload(parsed.path, res.data);
        const inserted = await pasteIntoComposer(formatted);
        status.textContent = inserted
          ? `pasted (${res.data.total_lines ?? "?"} total lines)`
          : "copied to clipboard (focus chat box)";
      }
    );
  });

  bar.appendChild(btn);
  bar.appendChild(status);
  container.prepend(bar);
}

function scan() {
  document.querySelectorAll("pre code").forEach((block) => {
    if (seen.has(block)) return;
    const raw = (block.textContent || "").trim();
    const parsed = parseViewBlock(raw);
    if (!parsed) return;
    seen.add(block);
    attachRunButton(block, parsed);
  });
}

const observer = new MutationObserver(scan);
observer.observe(document.body, { childList: true, subtree: true });
scan();