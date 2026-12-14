// Vanilla Register: entries live in IndexedDB, amounts are stored in cents.
const DB_NAME = "vanilla-register";
const STORE = "entries";
const SETTINGS = "settings";
const LEGACY_KEY = "vanilla-register.entries"; // localStorage, before IndexedDB
const APP_NAME = "Vanilla Register";
const DEFAULT_TITLE = "Checking";

// Every entry is Future (F) until it is Reconciled (R); blank is not allowed.
const STATUSES = [
  ["R", "Reconciled"],
  ["F", "Future"],
];
const DEFAULT_STATUS = "F";

function normalStatus(s) {
  if (s === "R" || s === "C") return "R"; // C (cleared) came from the first version
  return "F";
}

const $ = (id) => document.getElementById(id);

let db = null;
let entries = []; // in-memory copy, kept in register order
let editingId = null;
let selectedId = null; // highlighted row; arrows move it, double-click or Enter edits it

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// Same-date entries keep the order they were added.
let lastSeq = 0;
function nextSeq() {
  lastSeq = Math.max(lastSeq + 1, Date.now());
  return lastSeq;
}

function sortEntries() {
  entries.sort((a, b) => a.date.localeCompare(b.date) || a.seq - b.seq);
}

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openDb() {
  const req = indexedDB.open(DB_NAME, 2);
  req.onupgradeneeded = () => {
    const d = req.result;
    if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE, { keyPath: "id" });
    if (!d.objectStoreNames.contains(SETTINGS)) d.createObjectStore(SETTINGS); // v2: page title
  };
  return request(req);
}

function write(fn, storeName = STORE) {
  const tx = db.transaction(storeName, "readwrite");
  fn(tx.objectStore(storeName));
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

// One-time move of entries saved by the localStorage version.
async function migrateLegacy() {
  let legacy;
  try {
    legacy = JSON.parse(localStorage.getItem(LEGACY_KEY));
  } catch {
    legacy = null;
  }
  if (!Array.isArray(legacy) || legacy.length === 0) return;
  const base = nextSeq();
  await write((store) =>
    legacy.forEach((e, i) => store.put({ ...e, id: e.id || newId(), seq: base + i }))
  );
  lastSeq = base + legacy.length;
  localStorage.removeItem(LEGACY_KEY);
}

function dateString(d) {
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
}

// Sample entries for a first visit, dated around the current month.
function sampleEntries() {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth();
  const day = (month, d) => dateString(new Date(y, month, d));
  const rows = [
    [day(m, 1), "Initial balance", 0, 314159, "R"],
    [day(m, 12), "Utilities", 13806, 0, "F"],
    [day(m, 15), "Paycheck", 0, 161803, "F"],
    [day(m + 1, 0), "Paycheck", 0, 161803, "F"], // day 0 of next month = last day of this one
    [day(m + 1, 1), "Rent", 271828, 0, "F"],
  ];
  return rows.map(([date, description, debit, credit, status]) => ({
    id: newId(),
    seq: nextSeq(),
    date,
    description,
    debit,
    credit,
    status,
    notes: "",
  }));
}

// A database that has never been loaded gets the sample entries once. Clearing the register later does not bring
// them back, and a database that already holds entries is only marked as seen.
async function seedFirstVisit() {
  const seen = await request(db.transaction(SETTINGS).objectStore(SETTINGS).get("seeded"));
  if (seen) return;
  if (entries.length === 0) {
    const samples = sampleEntries();
    await write((store) => samples.forEach((e) => store.put(e)));
    entries = samples;
  }
  await write((store) => store.put(true, "seeded"), SETTINGS);
}

async function loadEntries() {
  db = await openDb();
  await migrateLegacy();
  entries = await request(db.transaction(STORE).objectStore(STORE).getAll());
  for (const e of entries) lastSeq = Math.max(lastSeq, e.seq || 0);
  await seedFirstVisit();
  const fixed = entries.filter((e) => e.status !== normalStatus(e.status));
  if (fixed.length) {
    for (const e of fixed) e.status = normalStatus(e.status);
    await write((store) => fixed.forEach((e) => store.put(e)));
  }
  sortEntries();
}

async function putEntry(entry) {
  await write((store) => store.put(entry));
  const i = entries.findIndex((e) => e.id === entry.id);
  if (i === -1) entries.push(entry);
  else entries[i] = entry;
  sortEntries();
}


// ── Page title ──────────────────────────────────────────────────────────────

let pageTitle = DEFAULT_TITLE;

function showTitle() {
  $("title-text").textContent = pageTitle;
  document.title = `${APP_NAME} - ${pageTitle}`;
}

async function loadTitle() {
  const saved = await request(db.transaction(SETTINGS).objectStore(SETTINGS).get("title"));
  if (typeof saved === "string" && saved) pageTitle = saved;
  showTitle();
}

function startTitleEdit() {
  const input = document.createElement("input");
  input.type = "text";
  input.id = "title-input";
  input.value = pageTitle;
  input.setAttribute("aria-label", "Page title");
  $("title-text").replaceWith(input);
  $("edit-title").hidden = true;
  input.focus();
  input.select();

  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const value = input.value.trim() || DEFAULT_TITLE;
    const span = document.createElement("span");
    span.id = "title-text";
    input.replaceWith(span);
    $("edit-title").hidden = false;
    if (save && value !== pageTitle) {
      pageTitle = value;
      await write((store) => store.put(value, "title"), SETTINGS);
    }
    showTitle();
  };
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") finish(true).catch(fail);
    if (ev.key === "Escape") finish(false).catch(fail);
  });
  input.addEventListener("blur", () => finish(true).catch(fail));
}

function toCents(value) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function centsToInput(cents) {
  return cents ? (cents / 100).toFixed(2) : "";
}

function formatCents(cents) {
  const sign = cents < 0 ? "-" : "";
  return sign + (Math.abs(cents) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function todayString() {
  // Local date, not UTC: toISOString would give tomorrow in the evening west of UTC.
  const now = new Date();
  return [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("-");
}

function cell(text, className) {
  const td = document.createElement("td");
  td.textContent = text;
  if (className) td.className = className;
  return td;
}

function inputCell(type, value, attrs = {}) {
  const td = document.createElement("td");
  const input = document.createElement("input");
  input.type = type;
  input.value = value;
  Object.assign(input, attrs);
  td.append(input);
  return td;
}

function statusCell(value) {
  const td = document.createElement("td");
  const select = document.createElement("select");
  for (const [v, name] of STATUSES) {
    const opt = new Option(v, v, false, v === value);
    opt.title = name;
    select.add(opt);
  }
  td.append(select);
  return td;
}

// Line icons, drawn in the button's text colour.
const ICONS = {
  save: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  cancel: '<path d="M6 6l12 12M18 6L6 18"/>',
  delete: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12M9 7V4h6v3"/>',
};

function setIcon(b, icon, label) {
  b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[icon]}</svg>`;
  b.className = `icon-btn ${icon}`;
  b.title = label;
  b.setAttribute("aria-label", label);
}

function button(icon, label, onClick) {
  const b = document.createElement("button");
  b.type = "button";
  setIcon(b, icon, label);
  b.addEventListener("click", (ev) => {
    ev.stopPropagation();
    onClick();
  });
  return b;
}

// ── Quick entry ─────────────────────────────────────────────────────────────

// Fill a datalist with the values of one field used two or more times: most used first, then most recent,
// spelled as last entered. Matching ignores case and surrounding space.
function fillSuggestions(listId, field) {
  const seen = new Map(); // key -> { text, count, last }
  entries.forEach((e, i) => {
    const text = (e[field] || "").trim();
    if (!text) return;
    const key = text.toLowerCase();
    const s = seen.get(key) ?? { text, count: 0, last: 0 };
    s.count += 1;
    if (i >= s.last) Object.assign(s, { text, last: i });
    seen.set(key, s);
  });
  const top = [...seen.values()]
    .filter((s) => s.count >= 2)
    .sort((a, b) => b.count - a.count || b.last - a.last)
    .slice(0, 50);
  $(listId).replaceChildren(...top.map((s) => new Option(s.text)));
}

function refreshSuggestions() {
  fillSuggestions("desc-list", "description");
  fillSuggestions("notes-list", "notes");
}

// Picking a known description fills the amount and notes from the latest entry with it, only where still empty.
function autofillFrom(desc, debit, credit, notes, excludeId = null) {
  const key = desc.value.trim().toLowerCase();
  if (!key) return;
  const last = entries.findLast((e) => e.id !== excludeId && e.description.trim().toLowerCase() === key);
  if (!last) return;
  if (!debit.value && !credit.value) {
    if (last.debit) debit.value = centsToInput(last.debit);
    else if (last.credit) credit.value = centsToInput(last.credit);
  }
  if (!notes.value && last.notes) notes.value = last.notes;
}

// Autofill on a pick from the suggestion list, or on leaving the field with a full known description typed.
function wireAutofill(desc, debit, credit, notes, excludeId = null) {
  const run = () => autofillFrom(desc, debit, credit, notes, excludeId);
  desc.addEventListener("input", (ev) => {
    if (ev.inputType === "insertReplacementText" || ev.inputType === undefined) run();
  });
  desc.addEventListener("change", run);
}

// An entry is a debit or a credit, never both: typing an amount in one clears the other.
function pairAmounts(debit, credit) {
  debit.addEventListener("input", () => {
    if (debit.value) credit.value = "";
  });
  credit.addEventListener("input", () => {
    if (credit.value) debit.value = "";
  });
}

function signClass(cents) {
  return cents < 0 ? "negative" : cents > 0 ? "positive" : "";
}

function setAmount(el, cents) {
  // Totals only: "$1,234.56", "-$349.45". Register cells stay bare numbers.
  el.textContent = (cents < 0 ? "-$" : "$") + formatCents(Math.abs(cents));
  el.classList.toggle("negative", cents < 0);
  el.classList.toggle("positive", cents > 0);
}

function render() {
  const tbody = $("entries");
  tbody.replaceChildren();
  const today = todayString();
  let balance = 0;
  let current = 0;

  for (const e of entries) {
    balance += e.credit - e.debit;
    if (e.date <= today) current = balance;

    const tr = document.createElement("tr");
    tr.dataset.id = e.id;
    if (e.date > today) tr.classList.add("future");
    else if (e.status === "F") tr.classList.add("due"); // dated today or earlier, not yet reconciled

    if (e.id === editingId) {
      tr.classList.add("editing");
      const actions = document.createElement("td");
      actions.className = "actions";
      actions.append(
        button("save", "Save", () => saveEdit(tr).catch(fail)),
        button("cancel", "Cancel", cancelEdit),
        button("delete", "Delete", () => deleteEntry(e).catch(fail))
      );
      const debitCell = inputCell("number", centsToInput(e.debit), { min: "0", step: "0.01", placeholder: "0.00" });
      const creditCell = inputCell("number", centsToInput(e.credit), { min: "0", step: "0.01", placeholder: "0.00" });
      pairAmounts(debitCell.firstChild, creditCell.firstChild);
      const descCell = inputCell("text", e.description);
      const notesCell = inputCell("text", e.notes);
      descCell.firstChild.setAttribute("list", "desc-list");
      notesCell.firstChild.setAttribute("list", "notes-list");
      descCell.firstChild.autocomplete = "off";
      notesCell.firstChild.autocomplete = "off";
      wireAutofill(descCell.firstChild, debitCell.firstChild, creditCell.firstChild, notesCell.firstChild, e.id);
      tr.append(
        inputCell("date", e.date),
        descCell,
        debitCell,
        creditCell,
        actions,
        statusCell(e.status),
        notesCell
      );
      tr.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") saveEdit(tr).catch(fail);
        if (ev.key === "Escape") cancelEdit();
      });
    } else {
      tr.title = "Double-click to edit";
      tr.append(
        cell(e.date),
        cell(e.description),
        cell(e.debit ? formatCents(e.debit) : "", "num"),
        cell(e.credit ? formatCents(e.credit) : "", "num"),
        cell(formatCents(balance), "num " + signClass(balance)),
        cell(e.status, "status"),
        cell(e.notes)
      );
      tr.addEventListener("mousedown", (ev) => {
        if (ev.button !== 0) return;
        selectRow(e.id, ev);
        // Dragging from here highlights every row between this one and the row under the pointer.
        drag = { anchor: e.id, base: ev.ctrlKey || ev.metaKey ? new Set(selectedIds) : null };
      });
      tr.addEventListener("mouseover", () => {
        if (drag) dragTo(e.id);
      });
      tr.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        // Right-click inside the highlight keeps it; anywhere else highlights just this row.
        if (!selectedIds.has(e.id)) selectRow(e.id);
        openRowMenu(selectedEntries(), ev.clientX, ev.clientY);
      });
      tr.addEventListener("dblclick", (ev) => startEdit(e.id, ev.target.closest("td")?.cellIndex));
    }
    tbody.append(tr);
  }

  setAmount($("current-balance"), current);
  setAmount($("future-balance"), balance);
  refreshSuggestions();

  const due = entries.filter((e) => e.date <= today && e.status === "F").length;
  const bar = $("status-text");
  bar.textContent = due
    ? `${due} unreconciled past transaction${due === 1 ? "" : "s"}`
    : "All past transactions reconciled";
  bar.classList.toggle("has-due", due > 0);

  for (const id of selectedIds) if (!entries.some((e) => e.id === id)) selectedIds.delete(id);
  if (!entries.some((e) => e.id === selectedId)) selectedId = null;
  if (!selectedId || !selectedIds.size) selectOnly(selectedId ?? defaultSelection(today));
  showSelection(false);

  const editing = tbody.querySelector("tr.editing");
  if (editing) {
    const field = editing.cells[editFocusCol]?.querySelector("input, select") ?? editing.querySelector("input");
    field.focus();
    if (field.type === "text" || field.type === "number") field.select();
  }
}

// The last entry dated today or earlier; with none, the first entry.
function defaultSelection(today) {
  let pick = null;
  for (const e of entries) if (e.date <= today) pick = e.id;
  return pick ?? entries[0]?.id ?? null;
}

// Highlighted rows. selectedId is the cursor (arrows move it, Enter edits it); anchorId is where a Shift range starts.
let selectedIds = new Set();
let anchorId = null;

function selectOnly(id) {
  selectedId = id;
  anchorId = id;
  selectedIds = new Set(id ? [id] : []);
}

function selectRange(toId) {
  const a = entries.findIndex((e) => e.id === anchorId);
  const b = entries.findIndex((e) => e.id === toId);
  if (a === -1 || b === -1) return selectOnly(toId);
  const [lo, hi] = a < b ? [a, b] : [b, a];
  selectedIds = new Set(entries.slice(lo, hi + 1).map((e) => e.id));
  selectedId = toId;
}

function showSelection(scroll) {
  for (const tr of $("entries").rows) {
    tr.classList.toggle("selected", selectedIds.has(tr.dataset.id));
    if (scroll && tr.dataset.id === selectedId) tr.scrollIntoView({ block: "nearest" });
  }
}

// Click: just this row. Ctrl/Cmd-click: add or remove it. Shift-click: every row from the anchor to it.
function selectRow(id, ev = {}) {
  if (ev.shiftKey && anchorId) {
    selectRange(id);
  } else if (ev.ctrlKey || ev.metaKey) {
    if (selectedIds.has(id) && selectedIds.size > 1) selectedIds.delete(id);
    else selectedIds.add(id);
    selectedId = id;
    anchorId = id;
  } else {
    selectOnly(id);
  }
  showSelection(false);
}

// Arrows move the highlight; Shift+arrows extend it from the anchor.
function moveSelection(step, extend = false) {
  const i = entries.findIndex((e) => e.id === selectedId);
  const next = entries[Math.min(entries.length - 1, Math.max(0, i + step))];
  if (!next) return;
  if (extend) selectRange(next.id);
  else selectOnly(next.id);
  showSelection(true);
}

// Click-and-drag highlighting; Ctrl/Cmd-drag adds the dragged rows to what was already highlighted.
let drag = null;

function dragTo(id) {
  const a = entries.findIndex((e) => e.id === drag.anchor);
  const b = entries.findIndex((e) => e.id === id);
  if (a === -1 || b === -1) return;
  const [lo, hi] = a < b ? [a, b] : [b, a];
  const range = entries.slice(lo, hi + 1).map((e) => e.id);
  selectedIds = new Set([...(drag.base ?? []), ...range]);
  selectedId = id;
  anchorId = drag.anchor;
  showSelection(false);
}

document.addEventListener("mouseup", () => {
  drag = null;
});

function selectedEntries() {
  return entries.filter((e) => selectedIds.has(e.id));
}

function readRow(inputs) {
  return {
    date: inputs.date.value,
    description: inputs.desc.value.trim(),
    debit: toCents(inputs.debit.value),
    credit: toCents(inputs.credit.value),
    status: normalStatus(inputs.status.value),
    notes: inputs.notes.value.trim(),
  };
}

function validate(entry, inputs) {
  if (!entry.date) {
    inputs.date.focus();
    return false;
  }
  if (!entry.description) {
    inputs.desc.focus();
    return false;
  }
  if (entry.debit && entry.credit) {
    inputs.credit.focus();
    return false;
  }
  return true;
}

async function addEntry() {
  const inputs = {
    date: $("in-date"),
    desc: $("in-desc"),
    debit: $("in-debit"),
    credit: $("in-credit"),
    status: $("in-status"),
    notes: $("in-notes"),
  };
  const entry = readRow(inputs);
  if (!validate(entry, inputs)) return;

  const id = newId();
  await putEntry({ id, seq: nextSeq(), ...entry });
  selectOnly(id);
  resetNewEntry(false);
  inputs.desc.focus();
  render();
}

// Empty the new-entry row; the date goes back to today only when asked (Add keeps it for the next entry).
function resetNewEntry(resetDate = true) {
  if (resetDate) $("in-date").value = todayString();
  for (const id of ["in-desc", "in-debit", "in-credit", "in-notes"]) $(id).value = "";
  $("in-status").value = DEFAULT_STATUS;
}

// col: the column double-clicked, so its field gets the cursor (Balance has no field: falls back to Date).
let editFocusCol = 0;
function startEdit(id, col = 0) {
  editingId = id;
  selectOnly(id);
  editFocusCol = col;
  render();
}

function cancelEdit() {
  editingId = null;
  render();
}

async function saveEdit(tr) {
  const [date, desc, debit, credit, , status, notes] = [...tr.cells].map((td) =>
    td.querySelector("input, select")
  );
  const inputs = { date, desc, debit, credit, status, notes };
  const updated = readRow(inputs);
  if (!validate(updated, inputs)) return;

  const old = entries.find((e) => e.id === tr.dataset.id);
  if (old) await putEntry({ id: old.id, seq: old.seq, ...updated });
  editingId = null;
  render();
}

async function deleteEntries(list) {
  if (!list.length) return;
  const question =
    list.length === 1
      ? `Delete "${list[0].description}" on ${list[0].date}?`
      : `Delete these ${list.length} transactions?`;
  if (!confirm(question)) return;
  const ids = new Set(list.map((e) => e.id));
  await write((store) => ids.forEach((id) => store.delete(id)));
  entries = entries.filter((e) => !ids.has(e.id));
  editingId = null;
  render();
}

function deleteEntry(entry) {
  return deleteEntries([entry]);
}

async function setStatus(list, status) {
  const changed = list.filter((e) => e.status !== status).map((e) => ({ ...e, status }));
  await write((store) => changed.forEach((e) => store.put(e)));
  for (const e of changed) entries[entries.findIndex((x) => x.id === e.id)] = e;
  render();
}

// Copy an entry into the new-entry row: today's date and status F, not saved until Add.
function duplicateEntry(entry) {
  $("in-date").value = todayString();
  $("in-desc").value = entry.description;
  $("in-debit").value = centsToInput(entry.debit);
  $("in-credit").value = centsToInput(entry.credit);
  $("in-status").value = DEFAULT_STATUS;
  $("in-notes").value = entry.notes;
  $("in-desc").focus();
  $("in-desc").select();
}

// ── Right-click menu on a row ───────────────────────────────────────────────

function closeRowMenu() {
  $("row-menu").hidden = true;
}

// list: the highlighted entries the menu acts on. Duplicate works on one row only and is greyed out for several.
function openRowMenu(list, x, y) {
  const menu = $("row-menu");
  const item = (label, action, extra = "") => {
    const li = document.createElement("li");
    li.className = "item " + extra;
    li.textContent = label;
    li.setAttribute("role", "menuitem");
    if (extra.includes("disabled")) li.setAttribute("aria-disabled", "true");
    li.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (extra.includes("disabled")) return;
      closeRowMenu();
      action();
    });
    return li;
  };
  const all = (status) => list.every((e) => e.status === status);
  const many = list.length > 1;
  const divider = () => {
    const li = document.createElement("li");
    li.className = "divider";
    li.setAttribute("role", "separator");
    return li;
  };

  const markAs = document.createElement("li");
  markAs.className = "item has-sub";
  markAs.textContent = "Mark as";
  markAs.setAttribute("role", "menuitem");
  markAs.setAttribute("aria-haspopup", "true");
  const sub = document.createElement("ul");
  sub.className = "submenu";
  sub.setAttribute("role", "menu");
  sub.append(
    item("Reconciled", () => setStatus(list, "R").catch(fail), all("R") ? "current" : ""),
    item("Follow Up", () => setStatus(list, "F").catch(fail), all("F") ? "current" : "")
  );
  markAs.append(sub);

  menu.replaceChildren(
    item("Duplicate", () => duplicateEntry(list[0]), many ? "disabled" : ""),
    divider(),
    item(many ? `Delete ${list.length} transactions` : "Delete", () => deleteEntries(list).catch(fail), "danger"),
    divider(),
    markAs
  );

  // Keep the menu, and its flyout, inside the window.
  menu.hidden = false;
  const w = menu.offsetWidth;
  const h = menu.offsetHeight;
  menu.style.left = Math.min(x, innerWidth - w - 4) + "px";
  menu.style.top = Math.min(y, innerHeight - h - 4) + "px";
  menu.classList.toggle("flip", x + w * 2 > innerWidth);
}

document.addEventListener("click", closeRowMenu);
document.addEventListener("contextmenu", (ev) => {
  if (!ev.target.closest("#entries tr:not(.editing)")) closeRowMenu();
});
window.addEventListener("blur", closeRowMenu);
window.addEventListener("resize", closeRowMenu);

function fail(err) {
  console.error(err);
  alert("Vanilla Register could not reach browser storage: " + (err && err.message ? err.message : err));
}

// Arrow keys move the highlight and Enter edits it, unless the keys are going to a field.
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && !$("row-menu").hidden) {
    closeRowMenu();
    return;
  }
  if (editingId || ev.target.closest("input, select, textarea, button")) return;
  if (ev.key === "ArrowDown") moveSelection(1, ev.shiftKey);
  else if (ev.key === "ArrowUp") moveSelection(-1, ev.shiftKey);
  else if (ev.key === "Enter" && selectedId) startEdit(selectedId);
  else return;
  ev.preventDefault();
});

setIcon($("add"), "save", "Add");
// A click inside the menu that is not on an action (Mark as, a divider) leaves it open.
$("row-menu").addEventListener("click", (ev) => ev.stopPropagation());
setIcon($("reset"), "cancel", "Clear");
$("reset").addEventListener("click", () => resetNewEntry());
pairAmounts($("in-debit"), $("in-credit"));
wireAutofill($("in-desc"), $("in-debit"), $("in-credit"), $("in-notes"));
document.querySelector(".scroll").addEventListener("scroll", closeRowMenu);
$("add").addEventListener("click", () => addEntry().catch(fail));
$("new-entry").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") addEntry().catch(fail);
});
$("in-date").value = todayString();

// Ask the browser not to clear this data under storage pressure.
if (navigator.storage && navigator.storage.persist) navigator.storage.persist();

$("edit-title").addEventListener("click", startTitleEdit);

loadEntries()
  .then(loadTitle)
  .then(() => {
    render();
    // Open with the highlighted entry as near the middle of the register as it can go.
    $("entries").querySelector("tr.selected")?.scrollIntoView({ block: "center" });
  }, fail);
