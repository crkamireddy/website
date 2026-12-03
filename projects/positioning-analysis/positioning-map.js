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

// Cloudflare Turnstile. The site key is public by design. The Positioning Map
// has its own widget (not the Voice Guide's); the Worker's TURNSTILE_SECRET is
// that widget's secret, and the two must match. Locally we use Cloudflare's
// test key, which always passes.
const TURNSTILE_SITE_KEY = LOCAL
  ? "1x00000000000000000000AA"
  : "0x4AAAAAAGbqbc7-4qFqyAic";

// "See an example": Lovable as "you", then Bolt, v0 and Cursor. The result is
// a saved real run (example.json), so it's free, but the click plays like a
// real run (Cat, 2026-12-03): the addresses are typed in letter by letter,
// the progress steps show, then the results flow in. Visitors who ask their
// system for less motion get the result straight away.
const EXAMPLE_URLS = ["lovable.dev", "bolt.new", "v0.app", "cursor.com"];
const EXAMPLE_TYPE_MS = [35, 75]; // per letter, a random pause in this range
const EXAMPLE_NEXT_BOX_MS = 250; // pause before the next box
const EXAMPLE_STEPS = [0, 1400, 2800]; // when each progress step shows
const EXAMPLE_RESULTS_MS = 4200; // results this long after the first step
const LESS_MOTION = window.matchMedia("(prefers-reduced-motion: reduce)");

// "Leads with it / Mentions it / Doesn't say it": off for now (Cat,
// 2026-12-02: hidden pending a redesign of how claims are chosen). Off hides
// the buckets under each theme, the sentences that read them, the tags under
// each quote, and the page text marked data-leads in index.html. The Worker
// still sends strength; set to true to show it all again.
const SHOW_LEADS = false;
for (const node of document.querySelectorAll("[data-leads]")) node.hidden = !SHOW_LEADS;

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

// A company's quotes in a theme. Since comparison v7 a theme can hold several
// quotes per company (a list); results saved before then hold one (an
// object), such as an old example.json or an example the Worker kept from
// the day before. Both work.
function quotesOf(value) {
  if (Array.isArray(value)) return value;
  return value ? [value] : [];
}

function setMessage(text, kind = "") {
  formMessage.textContent = text;
  formMessage.className = `form-message ${kind}`;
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
// `times` says when each step shows; the example passes faster ones.
function startProgress(count, times = [0, 4000, 9000]) {
  const texts = [`Reading ${count} homepages…`, "Pulling out positioning…", "Comparing…"];
  const timers = texts.map((text, i) => setTimeout(() => setMessage(text, "working"), times[i]));
  return () => timers.forEach(clearTimeout);
}

const exampleLink = document.getElementById("try-example");

function setBusy(value) {
  busy = value;
  compareButton.disabled = value;
  exampleLink.setAttribute("aria-disabled", String(value));
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Types `text` into a box one letter at a time, with the box focused so its
// outline shows where the "typing" is. preventScroll keeps the page still.
async function typeInto(input, text) {
  input.focus({ preventScroll: true });
  const [low, high] = EXAMPLE_TYPE_MS;
  for (let n = 1; n <= text.length; n++) {
    input.value = text.slice(0, n);
    await wait(low + Math.random() * (high - low));
  }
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

exampleLink.addEventListener("click", async (event) => {
  event.preventDefault();
  if (busy) return;
  setBusy(true);
  // Start loading now so the file is ready by the time the typing ends.
  const loading = fetch("example.json").then((r) => r.json());
  loading.catch(() => {}); // a failure is reported below, not as an unhandled error
  const still = LESS_MOTION.matches;

  resultsEl.hidden = true;
  setMessage("");
  // Read-only while it plays, so the visitor's typing can't mix with it.
  inputs.forEach((input, i) => { input.value = ""; input.readOnly = true; removePasteBox(i); });
  try {
    for (const [i, url] of EXAMPLE_URLS.entries()) {
      if (still) inputs[i].value = url;
      else {
        await typeInto(inputs[i], url);
        await wait(EXAMPLE_NEXT_BOX_MS);
      }
    }
    if (inputs.includes(document.activeElement)) document.activeElement.blur();

    let body;
    if (still) body = await loading;
    else {
      const stopProgress = startProgress(EXAMPLE_URLS.length, EXAMPLE_STEPS);
      try {
        [body] = await Promise.all([loading, wait(EXAMPLE_RESULTS_MS)]);
      } finally {
        stopProgress();
      }
    }
    setMessage("");
    showResults(body, true);
  } catch {
    setMessage("The example didn't load. Refresh the page and try again.", "error");
  } finally {
    inputs.forEach((input) => { input.readOnly = false; });
    setBusy(false);
  }
});

document.getElementById("restart").addEventListener("click", () => {
  inputs.forEach((input, i) => { input.value = ""; removePasteBox(i); });
  resultsEl.hidden = true;
  setMessage("");
  resetTurnstile();
  window.scrollTo({ top: 0, behavior: "smooth" });
  inputs[0].focus();
});

// ---------- Drawing the results ----------

// Each company's name as its page writes it ("WorkWhile"). The Worker falls
// back to the site when the page doesn't show a name it could check.
function namesOf(companies) {
  return Object.fromEntries(companies.map((c) => [c.id, c.name ?? c.site]));
}

function showResults(result, isExample) {
  const names = namesOf(result.companies);
  document.getElementById("example-note").hidden = !isExample;
  // Every theme. Results saved before allRows existed only have rows.
  const themes = result.comparison.allRows ?? result.comparison.rows;
  drawSummary(themes, result.companies, names);
  drawWho(themes, result.companies, names);
  drawSide(result.companies, names);
  drawEdges(result.comparison.theySayYouDont, names);
  resultsEl.hidden = false;
  updateSideHint(); // after unhiding: a hidden table measures 0 wide
  flowIn();
  resultsEl.scrollIntoView({ behavior: "smooth", block: "start" });
}

// The results sections fade and rise in one after another (Cat, 2026-12-03),
// for the example and real runs alike. Each visible section gets its place in
// line as --i; the CSS turns that into a delay. Removing the class and
// reading offsetWidth (which makes the browser apply the removal) lets the
// animation play again on the next run.
function flowIn() {
  resultsEl.classList.remove("flow-in");
  [...resultsEl.children].filter((node) => !node.hidden)
    .forEach((node, i) => node.style.setProperty("--i", String(i)));
  void resultsEl.offsetWidth;
  resultsEl.classList.add("flow-in");
}

// "Scroll sideways to see every company." shows only when Side by side is
// wider than its box: phones, and laptops with four companies (Cat, 2026-12-01).
function updateSideHint() {
  const box = document.getElementById("side").parentElement;
  document.getElementById("side-hint").hidden = box.scrollWidth <= box.clientWidth;
}
window.addEventListener("resize", updateSideHint);

// How strongly each company says one theme, as three buckets: Leads with it,
// Mentions it, Doesn't say it. The Worker decides the level (strengthOf in
// worker/src/compare.ts: "strong" is shown as "Leads with it"); a company
// missing from the row doesn't say it. Results saved before strength existed
// have no row.strength, so they get no buckets.
const BUCKETS = [
  { key: "strong", label: "Leads with it" },
  { key: "mentioned", label: "Mentions it" },
  { key: "none", label: "Doesn't say it" },
];
function strengthBuckets(row, companies, names) {
  if (!row.strength) return null;
  const at = (id) => row.strength[id] ?? "none";
  const wrap = el("span", { class: "buckets" });
  for (const b of BUCKETS) {
    const here = companies.filter((c) => at(c.id) === b.key);
    wrap.append(el("span", { class: `bucket ${b.key}` },
      el("span", { class: "bucket-label", text: b.label }),
      el("span", { class: "bucket-names" },
        ...(here.length ? here.map((c) => el("span", { class: `chip${c.id === "you" ? " you" : ""}`, text: names[c.id] }))
          : [el("span", { class: "bucket-empty", text: "No one" })]))));
  }
  return wrap;
}

// One sentence on what the buckets mean for you, chosen by rule from the
// same strength data (never written by a model), so it can't say more than
// the buckets show. `strength` holds "strong" or "mentioned" per company that
// says the theme; the visitor ("you") always says it here.
function insightOf(strength, competitors, names) {
  const leaders = competitors.filter((id) => strength[id] === "strong").map((id) => names[id]);
  const sayers = competitors.filter((id) => strength[id]);
  const verb = (list, one, many) => (list.length === 1 ? one : many);
  if (strength.you === "strong") {
    if (!sayers.length) return "Yours alone, and you lead with it.";
    if (!leaders.length) return `You own this one: ${listOf(sayers.map((id) => names[id]))} ${verb(sayers, "touches", "touch")} on it, but no one else leads with it.`;
    if (leaders.length === competitors.length && competitors.length > 1) return "Everyone here leads with it, so it won't set you apart.";
    return `${listOf(leaders)} also ${verb(leaders, "leads", "lead")} with it, so it's contested.`;
  }
  if (!sayers.length) return "Only you say it, but it isn't one of your lead claims.";
  if (!leaders.length) return "No one leads with this yet, including you.";
  return `${listOf(leaders)} ${verb(leaders, "puts", "put")} this up front; on your page it's a side point.`;
}

// Why a quote counts as strong or not, in words, under the quote. The heading
// it leads with first (the quote itself when it's a heading, or a heading
// above it the check said is about the theme), then one of the company's top
// 2 claims, then the check's judgment if it was only a passing mention.
// Results saved before heading chains (2026-12-02) have no `headings`, so
// they keep the old "Heading on the page" tag.
function whyTags(q) {
  if (q.rank == null) return null; // saved before strength existed
  const tags = [];
  if (q.leadHeading) tags.push(`Leads with it: “${q.leadHeading}”`);
  else if (q.heading && !q.headings) tags.push("Heading on the page");
  if (q.rank <= 2) tags.push("One of its top 2 claims");
  if (q.focus === "passing") tags.push("Mentions it in passing");
  if (!tags.length) return null;
  return el("div", { class: "why-tags" }, ...tags.map((t) => el("span", { text: t })));
}

// "A", "A and B", "A, B and C".
function listOf(items) {
  return items.length < 3 ? items.join(" and ") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

// Summary at the top of the results (Cat, 2026-12-02): four lines worked out
// by rule from the theme grid, no model call of its own, so each line can be
// checked against Who says what.
//   Where you stand apart: your themes no competitor here says, in Sonnet's
//     plain phrases (comparison v7.1) or, in results saved before those, the
//     theme names in quotation marks.
//   Where it's crowded: themes on every homepage or all but one, with at
//     least 3 companies (in a 3-company run, all three); a 2-company run gets
//     "Where you overlap" instead.
//   Closest competitor: says the most of your themes; furthest: the fewest.
//   What you're not saying: themes competitors have and you don't, the most
//     shared first, in the same plain phrases as the first line (Cat,
//     2026-12-02); theme names with who says them in older results.
const SUMMARY_LIST = 3; // names per line; the rest are "N more"
const NUMBER_WORDS = ["no", "one", "two", "three", "four"];
function executiveSummary(rows, companies, names) {
  const ids = companies.map((c) => c.id);
  const competitors = ids.filter((id) => id !== "you");
  const says = (r, id) => quotesOf(r.quotes[id]).length > 0;
  const sayers = (r) => ids.filter((id) => says(r, id));
  const nameOf = (id) => (id === "you" ? "you" : names[id]);
  const yours = rows.filter((r) => says(r, "you"));
  if (!yours.length) return [{ label: "Summary", text: "None of your page's claims passed the check, so there's nothing to compare." }];
  const m = yours.length;
  const solo = competitors.length === 1 ? names[competitors[0]] : null; // the one competitor in a 2-company run
  const upTo = (items) => (items.length > SUMMARY_LIST ? [...items.slice(0, SUMMARY_LIST), `${items.length - SUMMARY_LIST} more`] : items);
  // Phrases often hold an "and" of their own, so the last one joins with
  // ", as well as" on the first line and ", and" on the last (Cat's wording
  // for each); quoted names join as usual.
  const phrases = (list, last, extra = 0) =>
    (list.length > 1 ? `${list.slice(0, -1).join(", ")}${list.length === 2 && last === "and" ? "" : ","} ${last} ${list.at(-1)}` : list[0]) + (extra ? `, plus ${extra} more` : "");
  const lines = [];

  // Where you stand apart.
  const unique = yours.filter((r) => !competitors.some((id) => says(r, id)));
  if (!unique.length) {
    lines.push({ label: "Where you stand apart", text: `Nowhere yet: every theme on your homepage is also on ${solo ? `${solo}'s` : "a competitor's"}.` });
  } else {
    const plain = unique.every((r) => r.phrase);
    const named = unique.map((r) => (plain ? r.phrase : `“${r.label}”`));
    const shown = named.slice(0, SUMMARY_LIST);
    const extra = named.length - shown.length;
    const list = plain ? phrases(shown, "as well as", extra) : listOf(upTo(named));
    const them = unique.length === 1 ? "it" : "these";
    const others = solo ? `${solo} doesn't say ${them} on their homepage` : `no one else here says ${them} on their homepages`;
    lines.push({ label: "Where you stand apart", text: `Only you talk about ${list}; ${others}.` });
  }

  // Where it's crowded (or, with one competitor, where you overlap).
  if (solo) {
    const shared = yours.filter((r) => says(r, competitors[0]));
    lines.push({ label: "Where you overlap", text: shared.length
      ? `You and ${solo} both talk about ${listOf(upTo(shared.map((r) => r.label)))}.`
      : `Nowhere: you and ${solo} share no themes.` });
  } else {
    const least = Math.max(3, ids.length - 1);
    const busy = rows.map((r) => ({ r, who: sayers(r) })).filter((x) => x.who.length >= least)
      .sort((a, b) => b.who.length - a.who.length);
    const items = busy.map(({ r, who }) => {
      const missing = ids.filter((id) => !who.includes(id));
      return `${r.label} (${missing.length ? `everyone but ${nameOf(missing[0])}` : "everyone"})`;
    });
    lines.push({ label: "Where it's crowded", text: items.length ? `${listOf(upTo(items))}.`
      : ids.length === 3 ? "Nowhere: no theme is on all three homepages."
      : `Nowhere: no theme is on ${NUMBER_WORDS[least] ?? least} or more of the ${NUMBER_WORDS[ids.length] ?? ids.length} homepages.` });
  }

  // Closest competitor, and the furthest.
  const count = Object.fromEntries(competitors.map((id) => [id, yours.filter((r) => says(r, id)).length]));
  const most = Math.max(...competitors.map((id) => count[id]));
  const fewest = Math.min(...competitors.map((id) => count[id]));
  const at = (k) => competitors.filter((id) => count[id] === k).map((id) => names[id]);
  const ofYours = (k) => (m === 1 ? "your one theme" : k === m ? (m === 2 ? "both of your themes" : `all ${m} of your themes`) : `${k} of your ${m} themes`);
  const which = (list) => (list.length === 1 ? "which says" : "which each say");
  let closest;
  if (most === 0) closest = "None: no competitor here says any of your themes.";
  else if (solo) closest = `${solo}, which says ${ofYours(most)}.`;
  else if (most === fewest) closest = `${listOf(at(most))} each say ${ofYours(most)}, so none is closer than the others.`;
  else closest = `${listOf(at(most))}, ${which(at(most))} ${ofYours(most)}. Furthest: ${listOf(at(fewest))}, ${which(at(fewest))} ${fewest === 0 ? "none of them" : fewest}.`;
  lines.push({ label: "Closest competitor", text: closest });

  // What you're not saying.
  const theirs = rows.filter((r) => !says(r, "you") && competitors.some((id) => says(r, id)))
    .sort((a, b) => sayers(b).length - sayers(a).length);
  const who = solo ?? "your competitors";
  const talk = solo ? "talks" : "talk";
  const k = theirs.length;
  const top = theirs.slice(0, SUMMARY_LIST);
  // Plain phrases when every theme named has one; else names, with who says them.
  const item = (r) => (solo ? r.label : `${r.label} (${listOf(sayers(r).map((id) => names[id]))})`);
  const named = top.every((r) => r.phrase) ? phrases(top.map((r) => r.phrase), "and") : listOf(top.map(item));
  lines.push({ label: "What you're not saying", text: !k ? `Nothing: you talk about every theme ${who} ${solo ? "does" : "do"}.`
    : k <= SUMMARY_LIST ? `${k === 1 ? "One theme" : `${NUMBER_WORDS[k][0].toUpperCase()}${NUMBER_WORDS[k].slice(1)} themes`} ${who} ${talk} about and you don't: ${named}.`
    : `${k} themes ${who} ${talk} about and you don't, including ${named}.` });
  return lines;
}

function drawSummary(rows, companies, names) {
  document.getElementById("summary").replaceChildren(
    ...executiveSummary(rows, companies, names).map(({ label, text }) => el("li", {}, el("strong", { text: `${label}: ` }), text)),
  );
}

// Who says what: a row per theme, a dot per company that says it. Tapping a
// theme (its name, or anywhere on its row) opens a row underneath with every
// company's quotes for it, yours first; tapping again closes it. Several can
// be open. This replaced "What's yours, what's shared", which said the same
// thing twice (Cat, 2026-12-02). The dots are markers, not buttons, so a
// keyboard tabs once per theme. With SHOW_LEADS on, the open row also shows
// the buckets, the sentence that reads them, and the tags under each quote.
// The first WHO_ROWS themes show; "Show N more themes" opens the rest (Cat,
// 2026-12-01). Same order as the Worker's 8 `rows`, so the first 8 match.
const WHO_ROWS = 8;
function drawWho(rows, companies, names) {
  const table = document.getElementById("who");
  const head = el("tr", {}, el("th", { scope: "col" }, el("span", { class: "muted small", text: "Theme" })));
  for (const c of companies) head.append(el("th", { scope: "col", class: c.id === "you" ? "you" : "", title: c.site, text: names[c.id] }));
  const competitors = companies.map((c) => c.id).filter((id) => id !== "you");
  const body = el("tbody");
  const themes = []; // { tr, button, detail } per theme
  rows.forEach((r, i) => {
    const sayers = companies.filter((c) => quotesOf(r.quotes[c.id]).length);
    const button = el("button", { type: "button", class: "who-theme", "aria-expanded": "false", text: r.label });
    const tr = el("tr", { class: "who-row" }, el("th", { scope: "row" }, button));
    for (const c of companies) {
      const says = sayers.includes(c);
      tr.append(el("td", {}, says ? el("span", { class: `dot${c.id === "you" ? " you" : ""}`, role: "img", "aria-label": `${names[c.id]} says it` }) : null));
    }

    const cell = el("td", { colspan: String(companies.length + 1) });
    if (SHOW_LEADS && r.strength) {
      if (r.strength.you) cell.append(el("p", { class: "who-insight", text: insightOf(r.strength, competitors, names) }));
      cell.append(strengthBuckets(r, companies, names));
    }
    for (const c of sayers) {
      cell.append(el("div", { class: "who-said", text: `${names[c.id]}${c.id === "you" ? " (you)" : ""}:` }));
      for (const q of quotesOf(r.quotes[c.id])) cell.append(...[quoteEl(q.quote), SHOW_LEADS && whyTags(q)].filter(Boolean));
    }
    const detail = el("tr", { class: "who-quote-row" }, cell);
    detail.hidden = true;

    const toggle = () => {
      const open = button.getAttribute("aria-expanded") !== "true";
      button.setAttribute("aria-expanded", String(open));
      detail.hidden = !open;
      tr.classList.toggle("open", open);
    };
    button.addEventListener("click", toggle);
    // A tap anywhere else on the row (a dot, the gaps) does the same.
    tr.addEventListener("click", (e) => { if (!button.contains(e.target)) toggle(); });

    if (i >= WHO_ROWS) tr.hidden = true;
    themes.push({ tr, button, detail });
    body.append(tr, detail);
  });
  table.replaceChildren(el("thead", {}, head), body);

  const extra = themes.slice(WHO_ROWS);
  const more = document.getElementById("who-more");
  const n = extra.length;
  const label = (open) => (open ? "Show fewer" : `Show ${n} more ${n === 1 ? "theme" : "themes"}`);
  more.hidden = n === 0;
  more.setAttribute("aria-expanded", "false");
  more.textContent = label(false);
  more.onclick = () => {
    const open = more.getAttribute("aria-expanded") !== "true";
    for (const t of extra) {
      t.tr.hidden = !open;
      // Closing: a theme left open under a hidden row closes with it.
      if (!open && t.button.getAttribute("aria-expanded") === "true") t.button.click();
    }
    more.setAttribute("aria-expanded", String(open));
    more.textContent = label(open);
  };
}

// Side by side: Claude's summary of each field. Tapping it opens the quote
// behind it underneath; tapping again closes it.
function drawSide(companies, names) {
  const table = document.getElementById("side");
  const head = el("tr", {}, el("th", { scope: "col" }));
  for (const c of companies) head.append(el("th", { scope: "col", class: c.id === "you" ? "you" : "", text: names[c.id] + (c.id === "you" ? " (you)" : "") }));
  const body = el("tbody");
  for (const [key, name] of FIELDS) {
    const tr = el("tr", {}, el("th", { scope: "row", text: name }));
    for (const c of companies) {
      const f = c.fields[key];
      const td = el("td");
      if (!f) td.append(el("span", { class: "empty", text: "Not on the page" }));
      else {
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

function drawEdges(theySayYouDont, names) {
  const wrap = document.getElementById("edges");
  wrap.replaceChildren();
  for (const t of theySayYouDont) {
    wrap.append(el("h3", { class: "edge-company", text: names[t.company] }));
    if (!t.edges.length) {
      wrap.append(el("p", { class: "muted", text: "Nothing on this page that yours doesn't also say." }));
      continue;
    }
    const list = el("ul", { class: "edges-list" });
    // Each theme as plain text with its quotes always shown underneath: no
    // tapping (Cat, 2026-12-01).
    for (const e of t.edges) {
      // e.quotes since comparison v7; e.quote in results saved before.
      const quotes = quotesOf(e.quotes ?? e.quote).map((x) => quoteEl(x.quote));
      list.append(el("li", {}, el("div", { class: "edge-label", text: e.label }), ...quotes));
    }
    wrap.append(list);
  }
}
