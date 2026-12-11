/* Chore planner page. Plain JavaScript, no libraries.
 *
 * All chore data lives in the PRIVATE repo OWNER/DATA_REPO and is read and written through the
 * GitHub REST API with James's fine-grained token, kept only in this device's localStorage.
 * This public page contains no chore names, notes or tokens.
 *
 * Every piece of user or repo text is put on the page with textContent, never innerHTML.
 */
"use strict";

const VERSION = "2026-12-11.10";       // must match version.json and the ?v= in index.html
const OWNER = "James-Rice-phd";
const DATA_REPO = "chores-data";
const API = `https://api.github.com/repos/${OWNER}/${DATA_REPO}`;
const ACTIONS_URL = `https://github.com/${OWNER}/${DATA_REPO}/actions/workflows/weekly.yml`;
const TOKEN_KEY = "chores.token";
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const DAY3 = DAYS.map(d => d.slice(0, 3));
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const state = {
  token: null,
  view: "today",       // "today" | "week"
  shown: null,         // week key shown in the Week view
  files: {},           // path -> {data, sha} | null (missing)
  editingNote: null,   // chore id whose note editor is open
  keepShown: new Set(),// carry-over items recorded this session stay listed until the next load
  error: null,
};

/* ------------------------------------------------------------------ dates */
function iso(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function parseIso(s) { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); }
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
function today() { const n = new Date(); return new Date(n.getFullYear(), n.getMonth(), n.getDate()); }
function sundayOf(d) { return addDays(d, -d.getDay()); }
function thisWeekKey() { return iso(sundayOf(today())); }
function weekKeyOffset(key, n) { return iso(addDays(parseIso(key), 7 * n)); }
function weekRange(key, long) {
  const a = parseIso(key), b = addDays(a, 6), M = long ? MONTHS_LONG : MONTHS;
  const left = a.getMonth() === b.getMonth() ? `${a.getDate()}` : `${a.getDate()} ${M[a.getMonth()]}`;
  return `${left}–${b.getDate()} ${M[b.getMonth()]} ${b.getFullYear()}`;
}
function fmtMin(m) {
  m = Math.round(m);
  const h = Math.floor(m / 60), r = m % 60;
  return h ? (r ? `${h} h ${r} min` : `${h} h`) : `${r} min`;
}
function weekPath(key) { return `weeks/${key}.json`; }

/* ------------------------------------------------------------------ GitHub API */
class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

function b64ToUtf8(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
function utf8ToB64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function gh(path, opts = {}) {
  const res = await fetch(`${API}${path}`, {
    method: opts.method || "GET",
    cache: "no-store",
    headers: {
      "Accept": "application/vnd.github+json",
      "Authorization": `Bearer ${state.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(opts.body ? { "Content-Type": "application/json" } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 404 && opts.allow404) return null;
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).message || msg; } catch (_) { /* ignore */ }
    throw new ApiError(res.status, msg);
  }
  return res.json();
}

async function readFile(path) {
  const j = await gh(`/contents/${path}?t=${Date.now()}`, { allow404: true });
  if (!j) { state.files[path] = null; return null; }
  const f = { data: JSON.parse(b64ToUtf8(j.content)), sha: j.sha };
  state.files[path] = f;
  return f;
}

/* Writes are queued per file so quick taps never race each other. Each write starts from the
 * copy we hold; if GitHub says the file changed underneath (another tab, the Saturday job),
 * we re-read it, re-apply the same change and try again. */
const queues = {};
let pending = 0;
function updateFile(path, mutate, message) {
  const run = async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const cur = attempt === 0 && state.files[path] ? state.files[path] : await readFile(path);
      if (!cur) throw new ApiError(404, `${path} is missing`);
      const data = JSON.parse(JSON.stringify(cur.data));
      mutate(data);
      try {
        const j = await gh(`/contents/${path}`, {
          method: "PUT",
          body: { message, sha: cur.sha, content: utf8ToB64(JSON.stringify(data, null, 1) + "\n") },
        });
        state.files[path] = { data, sha: j.content.sha };
        return;
      } catch (e) {
        if (!(e instanceof ApiError) || (e.status !== 409 && e.status !== 422)) throw e;
      }
    }
    throw new ApiError(409, "the file kept changing; please try again");
  };
  pending++;
  queues[path] = (queues[path] || Promise.resolve()).catch(() => {}).then(run)
    .finally(() => { pending--; });
  return queues[path];
}

/* ------------------------------------------------------------------ helpers on week files */
function week(key) { const f = state.files[weekPath(key)]; return f ? f.data : null; }
function notes() { const f = state.files["notes.json"]; return f ? f.data : {}; }
function otherOf(w, p) { return w.people[0] === p ? w.people[1] : w.people[0]; }
function rec(w, item) { return (w.records || {})[item.id] || null; }

function creditTotals(w) {
  const t = {}; w.people.forEach(p => { t[p] = 0; });
  const byId = Object.fromEntries(w.items.map(i => [i.id, i]));
  for (const [id, r] of Object.entries(w.records || {})) {
    const it = byId[id];
    if (it && r && it.w[r.by] !== undefined) t[r.by] += it.w[r.by];
  }
  return t;
}

/* ------------------------------------------------------------------ recording */
function setRecord(key, item, by) {
  const w = week(key);
  const at = new Date().toISOString();
  if (key === thisWeekKey() && item.day < today().getDay()) state.keepShown.add(item.id);
  const apply = d => {
    d.records = d.records || {};
    if (by) d.records[item.id] = { by, at }; else delete d.records[item.id];
    // Append-only history of every tick, switch and un-tick (feeds log/events.csv).
    d.events = d.events || [];
    if (!d.events.some(e => e.id === item.id && e.at === at)) d.events.push({ id: item.id, by: by || null, at });
  };
  apply(w);                       // show it at once
  render();
  const label = by ? `${item.name} (${DAY3[item.day]}) done by ${by}` : `${item.name} (${DAY3[item.day]}) cleared`;
  updateFile(weekPath(key), apply, label).then(render).catch(e => {
    toast(`Not saved: ${e.message}. Reloading.`);
    readFile(weekPath(key)).then(render, () => {});
  });
}

function tapTick(key, item) {
  const w = week(key);
  setRecord(key, item, rec(w, item) ? null : item.assignee);
}
function tapSwitch(key, item) {
  const w = week(key), r = rec(w, item), other = otherOf(w, item.assignee);
  setRecord(key, item, r && r.by === other ? item.assignee : other);
}

function saveNote(choreId, text) {
  const apply = d => {
    const t = text.trim();
    if (t) d[choreId] = { text: t, date: iso(today()) }; else delete d[choreId];
  };
  if (!state.files["notes.json"]) state.files["notes.json"] = { data: {}, sha: null };
  apply(state.files["notes.json"].data);
  state.editingNote = null;
  render();
  updateFile("notes.json", apply, `Note on ${choreId}`).then(render).catch(e => {
    toast(`Note not saved: ${e.message}. Reloading.`);
    readFile("notes.json").then(render, () => {});
  });
}

/* ------------------------------------------------------------------ DOM helpers */
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "text") e.textContent = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return e;
}
let toastTimer = null;
function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 5000);
}

/* ------------------------------------------------------------------ rows */
function noteLine(choreId) {
  const n = notes()[choreId];
  if (!n) return null;
  return el("div", { class: "note" }, el("span", { class: "note-date", text: `${n.date}: ` }), n.text);
}

function noteEditor(choreId) {
  const n = notes()[choreId];
  const ta = el("textarea", { rows: 3, maxlength: 500, "aria-label": "Note" });
  ta.value = n ? n.text : "";
  setTimeout(() => ta.focus(), 0);
  return el("div", { class: "note-edit" }, ta,
    el("div", { class: "note-btns" },
      el("button", { class: "btn small", onclick: () => saveNote(choreId, ta.value), text: "Save note" }),
      el("button", { class: "btn small ghost", onclick: () => { state.editingNote = null; render(); }, text: "Cancel" })));
}

function row(key, item, opts = {}) {
  const w = week(key), r = rec(w, item), other = otherOf(w, item.assignee);
  const done = !!r, byOther = r && r.by === other;
  const tick = el("button", {
    class: `tick${done ? " on" : ""}${byOther ? " swapped" : ""}`,
    "aria-label": done ? `Clear ${item.name}` : `Mark ${item.name} done by ${item.assignee}`,
    onclick: () => tapTick(key, item),
  }, done ? (byOther ? r.by[0] : "✓") : "");
  const meta = [];
  if (opts.carry) meta.push(el("span", { class: "tag", text: `carry over · ${DAY3[item.day]}` }));
  if (opts.showWho) meta.push(el("span", { class: "who", text: item.assignee }));
  if (done) meta.push(el("span", { class: byOther ? "status swapped" : "status", text: `done by ${r.by}` }));
  const sw = el("button", {
    class: "btn small ghost switch",
    onclick: () => tapSwitch(key, item),
    text: byOther ? `${item.assignee} did it` : `${other} did it`,
  });
  const noteBtn = el("button", {
    class: "btn small ghost", "aria-label": `Note on ${item.name}`,
    onclick: () => { state.editingNote = state.editingNote === item.chore ? null : item.chore; render(); },
    text: "Note",
  });
  return el("li", { class: `row${done ? " done" : ""}`, "data-id": item.id },
    tick,
    el("div", { class: "body" },
      el("div", { class: "name", text: item.name }),
      meta.length ? el("div", { class: "meta" }, meta) : null,
      noteLine(item.chore)),
    el("div", { class: "actions" }, sw, noteBtn),
    state.editingNote === item.chore ? noteEditor(item.chore) : null);
}

/* ------------------------------------------------------------------ views */
/* Small line icons (shown only in the side rail). Built with DOM calls; no inline markup. */
const ICONS = {
  today: [["rect", { x: 3, y: 5, width: 18, height: 16, rx: 2 }], ["path", { d: "M3 10h18M8 3v4M16 3v4" }], ["rect", { x: 10, y: 13, width: 4, height: 4, rx: 0.5 }]],
  week: [["rect", { x: 3, y: 5, width: 18, height: 16, rx: 2 }], ["path", { d: "M3 10h18M8 3v4M16 3v4M7 14h2M11 14h2M15 14h2M7 18h2M11 18h2" }]],
  refresh: [["path", { d: "M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7" }]],
  stats: [["path", { d: "M4 20h16M7 20v-6M12 20V8M17 20v-10" }]],
};
function icon(name) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true"); svg.setAttribute("class", "ico");
  for (const [tag, attrs] of ICONS[name]) {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    svg.append(e);
  }
  return svg;
}

function header() {
  const tab = (v, label, short) => el("button", {
    class: `tab${state.view === v ? " active" : ""}`, "aria-pressed": state.view === v ? "true" : "false", "aria-label": label,
    onclick: () => { state.view = v; state.editingNote = null; if (v === "week") state.shown = defaultShownWeek(); if (v === "stats") loadStats(); render(); window.scrollTo(0, 0); },
  }, icon(v), el("span", { class: "lbl-long", text: label }), el("span", { class: "lbl-short", text: short }));
  return el("header", { class: "top" },
    el("div", { class: "tabs" }, tab("today", WIDE.matches ? "Today + week" : "Today", "Today"), tab("week", "Week", "Week"), tab("stats", "Stats", "Stats")),
    el("button", { class: "btn small ghost refresh", "aria-label": "Refresh", onclick: () => { checkForUpdate(); reload(true); } },
      icon("refresh"), el("span", { class: "lbl-long", text: "Refresh" }), el("span", { class: "lbl-short", text: "Refresh" })));
}

function missingWeekBox(key) {
  const next = weekKeyOffset(key, 1);
  return el("div", { class: "card warn" },
    el("p", { text: `The plan for the week of ${weekRange(key, true)} is missing.` }),
    week(next) ? el("p", { text: "Next week's plan is ready: open the Week view to see or print it." })
      : el("p", {}, "The Saturday job may have failed (GitHub emails you when it does). You can run it by hand: ",
        el("a", { href: ACTIONS_URL, target: "_blank", rel: "noopener", text: "Actions → weekly-plan → Run workflow" }), "."));
}

/* Before the very first planned week starts: say when it starts, the planned share of the work,
 * and Sunday's chores, instead of a "missing" notice. */
function firstWeekPreview(next) {
  const nw = week(next), sun = parseIso(next);
  const out = [el("div", { class: "card" },
    el("p", {}, el("strong", { text: `Your first week starts Sunday ${sun.getDate()} ${MONTHS[sun.getMonth()]}.` })),
    el("p", { text: `Planned: ${nw.people.map(p => `${p} ${fmtMin(nw.planned[p] || 0)}`).join(", ")}.` }),
    el("p", { class: "muted", text: "Print the sheet from the Week view." }))];
  out.push(el("h2", { text: `Sunday ${sun.getDate()} ${MONTHS[sun.getMonth()]}` }));
  out.push(el("div", { class: "people" }, nw.people.map(p => el("div", {},
    el("h3", { text: p }),
    el("ul", { class: "list" }, nw.items.filter(i => i.day === 0 && i.assignee === p).map(i => row(next, i)))))));
  return out;
}

function progress(key) {
  const w = week(key), t = creditTotals(w), dow = today().getDay();
  return el("div", { class: "card progress" }, w.people.map(p => {
    const total = w.planned[p] || 0, done = t[p] || 0;
    const pct = total ? Math.min(100, Math.round(100 * done / total)) : 0;
    const label = dow <= 3 ? `${fmtMin(done)} done` : `${fmtMin(Math.max(0, total - done))} left`;
    return el("div", { class: "pbar" },
      el("div", { class: "plabel" }, el("strong", { text: p }), el("span", { text: label })),
      el("div", { class: "track" }, fill(pct)));
  }));
}

function fill(pct) { const f = el("div", { class: "fill" }); f.style.width = `${pct}%`; return f; }

function sundaySummary(key) {
  const w = week(key), prev = week(weekKeyOffset(key, -1));
  const [a, b] = w.people;
  const parts = [];
  if (prev) {
    const t = creditTotals(prev);
    parts.push(`Last week: ${a} ${fmtMin(t[a])}, ${b} ${fmtMin(t[b])}.`);
  }
  const h = w.history4 || {};
  const tot = (h[a] || 0) + (h[b] || 0);
  if (w.history_weeks && tot > 0) {
    const gap = Math.abs(h[a] - h[b]) / (tot / 2);
    parts.push(`Over ${w.history_weeks} week${w.history_weeks > 1 ? "s" : ""}: ${gap <= 0.10 ? "balanced" : `${h[a] > h[b] ? a : b} ahead`}.`);
  }
  parts.push("Completions recorded before 9:17 pm Saturday count in the next week's balance; later ones from the week after.");
  return el("div", { class: "card summary" }, el("p", { text: parts.join(" ") }));
}

function todayView() {
  const key = thisWeekKey(), w = week(key), dow = today().getDay();
  const out = [el("h1", {}, `${DAYS[dow]} `, el("span", { class: "muted", text: `${today().getDate()} ${MONTHS[today().getMonth()]}` }))];
  if (!w) {
    const next = weekKeyOffset(key, 1), nw = week(next), started = week(weekKeyOffset(key, -1));
    if (nw && !started) { out.push(...firstWeekPreview(next)); return out; }
    out.push(missingWeekBox(key)); return out;
  }
  if (dow === 0) out.push(sundaySummary(key));
  out.push(progress(key));
  const carry = w.items.filter(i => i.day < dow && (!rec(w, i) || state.keepShown.has(i.id)));
  if (carry.length) {
    out.push(el("h2", { text: "Carry over" }));
    out.push(el("ul", { class: "list" }, carry.map(i => row(key, i, { carry: true, showWho: true }))));
  }
  out.push(el("div", { class: "people" }, w.people.map(p => {
    const mine = w.items.filter(i => i.day === dow && i.assignee === p);
    return el("div", {}, el("h2", { text: p }),
      mine.length ? el("ul", { class: "list" }, mine.map(i => row(key, i))) : el("p", { class: "muted", text: "Nothing today." }));
  })));
  return out;
}

/* Which day of the shown week the left page of the open book already lists. */
function leftPageDay() {
  const cur = thisWeekKey();
  if (state.shown === cur && week(cur)) return today().getDay();
  if (!week(cur) && state.shown === weekKeyOffset(cur, 1) && !week(weekKeyOffset(cur, -1))) return 0;
  return null;
}

function defaultShownWeek() {
  const cur = thisWeekKey();
  if (!week(cur) && week(weekKeyOffset(cur, 1))) return weekKeyOffset(cur, 1);
  return cur;
}

function weekView(opts = {}) {
  const cur = thisWeekKey(), key = state.shown || cur, w = week(key);
  const prevKey = weekKeyOffset(cur, -1), nextKey = weekKeyOffset(cur, 1);
  const nav = el("div", { class: "weeknav" },
    key !== prevKey && week(prevKey) && key === cur
      ? el("button", { class: "btn small ghost", onclick: () => { state.shown = prevKey; render(); }, text: "‹ Last week" }) : el("span"),
    el("strong", { text: weekRange(key) }),
    key === prevKey ? el("button", { class: "btn small ghost", onclick: () => { state.shown = cur; render(); }, text: "This week ›" })
      : key === cur && week(nextKey) ? el("button", { class: "btn small ghost", onclick: () => { state.shown = nextKey; render(); }, text: "Next week ›" })
        : key === nextKey ? el("button", { class: "btn small ghost", onclick: () => { state.shown = cur; render(); }, text: "‹ This week" }) : el("span"));
  const out = [nav];
  if (!w) { out.push(missingWeekBox(key)); return out; }
  out.push(el("div", { class: "printbar" },
    el("button", { class: "btn", onclick: () => printWeek(key), text: "Print this week" }),
    key === nextKey ? el("span", { class: "muted", text: "Starts Sunday." }) : null));
  const isCur = key === cur, dow = today().getDay();
  // This week opens on today: today to Saturday, then the days already past under a divider.
  // Other weeks (last week, next week) and the printed sheet keep Sunday to Saturday.
  let order = isCur ? [...Array(7).keys()].slice(dow).concat([...Array(7).keys()].slice(0, dow)) : [...Array(7).keys()];
  // Open book: the day on the left page (today, or Sunday before the first week) is not repeated.
  if (opts.skipDay !== undefined && opts.skipDay !== null) {
    order = order.filter(d => d !== opts.skipDay);
    out.push(el("p", { class: "muted lefthint", text: `${DAYS[opts.skipDay]} is on the left page.` }));
  }
  if (opts.perPerson) {
    // Week tab on a wide screen: one page per person, each scrolling on its own.
    out.push(el("div", { class: "split people-split" }, w.people.map(p => {
      const pane = el("div", { class: "pane" }, el("h2", { class: "person", text: p }));
      for (const d of order) {
        if (isCur && dow > 0 && d === 0) pane.append(el("div", { class: "divider", role: "separator" }, el("span", { text: "Earlier this week" })));
        const date = addDays(parseIso(key), d);
        const mine = w.items.filter(i => i.day === d && i.assignee === p);
        pane.append(el("section", { class: `day${isCur && d === dow ? " today" : ""}${isCur && d < dow ? " past" : ""}` },
          el("h3", { class: "dayhead", text: `${DAYS[d]} ${date.getDate()} ${MONTHS[date.getMonth()]}` }),
          mine.length ? el("ul", { class: "list" }, mine.map(i => row(key, i))) : el("p", { class: "muted", text: "Nothing." })));
      }
      return pane;
    })));
    return out;
  }
  for (const d of order) {
    if (isCur && dow > 0 && d === 0) out.push(el("div", { class: "divider", role: "separator" }, el("span", { text: "Earlier this week" })));
    const date = addDays(parseIso(key), d);
    out.push(el("section", { class: `day${isCur && d === dow ? " today" : ""}${isCur && d < dow ? " past" : ""}` },
      el("h2", { text: `${DAYS[d]} ${date.getDate()} ${MONTHS[date.getMonth()]}` }),
      el("div", { class: "cols" }, w.people.map(p => el("div", { class: "col" },
        el("h3", { text: p }),
        el("ul", { class: "list" }, w.items.filter(i => i.day === d && i.assignee === p).map(i => row(key, i))))))));
  }
  return out;
}

/* ------------------------------------------------------------------ stats */
/* Read straight from the week files in the private repo (the same data as log/chore_log.csv,
 * which the Saturday job rebuilds for Stata or Python). Last 12 weeks. Drawn as plain SVG. */
async function loadStats() {
  state.stats = { loading: true };
  render();
  try {
    const list = (await gh(`/contents/weeks?t=${Date.now()}`, { allow404: true })) || [];
    const keys = list.map(f => f.name).filter(n => /^\d{4}-\d{2}-\d{2}\.json$/.test(n)).map(n => n.slice(0, 10)).filter(k => k <= thisWeekKey()).sort().slice(-12);
    await Promise.all(keys.filter(k => !state.files[weekPath(k)]).map(k => readFile(weekPath(k))));
    state.stats = { keys };
  } catch (e) {
    state.stats = { error: e.message };
  }
  render();
}

function computeStats(keys) {
  const todayIso = iso(today());
  const weeks = [], undone = {}, byOther = {};
  for (const k of keys) {
    const w = week(k);
    if (!w) continue;
    const sun = parseIso(k);
    const row = { key: k, people: {} };
    for (const p of w.people) row.people[p] = { planned: 0, done: 0, dueItems: 0, dueDone: 0 };
    for (const it of w.items) {
      const r = rec(w, it), due = iso(addDays(sun, it.day)) < todayIso;
      const a = row.people[it.assignee];
      a.planned += it.w[it.assignee];
      if (due) { a.dueItems++; if (r) a.dueDone++; }
      if (r && row.people[r.by]) row.people[r.by].done += it.w[r.by];
      if (due && !r) undone[it.name] = (undone[it.name] || 0) + 1;
      if (r && r.by !== it.assignee) byOther[it.name] = (byOther[it.name] || 0) + 1;
    }
    weeks.push(row);
  }
  const top = o => Object.entries(o).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5);
  return { weeks, undone: top(undone), byOther: top(byOther) };
}

function svgEl(tag, attrs, ...kids) {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v);
  for (const c of kids) if (c) e.append(c);
  return e;
}

/* Bars per week: for each person, planned (outline) and done (filled) minutes. */
function plannedDoneChart(st, people) {
  const W = 600, H = 220, padL = 40, padB = 28, padT = 10;
  const max = Math.max(60, ...st.weeks.flatMap(r => people.map(p => Math.max(r.people[p].planned, r.people[p].done))));
  const n = st.weeks.length, gw = (W - padL - 10) / Math.max(n, 1), bw = Math.min(28, gw / 2 - 6);
  const y = v => padT + (H - padT - padB) * (1 - v / max);
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart", role: "img", "aria-label": "Planned and done minutes per week" });
  for (const t of [0, 0.5, 1]) {
    const v = Math.round(max * t / 60) * 60;
    svg.append(svgEl("line", { x1: padL, x2: W - 10, y1: y(v), y2: y(v), class: "grid" }),
      svgEl("text", { x: padL - 6, y: y(v) + 4, class: "axis", "text-anchor": "end" }, document.createTextNode(`${v / 60}h`)));
  }
  st.weeks.forEach((r, i) => {
    people.forEach((p, j) => {
      const x = padL + i * gw + gw / 2 + (j === 0 ? -bw - 2 : 2);
      const a = r.people[p];
      svg.append(svgEl("rect", { x, y: y(a.planned), width: bw, height: Math.max(0, y(0) - y(a.planned)), class: `planned p${j}` }),
        svgEl("rect", { x, y: y(a.done), width: bw, height: Math.max(0, y(0) - y(a.done)), class: `done p${j}` }));
    });
    const d = parseIso(r.key);
    svg.append(svgEl("text", { x: padL + i * gw + gw / 2, y: H - 8, class: "axis", "text-anchor": "middle" }, document.createTextNode(`${d.getDate()} ${MONTHS[d.getMonth()]}`)));
  });
  return svg;
}

/* One 100% bar per week: share of the minutes actually done, by person. */
function splitChart(st, people) {
  const W = 600, rowH = 26, H = st.weeks.length * rowH + 6, padL = 64;
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart", role: "img", "aria-label": "Share of done minutes per week" });
  st.weeks.forEach((r, i) => {
    const a = r.people[people[0]].done, b = r.people[people[1]].done, tot = a + b, yy = i * rowH + 3;
    const d = parseIso(r.key);
    svg.append(svgEl("text", { x: padL - 8, y: yy + 15, class: "axis", "text-anchor": "end" }, document.createTextNode(`${d.getDate()} ${MONTHS[d.getMonth()]}`)));
    if (!tot) { svg.append(svgEl("rect", { x: padL, y: yy, width: W - padL - 10, height: 20, class: "empty" })); return; }
    const wa = (W - padL - 10) * a / tot;
    svg.append(svgEl("rect", { x: padL, y: yy, width: wa, height: 20, class: "done p0" }),
      svgEl("rect", { x: padL + wa, y: yy, width: W - padL - 10 - wa, height: 20, class: "done p1" }));
    if (wa > 40) svg.append(svgEl("text", { x: padL + 6, y: yy + 15, class: "inbar" }, document.createTextNode(`${Math.round(100 * a / tot)}%`)));
    if (W - padL - 10 - wa > 40) svg.append(svgEl("text", { x: W - 16, y: yy + 15, class: "inbar", "text-anchor": "end" }, document.createTextNode(`${Math.round(100 * b / tot)}%`)));
  });
  return svg;
}

function statsView() {
  const out = [el("h1", { text: "Stats" })];
  const s = state.stats;
  if (!s || s.loading) { out.push(el("p", { class: "muted", text: "Loading…" })); return out; }
  if (s.error) { out.push(el("div", { class: "card warn" }, el("p", { text: `Could not load: ${s.error}` }))); return out; }
  const st = computeStats(s.keys);
  if (!st.weeks.length) { out.push(el("div", { class: "card" }, el("p", { text: "No weeks yet." }))); return out; }
  const people = week(s.keys[s.keys.length - 1]).people;
  const anyDone = st.weeks.some(r => people.some(p => r.people[p].done > 0));
  const legend = el("div", { class: "legend" }, people.map((p, j) => el("span", {}, el("i", { class: `sw p${j}` }), p)),
    el("span", {}, el("i", { class: "sw outline" }), "planned"));
  out.push(el("div", { class: "card" }, el("h2", { text: "Planned and done, by week" }), legend, plannedDoneChart(st, people)));
  // Table: completion rate of chores already due.
  const tbl = el("table", { class: "stats" },
    el("thead", {}, el("tr", {}, el("th", { text: "Week" }), people.map(p => el("th", { text: `${p} done / planned` })), people.map(p => el("th", { text: `${p} completed` })))),
    el("tbody", {}, st.weeks.slice().reverse().map(r => el("tr", {},
      el("td", { text: weekRange(r.key) }),
      people.map(p => el("td", { text: `${fmtMin(r.people[p].done)} / ${fmtMin(r.people[p].planned)}` })),
      people.map(p => el("td", { text: r.people[p].dueItems ? `${Math.round(100 * r.people[p].dueDone / r.people[p].dueItems)}% of ${r.people[p].dueItems}` : "—" }))))));
  out.push(el("div", { class: "card scrollx" }, el("h2", { text: "Completion" }),
    el("p", { class: "muted small", text: "Completed = chores already due that have a record, done by anyone." }), tbl));
  out.push(el("div", { class: "card" }, el("h2", { text: "Who did the work" }), anyDone ? splitChart(st, people)
    : el("p", { class: "muted", text: "Nothing recorded yet. This fills in as you tick chores." })));
  const list = (title, items, empty) => el("div", { class: "card" }, el("h2", { text: title }),
    items.length ? el("ol", { class: "toplist" }, items.map(([n, c]) => el("li", {}, el("span", { text: n }), el("strong", { text: String(c) })))) : el("p", { class: "muted", text: empty }));
  out.push(list("Most often left unrecorded", st.undone, "None yet."));
  out.push(list("Most often done by the other person", st.byOther, "None yet."));
  out.push(el("p", { class: "muted small", text: "Full data for Stata or Python: log/chore_log.csv and log/events.csv in the private chores-data repository, rebuilt every Saturday night." }));
  return out;
}

/* ------------------------------------------------------------------ print sheet */
/* The sheet is built from a small plain object, so it can also be handed to Safari in the URL
 * fragment (never sent to any server) when the home-screen app cannot print by itself. */
function sheetData(key) {
  const w = week(key), n = notes();
  if (!w) return null;
  return {
    k: key,
    p: w.people.map(p => {
      const mine = w.items.filter(i => i.assignee === p);
      const order = [];
      for (const it of mine) if (!order.includes(it.chore)) order.push(it.chore);
      const first = Object.fromEntries(mine.map(i => [i.chore, i]));
      const firstDay = c => Math.min(...mine.filter(i => i.chore === c).map(i => i.day));
      order.sort((x, y) => (first[x].kind === "daily" ? 0 : 1) - (first[y].kind === "daily" ? 0 : 1)
        || (first[x].kind === "daily" ? 0 : firstDay(x) - firstDay(y)));
      return { n: p, r: order.map(c => [first[c].name, mine.filter(i => i.chore === c).map(i => i.day), n[c] ? n[c].text.slice(0, 80) : ""]) };
    }),
  };
}

function renderSheet(data) {
  const sheet = document.getElementById("sheet");
  sheet.replaceChildren();
  if (!data) return;
  const sun = parseIso(data.k);
  sheet.append(el("h1", { text: `Chores · ${weekRange(data.k, true)}` }));
  const grids = el("div", { class: "grids" });
  for (const person of data.p) {
    const thead = el("tr", {}, el("th", { class: "who", text: person.n }),
      DAY3.map((d, k) => el("th", { class: "dcol" }, d, el("br"), String(addDays(sun, k).getDate()))));
    const rows = person.r.map(([name, days, note]) => el("tr", {},
      el("td", { class: "cname" }, el("div", { text: name }), note ? el("div", { class: "pnote", text: note }) : null),
      [0, 1, 2, 3, 4, 5, 6].map(d => el("td", { class: "cell" }, days.includes(d) ? el("span", { class: "box" }) : null))));
    grids.append(el("table", { class: "grid" }, el("thead", {}, thead), el("tbody", {}, rows)));
  }
  sheet.append(grids);
  sheet.append(el("div", { class: "notesbox" }, el("div", { class: "nlabel", text: "Notes" }),
    [1, 2, 3, 4].map(() => el("div", { class: "rule" }))));
}

function buildSheet(key) { renderSheet(sheetData(key)); }

function isStandalone() {
  return window.navigator.standalone === true || window.matchMedia("(display-mode: standalone)").matches;
}

/* iOS home-screen apps ignore window.print(). There, open the sheet in Safari instead, carrying
 * its contents in the #fragment (stays on the phone; no token needed there). */
/* ---- PDF of the sheet, drawn on a canvas, for the home-screen app (where window.print() is
 * ignored and there is no browser toolbar). The PDF goes to the iOS share sheet, which offers
 * Print. Built synchronously so the share call stays inside the tap. No libraries. */
const PDF_W = 792, PDF_H = 612;            // US Letter landscape, points
const PX = 2.5;                            // canvas pixels per point (180 dpi)

function drawSheet(data) {
  const cv = document.createElement("canvas");
  cv.width = PDF_W * PX; cv.height = PDF_H * PX;
  const g = cv.getContext("2d");
  g.scale(PX, PX);
  g.fillStyle = "#fff"; g.fillRect(0, 0, PDF_W, PDF_H);
  g.fillStyle = "#000"; g.strokeStyle = "#000"; g.textBaseline = "alphabetic";
  const M = 25, font = (sz, w = "") => `${w} ${sz}px Helvetica, Arial, sans-serif`.trim();
  const wrap = (text, width, sz, w) => {
    g.font = font(sz, w);
    const words = String(text).split(/\s+/), lines = [];
    let line = "";
    for (const wd of words) {
      const t = line ? `${line} ${wd}` : wd;
      if (g.measureText(t).width > width && line) { lines.push(line); line = wd; } else line = t;
    }
    if (line) lines.push(line);
    return lines;
  };
  g.font = font(15, "bold");
  g.fillText(`Chores · ${weekRange(data.k, true)}`, M, M + 12);
  const sun = parseIso(data.k);
  const gap = 14, gridW = (PDF_W - 2 * M - gap) / 2, nameW = gridW * 0.52, dayW = (gridW - nameW) / 7;
  let bottom = 0;
  data.p.forEach((person, gi) => {
    const x0 = M + gi * (gridW + gap);
    let y = M + 26;
    const headH = 22;
    g.lineWidth = 0.75;
    g.strokeRect(x0, y, gridW, headH);
    g.font = font(12, "bold"); g.fillText(person.n, x0 + 4, y + 15);
    DAY3.forEach((d, k) => {
      const cx = x0 + nameW + k * dayW;
      g.beginPath(); g.moveTo(cx, y); g.lineTo(cx, y + headH); g.stroke();
      g.font = font(7.5, "bold"); g.textAlign = "center";
      g.fillText(d, cx + dayW / 2, y + 9); g.fillText(String(addDays(sun, k).getDate()), cx + dayW / 2, y + 18);
      g.textAlign = "left";
    });
    y += headH;
    for (const [name, days, note] of person.r) {
      const nl = wrap(name, nameW - 6, 8), tl = note ? wrap(note, nameW - 6, 6, "italic") : [];
      const h = Math.max(18, 5 + nl.length * 9.5 + tl.length * 7.5);
      g.strokeRect(x0, y, gridW, h);
      g.fillStyle = "#000";
      g.font = font(8); nl.forEach((l, i) => g.fillText(l, x0 + 3, y + 10 + i * 9.5));
      g.font = font(6, "italic"); tl.forEach((l, i) => g.fillText(l, x0 + 3, y + 10 + nl.length * 9.5 + i * 7.5));
      for (let k = 0; k < 7; k++) {
        const cx = x0 + nameW + k * dayW;
        g.beginPath(); g.moveTo(cx, y); g.lineTo(cx, y + h); g.stroke();
        if (days.includes(k)) { g.lineWidth = 1; g.strokeRect(cx + dayW / 2 - 5, y + h / 2 - 5, 10, 10); g.lineWidth = 0.75; }
      }
      y += h;
    }
    bottom = Math.max(bottom, y);
  });
  const ny = bottom + 8, nh = Math.max(40, PDF_H - M - ny);
  g.strokeRect(M, ny, PDF_W - 2 * M, nh);
  g.font = font(9, "bold"); g.fillText("Notes", M + 5, ny + 12);
  g.lineWidth = 0.5;
  for (let ly = ny + 30; ly < ny + nh - 4; ly += 17) { g.beginPath(); g.moveTo(M + 5, ly); g.lineTo(PDF_W - M - 5, ly); g.stroke(); }
  return cv;
}

/* Minimal one-page PDF wrapping a JPEG (DCTDecode) of the sheet. */
function sheetPdf(data) {
  const cv = drawSheet(data);
  const jpg = atob(cv.toDataURL("image/jpeg", 0.92).split(",")[1]);   // binary string
  const enc = new TextEncoder(), parts = [], offs = [];
  let len = 0;
  const push = x => { const b = typeof x === "string" ? enc.encode(x) : x; parts.push(b); len += b.length; };
  const bin = str => { const b = new Uint8Array(str.length); for (let i = 0; i < str.length; i++) b[i] = str.charCodeAt(i); return b; };
  const content = `q ${PDF_W} 0 0 ${PDF_H} 0 0 cm /Im0 Do Q`;
  push("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
  const obj = (n, body) => { offs[n] = len; push(`${n} 0 obj\n`); body(); push("\nendobj\n"); };
  obj(1, () => push("<< /Type /Catalog /Pages 2 0 R >>"));
  obj(2, () => push("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"));
  obj(3, () => push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PDF_W} ${PDF_H}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`));
  obj(4, () => { push(`<< /Type /XObject /Subtype /Image /Width ${cv.width} /Height ${cv.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`); push(bin(jpg)); push("\nendstream"); });
  obj(5, () => push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`));
  const xref = len;
  let x = `xref\n0 6\n0000000000 65535 f \n`;
  for (let n = 1; n <= 5; n++) x += `${String(offs[n]).padStart(10, "0")} 00000 n \n`;
  push(`${x}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts, { type: "application/pdf" });
}

function printWeek(key) {
  buildSheet(key);
  if (!isStandalone()) { window.print(); return; }
  // Home-screen app: hand a PDF to the share sheet (Print is in it); otherwise open the PDF.
  const blob = sheetPdf(sheetData(key));
  const file = new File([blob], `chores-${key}.pdf`, { type: "application/pdf" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    navigator.share({ files: [file], title: `Chores ${weekRange(key)}` }).catch(e => {
      if (e && e.name !== "AbortError") toast(`Could not open the share sheet: ${e.message}`);
    });
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = el("a", { href: url, download: file.name, target: "_blank", rel: "noopener" });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/* Print-only page: index.html#print=... shows just the sheet and opens the print dialog. */
function printModeData() {
  const m = location.hash.match(/^#print=(.+)$/);
  if (!m) return null;
  try { return JSON.parse(b64ToUtf8(decodeURIComponent(m[1]))); } catch (_) { return null; }
}

function startPrintMode(data) {
  document.body.classList.add("printmode");
  renderSheet(data);
  const app = document.getElementById("app");
  app.replaceChildren(el("div", { class: "printhead" },
    el("button", { class: "btn", onclick: () => window.print(), text: "Print" }),
    el("span", { class: "muted", text: "If nothing opens, use Share → Print. Choose landscape." })));
  setTimeout(() => window.print(), 400);
}

/* ------------------------------------------------------------------ token set-up */
function setupView() {
  const input = el("input", { type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", placeholder: "github_pat_…", "aria-label": "GitHub token" });
  const save = async () => {
    const t = input.value.trim();
    if (!t) return;
    state.token = t;
    state.error = null;
    try {
      await gh("");                         // can this token see the data repo?
      localStorage.setItem(TOKEN_KEY, t);
      await reload(true);
    } catch (e) {
      state.token = null;
      state.files = {};
      state.error = e.status === 401 ? "GitHub rejected this token (wrong, expired or revoked)."
        : e.status === 404 || e.status === 403 ? "This token cannot see the chores-data repository."
          : `Could not reach GitHub: ${e.message}`;
      render();
    }
  };
  return [
    el("h1", { text: "Chores" }),
    el("div", { class: "card" },
      el("p", { text: "Paste your GitHub token to open the chore plan. It is kept only on this device." }),
      input,
      el("button", { class: "btn", onclick: save, text: "Save" }),
      state.error ? el("p", { class: "error", text: state.error }) : null),
  ];
}

function footer() {
  return el("footer", { class: "foot" },
    el("div", { class: "muted ver", text: `Version ${VERSION}` }),
    el("button", {
      class: "linkish", text: "Forget token on this device",
      onclick: () => { localStorage.removeItem(TOKEN_KEY); state.token = null; state.files = {}; render(); },
    }));
}

/* ------------------------------------------------------------------ load and render */
function render() {
  const app = document.getElementById("app");
  if (!state.token) { app.replaceChildren(...setupView()); return; }
  let body;
  if (state.view === "today" && WIDE.matches) {
    // Unfolded (iPhone Duo inner display, iPad, Mac): an open book, Today on the left page and
    // the week on the right page, with a gutter over the fold.
    if (!state.shown || !week(state.shown)) state.shown = defaultShownWeek();
    body = [el("div", { class: "split" },
      el("div", { class: "pane" }, ...todayView()),
      el("div", { class: "pane" }, ...weekView({ skipDay: leftPageDay() })))];
  } else if (state.view === "stats") {
    body = statsView();
  } else {
    body = state.view === "week" ? weekView({ perPerson: WIDE.matches }) : todayView();
  }
  const sameLayout = state.lastLayout === `${state.view}|${WIDE.matches}`;
  state.lastLayout = `${state.view}|${WIDE.matches}`;
  const keep = sameLayout ? [...app.querySelectorAll(".split .pane")].map(e => e.scrollTop) : [];
  const split = body.find(b => b && b.classList && b.classList.contains("split"));
  if (split) {
    split.firstChild.append(footer());
    app.replaceChildren(header(), ...body);
  } else {
    app.replaceChildren(header(), ...body, footer());
  }
  const panes = app.querySelectorAll(".split .pane");
  if (panes.length === 2 && keep.length === 2) { panes[0].scrollTop = keep[0]; panes[1].scrollTop = keep[1]; }
  sizePanes();
  buildSheet(state.view === "week" || WIDE.matches ? (state.shown || thisWeekKey()) : thisWeekKey());
}

/* Width-based, never orientation-based (Apple's guidance for iPhone Duo): re-render when the
 * phone is opened or closed and the layout crosses the breakpoint. */
const WIDE = window.matchMedia("(min-width: 640px)");

/* Each page of the open book scrolls on its own and ends exactly at the bottom of the screen,
 * whatever the real header and safe-area heights are on the device. */
function sizePanes() {
  for (const p of document.querySelectorAll(".split .pane")) {
    const top = p.getBoundingClientRect().top + window.scrollY;
    p.style.height = `${Math.max(240, window.innerHeight - top)}px`;
  }
}
window.addEventListener("resize", sizePanes);

/* Measure the safe-area insets: when the status items sit in a side column (right inset > 0),
 * the header needs no top band. */
function measureInsets() {
  let probe = document.querySelector(".probe");
  if (!probe) { probe = el("div", { class: "probe" }); document.body.append(probe); }
  const cs = getComputedStyle(probe);
  const right = parseFloat(cs.paddingRight) || 0;
  document.documentElement.classList.toggle("side-status", right > 0);
  // iPhone Duo style: when the system keeps a control column on the trailing edge (outer screen,
  // inner screen sideways), the app's own tabs and Refresh go into that column below the status
  // items, like native Duo apps' tab bars, so the page gets its full height for chores.
  document.documentElement.classList.toggle("rail", right >= 56);
}
function forceRail(on) {  // for tests on desktop browsers, which have no safe-area insets
  document.documentElement.classList.toggle("side-status", on);
  document.documentElement.classList.toggle("rail", on);
}
window.addEventListener("resize", () => { measureInsets(); });

async function reload(showErrors) {
  const cur = thisWeekKey();
  state.keepShown.clear();
  try {
    await Promise.all([readFile(weekPath(cur)), readFile(weekPath(weekKeyOffset(cur, -1))),
      readFile(weekPath(weekKeyOffset(cur, 1))), readFile("notes.json")]);
    if (state.view === "week" && !state.shown) state.shown = defaultShownWeek();
    render();
  } catch (e) {
    if (e.status === 401 || e.status === 404 || e.status === 403) {
      localStorage.removeItem(TOKEN_KEY);
      state.token = null; state.files = {};
      state.error = e.status === 401 ? "GitHub rejected the saved token (expired or revoked). Paste a new one."
        : "The saved token cannot see the chores-data repository.";
      render();
    } else if (showErrors) {
      toast(`Could not load: ${e.message}`);
    }
  }
}

/* New versions reach the home-screen app: GitHub Pages lets browsers cache files for 10 minutes and
 * a home-screen app has no reload control. On every open, return to the app and Refresh, ask for
 * version.json uncached; if it differs, reload from a new URL so every file is fetched fresh. */
async function checkForUpdate() {
  try {
    const r = await fetch(`version.json?t=${Date.now()}`, { cache: "no-store" });
    const v = (await r.json()).v;
    const tried = new URLSearchParams(location.search).get("v") === v;  // never loop
    if (v && v !== VERSION && !pending && !tried) location.replace(`${location.pathname}?v=${encodeURIComponent(v)}`);
  } catch (_) { /* offline: keep running this version */ }
}

const PRINT_DATA = printModeData();
if (PRINT_DATA) {
  startPrintMode(PRINT_DATA);
} else {
  window.addEventListener("beforeprint", () => { if (state.token) buildSheet(state.view === "week" ? (state.shown || thisWeekKey()) : thisWeekKey()); });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    checkForUpdate();
    if (state.token && !pending) reload(false);
  });
  checkForUpdate();
  measureInsets();
  WIDE.addEventListener("change", () => { if (state.token) { render(); window.scrollTo(0, 0); } });
  state.token = localStorage.getItem(TOKEN_KEY);
  render();
  if (state.token) reload(true);
}
