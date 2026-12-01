// Positioning Map: the comparison page.
//
// The visitor enters their homepage plus 2 or 3 competitors. One request to a
// Cloudflare Worker reads every page, asks Claude to describe and compare
// them, and sends back the results drawn here. Nothing is stored anywhere.
// Worker code: positioning-map/worker (separate repo).
//
// Safety note: every piece of text from another company's page is put on
// this page with textContent, never as HTML, so a page can't inject code.

// Where the Worker lives. Local testing uses `wrangler dev` on port 8799.
const LOCAL = ["localhost", "127.0.0.1"].includes(location.hostname);
const WORKER_URL = LOCAL
  ? "http://localhost:8799/compare"
  : "https://positioning-map.catreading.workers.dev/compare";

// Cloudflare Turnstile. The site key is public by design. Same widget as the
// Voice Guide. Locally we use Cloudflare's test key, which always passes.
const TURNSTILE_SITE_KEY = LOCAL
  ? "1x00000000000000000000AA"
  : "0x4AAAAAAF8FYZvbSMOGsqYN";

// "Try an example": Lovable as "you", then Bolt, v0 and Cursor. The result is
// a saved real run (example.json), so the click is instant and free.
const EXAMPLE_URLS = ["lovable.dev", "bolt.new", "v0.app", "cursor.com"];

// Names of the 4 axes, matching the Worker's menu (compare.ts). The sentences
// and readings themselves come from the Worker.
const AXES = {
  speaks_to: { label: "Speaks to" },
  leads_with: { label: "Leads with" },
  tone: { label: "Tone" },
  proof: { label: "Proof" },
};

// Rows of the side-by-side table.
const FIELDS = [
  ["speaks_to", "Speaks to"],
  ["core_promise", "Core promise"],
  ["leads_with", "Leads with"],
  ["tone", "Tone"],
  ["proof_style", "Proof style"],
];

const form = document.getElementById("compare-form");
const compareButton = document.getElementById("compare");
const formMessage = document.getElementById("form-message");
const resultsEl = document.getElementById("results");
const inputs = [0, 1, 2, 3].map((i) => document.getElementById(`url-${i}`));
const fields = [0, 1, 2, 3].map((i) => document.querySelector(`.field[data-index="${i}"]`));

let busy = false;
let lastResult = null;

// ---------- Small helpers ----------

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else node.setAttribute(k, v);
  }
  for (const child of children) if (child != null) node.append(child);
  return node;
}

function quoteEl(text) {
  return el("q", { class: "quote", text });
}

function setMessage(text, kind = "") {
  formMessage.textContent = text;
  formMessage.className = `form-message ${kind}`;
}

// "lovable.dev" -> "lovable"; keeps names short enough for phone columns.
function shortName(site) {
  return site.split(".")[0];
}

// ---------- Turnstile ----------
// Cloudflare's script calls onTurnstileLoad when it's ready. Each token works
// once, so the check resets after every Compare.

let turnstileWidget = null;
let turnstileToken = null;

window.onTurnstileLoad = () => {
  turnstileWidget = turnstile.render("#turnstile-check", {
    sitekey: TURNSTILE_SITE_KEY,
    callback: (token) => { turnstileToken = token; },
    "expired-callback": () => { turnstileToken = null; },
    "error-callback": () => { turnstileToken = null; },
  });
};

function resetTurnstile() {
  turnstileToken = null;
  if (turnstileWidget !== null && window.turnstile) turnstile.reset(turnstileWidget);
}

// ---------- Paste boxes for pages we couldn't read ----------

function pasteBox(i) {
  return fields[i].querySelector("textarea");
}

function showPasteBox(i, page) {
  removePasteBox(i);
  const note = el("p", { class: "paste-note" },
    "We couldn't read ",
    el("a", { href: page.url, target: "_blank", rel: "noopener noreferrer", text: page.site }),
    ". Check the address is right. If it is, the site won't let us read it: open it, select all, copy and paste the text below.");
  const box = el("textarea", { id: `paste-${i}`, "aria-label": `Pasted text for ${page.site}` });
  fields[i].append(note, box);
}

function removePasteBox(i) {
  fields[i].querySelector(".paste-note")?.remove();
  pasteBox(i)?.remove();
}

// A paste box belongs to the address that failed. Changing the address
// removes it; if the new one fails too, the next Compare brings it back.
inputs.forEach((input, i) => input.addEventListener("input", () => removePasteBox(i)));

// ---------- Comparing ----------

// Progress messages on a timer while the Worker runs (about 20 seconds).
function startProgress(count) {
  const steps = [
    [0, `Reading ${count} homepages…`],
    [4000, "Pulling out positioning…"],
    [9000, "Comparing…"],
  ];
  const timers = steps.map(([ms, text]) => setTimeout(() => setMessage(text, "working"), ms));
  return () => timers.forEach(clearTimeout);
}

function setBusy(value) {
  busy = value;
  compareButton.disabled = value;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy) return;

  const companies = [];
  for (const [i, input] of inputs.entries()) {
    const url = input.value.trim();
    if (!url) continue;
    const pasted = pasteBox(i)?.value.trim();
    companies.push(pasted ? { url, pasted } : { url });
  }
  if (!inputs[0].value.trim() || companies.length < 3) {
    setMessage("Enter your homepage and at least 2 competitors.", "error");
    return;
  }
  const missingPaste = fields.find((f, i) => pasteBox(i) && !pasteBox(i).value.trim() && inputs[i].value.trim());
  if (missingPaste) {
    setMessage("Fix the address or paste the text for each page we couldn't read, then press Compare.", "error");
    return;
  }
  if (!turnstileToken) {
    setMessage("Complete the check above the button, then press Compare.", "error");
    return;
  }

  setBusy(true);
  const stopProgress = startProgress(companies.length);
  const token = turnstileToken;
  resetTurnstile();
  try {
    const response = await fetch(WORKER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ companies, turnstileToken: token }),
    });
    const body = await response.json().catch(() => ({}));
    stopProgress();
    if (!response.ok) {
      setMessage(body.error ?? "The comparison didn't finish. Try again.", "error");
      return;
    }
    if (body.stopped) {
      // Pages are in the order sent; match them back to their boxes.
      const filled = inputs.map((input, i) => (input.value.trim() ? i : null)).filter((i) => i !== null);
      body.pages.forEach((page, n) => {
        const i = filled[n];
        if (page.status === "plain" || page.status === "pasted") removePasteBox(i);
        else showPasteBox(i, page);
      });
      setMessage("Some pages couldn't be read. Check their addresses or paste their text above, then press Compare again.", "error");
      fields.find((f) => f.querySelector("textarea"))?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    setMessage("");
    showResults(body, false);
  } catch {
    stopProgress();
    setMessage("We couldn't reach the comparison service. Check your connection and try again.", "error");
  } finally {
    setBusy(false);
  }
});

document.getElementById("try-example").addEventListener("click", async (event) => {
  event.preventDefault();
  if (busy) return;
  EXAMPLE_URLS.forEach((url, i) => { inputs[i].value = url; removePasteBox(i); });
  try {
    const body = await (await fetch("example.json")).json();
    setMessage("");
    showResults(body, true);
  } catch {
    setMessage("The example didn't load. Refresh the page and try again.", "error");
  }
});

document.getElementById("restart").addEventListener("click", () => {
  inputs.forEach((input, i) => { input.value = ""; removePasteBox(i); });
  resultsEl.hidden = true;
  lastResult = null;
  setMessage("");
  resetTurnstile();
  window.scrollTo({ top: 0, behavior: "smooth" });
  inputs[0].focus();
});

document.getElementById("copy").addEventListener("click", async () => {
  const note = document.getElementById("copy-message");
  try {
    await navigator.clipboard.writeText(resultsAsText(lastResult));
    note.textContent = "Copied.";
  } catch {
    note.textContent = "Couldn't copy. Select the results and copy them instead.";
  }
  setTimeout(() => { note.textContent = ""; }, 3000);
});

// ---------- Drawing the results ----------

function showResults(result, isExample) {
  lastResult = result;
  const sites = Object.fromEntries(result.companies.map((c) => [c.id, c.site]));
  document.getElementById("example-note").hidden = !isExample;
  drawStandings(result.comparison.standings, sites);
  drawWho(result.comparison.rows, result.companies);
  drawSide(result.companies);
  drawEdges(result.comparison.theySayYouDont, sites);
  resultsEl.hidden = false;
  resultsEl.scrollIntoView({ behavior: "smooth", block: "start" });
}

// Where everyone stands: one sentence per axis. Tapping it shows each
// company's checked reading and the quote behind it.
function drawStandings(standings, sites) {
  const list = document.getElementById("standings");
  list.replaceChildren();
  for (const st of standings) {
    const details = el("div", { class: "standing-quotes" });
    details.hidden = true;
    for (const p of st.placed) {
      details.append(
        el("div", { class: "who-said", text: `${sites[p.company]}${p.company === "you" ? " (you)" : ""}: ${p.reading}` }),
        quoteEl(p.quote.quote),
      );
    }
    if (st.unclear.length) {
      details.append(el("div", { class: "muted small", text: `Doesn't say clearly: ${st.unclear.map((c) => sites[c]).join(", ")}.` }));
    }
    let sentence;
    if (st.placed.length) {
      sentence = el("button", { type: "button", class: "cell-button standing-sentence", "aria-expanded": "false", text: st.sentence });
      sentence.addEventListener("click", () => {
        details.hidden = !details.hidden;
        sentence.setAttribute("aria-expanded", String(!details.hidden));
      });
    } else {
      sentence = el("span", { class: "muted", text: st.sentence });
    }
    list.append(el("li", { class: "standing" }, el("div", { class: "standing-axis", text: AXES[st.axis].label }), sentence, details));
  }
}

// Who says what: a dot per company per claim. Tapping a dot opens a row right
// under that claim with the quote; tapping it again (or another dot) closes it.
function drawWho(rows, companies) {
  const table = document.getElementById("who");
  const head = el("tr", {}, el("th", { scope: "col" }, el("span", { class: "muted small", text: "Claim" })));
  for (const c of companies) head.append(el("th", { scope: "col", class: c.id === "you" ? "you" : "", title: c.site, text: shortName(c.site) }));
  const body = el("tbody");
  const buttons = [];
  let openRow = null; // the quote row currently shown, if any
  for (const r of rows) {
    const tr = el("tr", {}, el("th", { scope: "row", text: r.label }));
    for (const c of companies) {
      const td = el("td");
      const q = r.quotes[c.id];
      if (q) {
        const b = el("button", { type: "button", class: `dot-button${c.id === "you" ? " you" : ""}`, "aria-pressed": "false", "aria-label": `${c.site}: ${r.label}` });
        b.addEventListener("click", () => {
          const wasOpen = b.getAttribute("aria-pressed") === "true";
          buttons.forEach((x) => x.setAttribute("aria-pressed", "false"));
          if (openRow) openRow.remove();
          openRow = null;
          if (wasOpen) return;
          b.setAttribute("aria-pressed", "true");
          const cell = el("td", { colspan: String(companies.length + 1) },
            el("div", { class: "who-said", text: `${c.site}${c.id === "you" ? " (you)" : ""} says:` }),
            quoteEl(q.quote));
          openRow = el("tr", { class: "who-quote-row" }, cell);
          tr.after(openRow);
        });
        buttons.push(b);
        td.append(b);
      }
      tr.append(td);
    }
    body.append(tr);
  }
  table.replaceChildren(el("thead", {}, head), body);
}

function drawSide(companies) {
  const table = document.getElementById("side");
  const head = el("tr", {}, el("th", { scope: "col" }));
  for (const c of companies) head.append(el("th", { scope: "col", class: c.id === "you" ? "you" : "", text: c.site + (c.id === "you" ? " (you)" : "") }));
  const body = el("tbody");
  for (const [key, name] of FIELDS) {
    const tr = el("tr", {}, el("th", { scope: "row", text: name }));
    for (const c of companies) {
      const f = c.fields[key];
      const td = el("td");
      if (!f) {
        td.append(el("span", { class: "empty", text: "Not on the page" }));
      } else {
        const b = el("button", { type: "button", class: "cell-button", "aria-expanded": "false", text: f.summary });
        const q = el("q", { class: "cell-quote", text: f.quote });
        q.hidden = true;
        b.addEventListener("click", () => {
          q.hidden = !q.hidden;
          b.setAttribute("aria-expanded", String(!q.hidden));
        });
        td.append(b, q);
      }
      tr.append(td);
    }
    body.append(tr);
  }
  table.replaceChildren(el("thead", {}, head), body);
}

function drawEdges(theySayYouDont, sites) {
  const wrap = document.getElementById("edges");
  wrap.replaceChildren();
  for (const t of theySayYouDont) {
    wrap.append(el("h3", { class: "edge-company", text: sites[t.company] }));
    if (!t.edges.length) {
      wrap.append(el("p", { class: "muted", text: "Nothing on this page that yours doesn't also say." }));
      continue;
    }
    const list = el("ul", { class: "edges-list" });
    for (const e of t.edges) list.append(el("li", {}, el("div", { text: e.label }), quoteEl(e.quote.quote)));
    wrap.append(list);
  }
}

// ---------- Copy results ----------

function resultsAsText(result) {
  if (!result) return "";
  const sites = Object.fromEntries(result.companies.map((c) => [c.id, c.site]));
  const name = (id) => sites[id] + (id === "you" ? " (you)" : "");
  const lines = [`Positioning Map: ${result.companies.map((c) => name(c.id)).join(", ")}`, ""];
  lines.push("Where everyone stands");
  for (const st of result.comparison.standings) {
    lines.push(`- ${AXES[st.axis].label}: ${st.sentence}`);
    for (const p of st.placed) lines.push(`    ${sites[p.company]}: ${p.reading}, "${p.quote.quote}"`);
  }
  lines.push("");
  lines.push("Who says what");
  for (const r of result.comparison.rows) {
    lines.push(`- ${r.label}: ${r.companies.map(name).join(", ")}`);
    for (const id of r.companies) lines.push(`    ${sites[id]}: "${r.quotes[id].quote}"`);
  }
  lines.push("", "Side by side");
  for (const c of result.companies) {
    lines.push(name(c.id));
    for (const [key, label] of FIELDS) {
      const f = c.fields[key];
      lines.push(f ? `  ${label}: ${f.summary} ("${f.quote}")` : `  ${label}: not on the page`);
    }
  }
  lines.push("", "What they say that you don't");
  for (const t of result.comparison.theySayYouDont) {
    lines.push(sites[t.company]);
    for (const e of t.edges) lines.push(`  - ${e.label}: "${e.quote.quote}"`);
  }
  lines.push("", `Made with ${location.origin}${location.pathname}`);
  return lines.join("\n");
}
