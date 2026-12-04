// Voice Guide: the chat page.
//
// The whole conversation lives in this browser. On every turn the page sends
// it to a small Cloudflare Worker, which adds the instructions and the API key,
// calls Claude, and streams the reply back. See voice-guide-skill/web/worker.

// Where the Worker lives. Local testing uses `wrangler dev` on port 8787.
const LOCAL = ["localhost", "127.0.0.1"].includes(location.hostname);
const WORKER_URL = LOCAL
  ? "http://localhost:8787/chat"
  : "https://voice-guide.catreading.workers.dev/chat";

// Cloudflare Turnstile, the check that a visitor is a person. The site key is
// public by design (it's in every page that shows the check). Locally we use
// Cloudflare's test key, which always passes.
const TURNSTILE_SITE_KEY = LOCAL
  ? "1x00000000000000000000AA"
  : "0x4AAAAAAF8FYZvbSMOGsqYN";

// v2: conversations now carry the Worker's signature. Older saved
// conversations (v1) have none and can't continue, so they're cleared.
const STORAGE_KEY = "voice-guide-conversation-v2";
const OLD_STORAGE_KEY = "voice-guide-conversation-v1";
const MAX_MESSAGES = 120; // matches the Worker's limit

const chatEl = document.getElementById("chat");
const form = document.getElementById("composer");
const input = document.getElementById("input");
const sendButton = document.getElementById("send");
const restartButton = document.getElementById("restart");
const turnstileEl = document.getElementById("turnstile-check");

// Messages in the shape the Claude API expects:
//   { role: "user", content: "text" }
//   { role: "assistant", content: [ ...blocks exactly as Claude sent them ] }
// history: the Worker's signature over the conversation so far
//   { id, started, signature }, sent back with the next message.
let { messages, history } = loadConversation();
let busy = false;

// ---------- Saving in this browser, so a refresh doesn't lose the conversation ----------

function loadConversation() {
  try {
    localStorage.removeItem(OLD_STORAGE_KEY);
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (saved && Array.isArray(saved.messages)) return { messages: saved.messages, history: saved.history ?? null };
  } catch {
    // Storage blocked or unreadable: start fresh.
  }
  return { messages: [], history: null };
}

function saveConversation() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ messages, history }));
  } catch {
    // Private browsing or storage full: the chat still works, it just won't survive a refresh.
  }
}

// ---------- Turning Claude's reply into page content ----------

function textOf(content) {
  if (typeof content === "string") return content;
  return content.filter((block) => block.type === "text").map((block) => block.text).join("");
}

function renderMarkdown(markdown) {
  // breaks: a single newline becomes a line break, so multi-line blocks
  // (tension format, sample label above sample text) don't merge into one paragraph.
  const html = DOMPurify.sanitize(marked.parse(markdown, { gfm: true, breaks: true }));
  const wrapper = document.createElement("div");
  wrapper.innerHTML = html;
  // Wide tables scroll sideways instead of stretching the page on phones.
  for (const table of wrapper.querySelectorAll("table")) {
    const scroller = document.createElement("div");
    scroller.className = "table-wrap";
    table.replaceWith(scroller);
    scroller.appendChild(table);
  }
  return wrapper.childNodes;
}

// The finished guide arrives between two marker lines (see the Worker's
// web-instructions.md). Split the reply into: text before, the guide, text after.
const GUIDE_START = /<<<VOICE_GUIDE(?:\s+filename="([^"]*)")?>>>\s*\n?/;
const GUIDE_END = "<<<END_VOICE_GUIDE>>>";

function splitGuide(text) {
  const start = text.match(GUIDE_START);
  if (!start) return { before: text, guide: null };
  const before = text.slice(0, start.index);
  const rest = text.slice(start.index + start[0].length);
  const endAt = rest.indexOf(GUIDE_END);
  const complete = endAt !== -1;
  const guide = complete ? rest.slice(0, endAt).trim() : rest;
  const after = complete ? rest.slice(endAt + GUIDE_END.length) : "";
  const safeName = /^[a-z0-9-]+\.md$/.test(start[1] ?? "") ? start[1] : "voice-guide.md";
  return { before, guide, complete, filename: safeName, after };
}

function guideCard(guide, filename, complete) {
  const card = document.createElement("div");
  card.className = "guide-card";
  if (!complete) {
    card.innerHTML = '<strong>Writing your guide…</strong><p class="status">This takes a minute or two.</p>';
    return card;
  }
  card.innerHTML =
    '<strong>Your voice guide is ready</strong>' +
    '<div class="composer-buttons"><button type="button" class="button download">Download ' +
    '</button><button type="button" class="button-quiet copy">Copy text</button></div>' +
    "<details><summary>Preview the guide</summary><div class=\"body\"></div></details>";
  card.querySelector(".download").append(filename);
  card.querySelector(".download").addEventListener("click", () => {
    const blob = new Blob([guide], { type: "text/markdown" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    link.click();
    URL.revokeObjectURL(link.href);
  });
  card.querySelector(".copy").addEventListener("click", async (event) => {
    try {
      await navigator.clipboard.writeText(guide);
      event.target.textContent = "Copied";
    } catch {
      event.target.textContent = "Copy failed. Use Download instead.";
    }
  });
  card.querySelector(".body").append(...renderMarkdown(guide));
  return card;
}

// ---------- Drawing messages ----------

function addMessage(role) {
  const el = document.createElement("div");
  el.className = `message ${role}`;
  el.innerHTML = '<div class="who"></div><div class="body"></div>';
  el.querySelector(".who").textContent = role === "user" ? "You" : "Voice Guide";
  chatEl.appendChild(el);
  return el.querySelector(".body");
}

function showUser(text) {
  const body = addMessage("user");
  body.textContent = text; // plain text, never HTML
  return body.parentElement;
}

// Each reply ends with a hint for the reply box (see the Worker's
// web-instructions.md): <<<BOX: what to type next>>>. The page hides it from
// the chat and shows it as the box's placeholder.
const BOX_HINT = /\n?<<<BOX:([^\n]*?)>>>\s*$/;
// While a reply streams in, the hint arrives a few characters at a time. Hide
// any unfinished piece of it ("<<", "<<<BO", "<<<BOX: The na") until it's done.
const PARTIAL_BOX_HINT = /\n?<{1,3}(?:B(?:O(?:X(?::[^\n]*)?)?)?)?$/;

function splitHint(text) {
  const match = text.match(BOX_HINT);
  if (match) return { text: text.slice(0, match.index), hint: match[1].trim() || null };
  return { text: text.replace(PARTIAL_BOX_HINT, ""), hint: null };
}

const FIRST_PLACEHOLDER = input.placeholder; // the one written in index.html
const DEFAULT_PLACEHOLDER = "Type your answer here.";
const LIMIT_PLACEHOLDER = "This conversation has reached its length limit. Download your guide or start over.";

// The box's grey hint text follows the conversation: the opening prompt before
// the first message, then whatever Claude's latest reply asked for.
function updatePlaceholder() {
  const last = messages[messages.length - 1];
  if (messages.length >= MAX_MESSAGES) input.placeholder = LIMIT_PLACEHOLDER;
  else if (!last) input.placeholder = FIRST_PLACEHOLDER;
  else if (last.role === "assistant") input.placeholder = splitHint(textOf(last.content)).hint ?? DEFAULT_PLACEHOLDER;
  else input.placeholder = DEFAULT_PLACEHOLDER;
}

function fillAssistant(body, fullText, finished) {
  body.replaceChildren();
  const { text } = splitHint(fullText);
  const parts = splitGuide(text);
  if (parts.before.trim()) body.append(...renderMarkdown(parts.before));
  if (parts.guide !== null) {
    body.append(guideCard(parts.guide, parts.filename, parts.complete && finished));
    if (parts.after.trim()) body.append(...renderMarkdown(parts.after));
  }
}

function note(body, text, isError = false) {
  const p = document.createElement("p");
  p.className = isError ? "error-note" : "status";
  p.textContent = text;
  body.append(p);
}

function renderAll() {
  chatEl.replaceChildren();
  for (const message of messages) {
    if (message.role === "user") showUser(message.content);
    else fillAssistant(addMessage("assistant"), textOf(message.content), true);
  }
}

// ---------- Example conversation ----------
// "See an example" plays a finished conversation (a static file) into the chat,
// the way a live one arrives: the founder's message, "Thinking…", then the reply
// typing in. It uses the same drawing code as a real reply, so the guide card
// and its download button behave the same. Read-only: it never touches the
// visitor's saved conversation or calls the Worker. Like the positioning map's
// "Try an example", it's a link beside the main button.

const EXAMPLE_URL = "example-pennywren.json";
const exampleLink = document.getElementById("example");
// Speeds are characters per second, measured by the clock rather than by screen
// redraws, so a 120 Hz screen plays it no faster than a 60 Hz one. The founder
// types slower than Voice Guide "writes", like a person typing. About 3½ minutes in all.
const EXAMPLE_FOUNDER_CHARS_PER_SECOND = 120;
const EXAMPLE_REPLY_CHARS_PER_SECOND = 360;
const EXAMPLE_PAUSE_MS = 1000; // before each message, as if someone were typing or thinking
const REDUCED_MOTION = matchMedia("(prefers-reduced-motion: reduce)").matches;
let viewingExample = false;
let examplePlay = 0; // goes up by one to stop a playing example

function updateExampleLink() {
  exampleLink.hidden = viewingExample || busy || messages.length > 0;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

// Keep the newest text in view, unless the reader has scrolled up to read.
function drawAndFollow(draw) {
  const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 120;
  draw();
  if (atBottom) window.scrollTo(0, document.documentElement.scrollHeight);
}

async function playExample(event) {
  event.preventDefault();
  if (busy || viewingExample || messages.length > 0) return;
  let example;
  try {
    const response = await fetch(EXAMPLE_URL);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    example = await response.json();
  } catch {
    exampleLink.textContent = "The example didn't load. Refresh and try again.";
    return;
  }

  const play = ++examplePlay;
  const stopped = () => play !== examplePlay;
  viewingExample = true;
  updateExampleLink();
  turnstileEl.hidden = true;
  input.value = "";
  input.disabled = true;
  sendButton.disabled = true;
  input.placeholder = "This is an example. Press Start over to write your own.";

  const intro = document.createElement("p");
  intro.className = "muted small example-note";
  intro.textContent = example.intro + " ";
  const skip = document.createElement("a");
  skip.href = "#";
  skip.textContent = "Skip to the end";
  intro.append(skip);
  chatEl.replaceChildren(intro);
  intro.scrollIntoView({ block: "start", behavior: REDUCED_MOTION ? "auto" : "smooth" });

  let skipping = REDUCED_MOTION;
  if (skipping) skip.remove();
  skip.addEventListener("click", (e) => {
    e.preventDefault();
    skipping = true;
    skip.remove();
  });

  // Draws text in a little more each frame, by how much time has passed.
  // Returns false if the example was stopped partway.
  async function typeIn(text, charsPerSecond, drawUpTo) {
    const start = performance.now();
    let shown = 0;
    while (!skipping && shown < text.length) {
      if (stopped()) return false;
      shown = Math.min(text.length, Math.ceil(((performance.now() - start) / 1000) * charsPerSecond));
      drawAndFollow(() => drawUpTo(shown));
      await nextFrame();
    }
    return !stopped();
  }

  for (const message of example.messages) {
    if (!skipping) await wait(EXAMPLE_PAUSE_MS);
    if (stopped()) return;
    if (message.role === "user") {
      const body = showUser("").querySelector(".body");
      if (!(await typeIn(message.content, EXAMPLE_FOUNDER_CHARS_PER_SECOND, (n) => {
        body.textContent = message.content.slice(0, n);
      }))) return;
      body.textContent = message.content;
      continue;
    }
    const body = addMessage("assistant");
    if (!skipping) {
      drawAndFollow(() => note(body, "Thinking…"));
      await wait(EXAMPLE_PAUSE_MS);
    }
    if (!(await typeIn(message.content, EXAMPLE_REPLY_CHARS_PER_SECOND, (n) => {
      fillAssistant(body, message.content.slice(0, n), false);
    }))) return;
    fillAssistant(body, message.content, true);
  }
  skip.remove();
  input.placeholder = "That's the whole example. Press Start over to write your own.";
}

// Start over (below) also ends an example, playing or finished.
function stopExample() {
  if (!viewingExample) return;
  examplePlay++;
  viewingExample = false;
}

exampleLink.addEventListener("click", playExample);

// ---------- Turnstile: only before the first message ----------
// The script from Cloudflare calls onTurnstileLoad when it's ready. Each token
// works once, so the check resets after every attempt to start a conversation.

let turnstileWidget = null;
let turnstileToken = null;

window.onTurnstileLoad = () => showTurnstileIfNeeded();

function showTurnstileIfNeeded() {
  const needed = messages.length === 0;
  turnstileEl.hidden = !needed;
  if (!needed || !window.turnstile) return;
  if (turnstileWidget === null) {
    turnstileWidget = turnstile.render(turnstileEl, {
      sitekey: TURNSTILE_SITE_KEY,
      callback: (token) => { turnstileToken = token; },
      "expired-callback": () => { turnstileToken = null; },
      "error-callback": () => { turnstileToken = null; },
    });
  }
}

function resetTurnstile() {
  turnstileToken = null;
  if (turnstileWidget !== null && window.turnstile) turnstile.reset(turnstileWidget);
}

// ---------- Sending a message ----------

function setBusy(value) {
  busy = value;
  sendButton.disabled = value;
  input.disabled = value || messages.length >= MAX_MESSAGES;
  updatePlaceholder();
  updateExampleLink();
}

async function send(text) {
  const isFirst = messages.length === 0;
  const token = turnstileToken;
  if (isFirst) resetTurnstile(); // used up by this attempt, whatever happens
  messages.push({ role: "user", content: text });
  saveConversation();
  const userEl = showUser(text);
  setBusy(true);

  const body = addMessage("assistant");
  note(body, "Thinking…");
  body.scrollIntoView({ block: "nearest" });

  // If anything fails, take the message back out and return it to the box,
  // so the founder can just press Send again.
  const fail = (message) => {
    messages.pop();
    saveConversation();
    userEl.remove();
    body.replaceChildren();
    note(body, message, true);
    input.value = text;
  };

  let reply = "";
  let finished = false;
  try {
    const response = await fetch(WORKER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(isFirst ? { messages, turnstileToken: token } : { messages, history }),
    });
    if (!response.ok) {
      const problem = await response.json().catch(() => ({}));
      fail(problem.error ?? "Your message didn't go through. It's back in the box, so you can send it again.");
      return;
    }

    // The reply streams in as one JSON object per line.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let drawScheduled = false;
    const draw = () => {
      drawScheduled = false;
      // A draw queued just before "done" can run after it. Without this check it
      // would redraw the finished reply as unfinished ("Writing your guide…").
      if (finished) return;
      fillAssistant(body, reply, false);
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type === "text") {
          reply += event.text;
          if (!drawScheduled) {
            drawScheduled = true;
            requestAnimationFrame(draw); // redraw at most once per frame
          }
        } else if (event.type === "done") {
          finished = true;
          messages.push({ role: "assistant", content: event.content });
          history = event.history;
          saveConversation();
          showTurnstileIfNeeded();
          fillAssistant(body, textOf(event.content), true);
          if (event.stop_reason === "max_tokens") {
            note(body, "That reply got cut off. Say \"please continue\" to get the rest.");
          } else if (event.stop_reason === "refusal") {
            note(body, "Claude couldn't help with that message. Try rephrasing it.");
          }
        } else if (event.type === "error") {
          fail(event.message);
          return;
        }
      }
    }
    if (!finished) fail("The connection dropped before the reply finished. Your message is back in the box, so you can send it again.");
  } catch {
    if (!finished) fail("Couldn't reach Voice Guide. Check your connection, then send your message again. It's back in the box.");
  } finally {
    setBusy(false);
    input.focus();
  }
}

// ---------- Buttons and keys ----------

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (!text || busy) return;
  input.value = "";
  send(text);
});

input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    form.requestSubmit();
  }
});

restartButton.addEventListener("click", () => {
  if (busy) return;
  stopExample();
  if (messages.length && !confirm("Start over? This clears the conversation in this browser.")) return;
  messages = [];
  history = null;
  saveConversation();
  renderAll();
  showTurnstileIfNeeded();
  setBusy(false);
  input.focus();
});

renderAll();
setBusy(false);
showTurnstileIfNeeded();
