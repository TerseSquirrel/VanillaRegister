// Vanilla Register: entries live in IndexedDB, amounts are stored in cents.
const DB_NAME = "vanilla-register";
const STORE = "entries";
const SETTINGS = "settings";
const CHECKPOINTS = "checkpoints";
const LEGACY_KEY = "vanilla-register.entries"; // localStorage, before IndexedDB
const APP_NAME = "Vanilla Register";
const APP_VERSION = "0.1.0";
const DEFAULT_TITLE = "Checking";

// Every entry is Future (F) until it is Reconciled (R); blank is not allowed.
const STATUSES = [
  ["R", "Reconciled"],
  ["F", "Future"],
];
const DEFAULT_STATUS = "F";

// The payee was called "description" before; records saved then are renamed as they load or import.
function withPayee(rec) {
  if (!rec || !("description" in rec)) return rec;
  const { description, ...rest } = rec;
  return { ...rest, payee: rec.payee ?? description };
}

function snapshotWithPayees(cp) {
  const recs = Object.values(cp.snapshot ?? {});
  if (!recs.some((r) => r && "description" in r)) return cp;
  return { ...cp, snapshot: Object.fromEntries(Object.entries(cp.snapshot).map(([id, r]) => [id, withPayee(r)])) };
}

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
  const req = indexedDB.open(DB_NAME, 3);
  req.onupgradeneeded = () => {
    const d = req.result;
    if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE, { keyPath: "id" });
    if (!d.objectStoreNames.contains(SETTINGS)) d.createObjectStore(SETTINGS); // v2: page title
    if (!d.objectStoreNames.contains(CHECKPOINTS)) {
      // v3: one record per checkpoint, so a save writes only the checkpoint that changed.
      const cps = d.createObjectStore(CHECKPOINTS, { keyPath: "id" });
      const settings = req.transaction.objectStore(SETTINGS);
      const old = settings.get("checkpoints");
      old.onsuccess = () => {
        if (Array.isArray(old.result)) old.result.forEach((cp) => cps.put(cp));
        settings.delete("checkpoints");
      };
    }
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
    legacy.forEach((e, i) => store.put({ ...withPayee(e), id: e.id || newId(), seq: base + i }))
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
  return rows.map(([date, payee, debit, credit, status]) => ({
    id: newId(),
    seq: nextSeq(),
    date,
    payee,
    debit,
    credit,
    status,
    category: "",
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
  const loaded = entries;
  entries = entries.map((e) => {
    const fixed = withPayee(e);
    return fixed.status === normalStatus(fixed.status) ? fixed : { ...fixed, status: normalStatus(fixed.status) };
  });
  const fixed = entries.filter((e, i) => e !== loaded[i]);
  if (fixed.length) await write((store) => fixed.forEach((e) => store.put(e)));
  sortEntries();
}

async function putEntry(entry) {
  await write((store) => store.put(entry));
  const i = entries.findIndex((e) => e.id === entry.id);
  if (i === -1) entries.push(entry);
  else entries[i] = entry;
  sortEntries();
}


// ── Import and export ───────────────────────────────────────────────────────

// A backup is one JSON file holding everything the register keeps: title, entries and checkpoints.
const BACKUP_FORMAT = 2; // 2: "payee"; format 1 called it "description" and still imports

function exportRegister() {
  const backup = {
    app: APP_NAME,
    format: BACKUP_FORMAT,
    version: APP_VERSION,
    exported: new Date().toISOString(),
    title: pageTitle,
    entries,
    checkpoints,
  };
  const slug = pageTitle.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "register";
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" }));
  link.download = `vanilla-register-${slug}-${todayString()}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  flashStatus(`Exported ${entries.length} transaction${entries.length === 1 ? "" : "s"}`);
}

// Check a parsed backup and return it cleaned up, or throw an Error that says what is wrong.
function readBackup(data) {
  const bad = (why) => {
    throw new Error(why);
  };
  if (!data || typeof data !== "object" || data.app !== APP_NAME) bad("This is not a Vanilla Register backup.");
  if (data.format !== 1 && data.format !== BACKUP_FORMAT)
    bad(`This backup is format ${data.format}; this version reads formats 1 to ${BACKUP_FORMAT}.`);
  if (!Array.isArray(data.entries)) bad("The backup has no list of transactions.");
  const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
  const isCents = (n) => Number.isInteger(n) && n >= 0;
  const ids = new Set();
  const list = data.entries.map((e, i) => {
    const where = `Transaction ${i + 1}`;
    if (!e || typeof e.id !== "string" || !e.id) bad(`${where} has no id.`);
    if (ids.has(e.id)) bad(`${where} repeats the id ${e.id}.`);
    ids.add(e.id);
    if (!isDate(e.date)) bad(`${where} has no valid date.`);
    if (!Number.isFinite(e.seq)) bad(`${where} has no order number (seq).`);
    if (!isCents(e.debit) || !isCents(e.credit)) bad(`${where} has an amount that is not whole cents.`);
    return {
      id: e.id,
      seq: e.seq,
      date: e.date,
      payee: String(e.payee ?? e.description ?? ""),
      debit: e.debit,
      credit: e.credit,
      status: normalStatus(e.status),
      category: String(e.category ?? ""),
      notes: String(e.notes ?? ""),
    };
  });
  const cps = data.checkpoints ?? [];
  if (!Array.isArray(cps)) bad("The backup's checkpoints are not a list.");
  const checkpointList = cps.map((cp, i) => {
    if (!cp || typeof cp.id !== "string" || !isDate(cp.date) || !Number.isFinite(cp.seq) || typeof cp.snapshot !== "object" || !cp.snapshot)
      bad(`Checkpoint ${i + 1} is not complete.`);
    return snapshotWithPayees(cp);
  });
  const title = typeof data.title === "string" && data.title.trim() ? data.title.trim() : DEFAULT_TITLE;
  return { title, entries: list, checkpoints: checkpointList, exported: data.exported };
}

// Replace everything in the register with a backup, in one transaction: it all lands or none of it does.
async function importRegister(file) {
  let backup;
  try {
    backup = readBackup(JSON.parse(await file.text()));
  } catch (err) {
    alert(`Could not import ${file.name}: ${err instanceof SyntaxError ? "it is not valid JSON." : err.message}`);
    return;
  }
  const when = backup.exported ? ` from ${String(backup.exported).slice(0, 10)}` : "";
  const ok = confirm(
    `Replace this register with the backup "${backup.title}"${when}?\n\n` +
      `It has ${backup.entries.length} transaction${backup.entries.length === 1 ? "" : "s"} and ${backup.checkpoints.length} checkpoint${backup.checkpoints.length === 1 ? "" : "s"}. ` +
      `The ${entries.length} transactions here now will be removed. Export first if you want to keep them.`
  );
  if (!ok) return;
  const tx = db.transaction([STORE, CHECKPOINTS, SETTINGS], "readwrite");
  tx.objectStore(STORE).clear();
  tx.objectStore(CHECKPOINTS).clear();
  backup.entries.forEach((e) => tx.objectStore(STORE).put(e));
  backup.checkpoints.forEach((cp) => tx.objectStore(CHECKPOINTS).put(cp));
  tx.objectStore(SETTINGS).put(backup.title, "title");
  tx.objectStore(SETTINGS).put(true, "seeded");
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
  entries = backup.entries;
  lastSeq = Math.max(0, ...entries.map((e) => e.seq));
  sortEntries();
  checkpoints = backup.checkpoints;
  sortCheckpoints();
  await trimToSpans();
  pageTitle = backup.title;
  showTitle();
  selectedId = null;
  selectedIds = new Set();
  render();
  flashStatus(`Imported ${entries.length} transaction${entries.length === 1 ? "" : "s"}`);
}

// ── Page title ──────────────────────────────────────────────────────────────

let pageTitle = DEFAULT_TITLE;
// Optional columns, switched from the settings menu. Each choice is saved under its key in the settings store.
const OPTIONAL_COLUMNS = {
  showCategories: { item: "menu-categories", hiddenClass: "hide-categories", initial: true },
  showNotes: { item: "menu-notes", hiddenClass: "hide-notes", initial: true },
};
let showCategories = OPTIONAL_COLUMNS.showCategories.initial;
let showNotes = OPTIONAL_COLUMNS.showNotes.initial;

function showColumns() {
  const on = { showCategories, showNotes };
  for (const [key, col] of Object.entries(OPTIONAL_COLUMNS)) {
    document.body.classList.toggle(col.hiddenClass, !on[key]);
    $(col.item).classList.toggle("current", on[key]);
    $(col.item).setAttribute("aria-checked", String(on[key]));
  }
  sizeNotes();
}

// Payee and Notes share what the fixed-width columns leave: equally while Category shows. With Category
// hidden, the room it gave up goes 2:1 to Payee and Notes; with Notes hidden, Payee takes it all.
// CSS cannot say this (a fixed-layout table ignores widths that mix % and rem), so Notes gets a width here.
function sizeNotes() {
  const notes = document.querySelector("#register th.notes");
  notes.style.width = "";
  if (showCategories || !showNotes) return;
  const category = document.querySelector("#register th.category");
  const payee = document.querySelector("#register th.payee");
  // The width Category takes when shown: its CSS width plus padding and border.
  const style = getComputedStyle(category);
  const freed = parseFloat(style.width) + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + parseFloat(style.borderRightWidth);
  const shared = payee.offsetWidth + notes.offsetWidth; // both auto now, so this is all the room left
  const notesCol = (shared - freed) / 2 + freed / 3;
  const pad = notes.offsetWidth - parseFloat(getComputedStyle(notes).width);
  notes.style.width = Math.round(notesCol - pad) + "px";
}

window.addEventListener("resize", sizeNotes);

async function toggleColumn(key) {
  const value = key === "showNotes" ? (showNotes = !showNotes) : (showCategories = !showCategories);
  render(); // checkpoint rows span the columns showing
  showColumns();
  await write((store) => store.put(value, key), SETTINGS);
}

function showTitle() {
  $("title-text").textContent = pageTitle;
  document.title = `${APP_NAME} - ${pageTitle}`;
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
  // A solid gear: eight blunt, rounded teeth round a ring with a hole.
  settings:
    '<g class="solid">' +
    [0, 45, 90, 135, 180, 225, 270, 315]
      .map((a) => `<rect x="9.6" y="1" width="4.8" height="5" rx="1.2" transform="rotate(${a} 12 12)"/>`)
      .join("") +
    '<path fill-rule="evenodd" d="M12 4a8 8 0 1 0 0 16a8 8 0 1 0 0-16zM12 8.6a3.4 3.4 0 1 1 0 6.8a3.4 3.4 0 1 1 0-6.8z"/></g>',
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
function fillSuggestions(listId, field, minCount = 2) {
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
    .filter((s) => s.count >= minCount)
    .sort((a, b) => b.count - a.count || b.last - a.last)
    .slice(0, 50);
  $(listId).replaceChildren(...top.map((s) => new Option(s.text)));
}

function refreshSuggestions() {
  fillSuggestions("payee-list", "payee");
  fillSuggestions("notes-list", "notes");
  fillSuggestions("category-list", "category", 1);
}

// Picking a known payee fills the amount, notes and category from the latest entry with it, only where still empty.
function autofillFrom(payee, debit, credit, notes, category, excludeId = null) {
  const key = payee.value.trim().toLowerCase();
  if (!key) return;
  const last = entries.findLast((e) => e.id !== excludeId && e.payee.trim().toLowerCase() === key);
  if (!last) return;
  if (!debit.value && !credit.value) {
    if (last.debit) debit.value = centsToInput(last.debit);
    else if (last.credit) credit.value = centsToInput(last.credit);
  }
  if (!notes.value && last.notes) notes.value = last.notes;
  if (!category.value && last.category) category.value = last.category;
}

// Autofill on a pick from the suggestion list, or on leaving the field with a full known payee typed.
function wireAutofill(payee, debit, credit, notes, category, excludeId = null) {
  const run = () => autofillFrom(payee, debit, credit, notes, category, excludeId);
  payee.addEventListener("input", (ev) => {
    if (ev.inputType === "insertReplacementText" || ev.inputType === undefined) run();
  });
  payee.addEventListener("change", run);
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

  const reports = checkpoints.map((cp) => checkpointReport(cp));
  const changedIds = new Set(reports.flatMap((r) => r.changedIds));
  // A checkpoint's divider goes after the last row it covers; one that covers none goes first.
  const dividersAfter = new Map(); // entry index (-1 = before the first row) -> reports
  for (const r of reports) {
    const at = r.lastIndex;
    dividersAfter.set(at, [...(dividersAfter.get(at) ?? []), r]);
  }
  for (const r of dividersAfter.get(-1) ?? []) tbody.append(checkpointRow(r));

  entries.forEach((e, index) => {
    balance += e.credit - e.debit;
    if (e.date <= today) current = balance;

    const tr = document.createElement("tr");
    tr.dataset.id = e.id;
    if (index % 2) tr.classList.add("alt"); // stripes by entry, so a checkpoint divider does not shift them
    if (changedIds.has(e.id)) tr.classList.add("cp-changed");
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
      const payeeCell = inputCell("text", e.payee);
      const notesCell = inputCell("text", e.notes);
      notesCell.className = "notes";
      const categoryCell = inputCell("text", e.category ?? "", { placeholder: "Category" });
      categoryCell.className = "category";
      categoryCell.firstChild.setAttribute("list", "category-list");
      categoryCell.firstChild.autocomplete = "off";
      payeeCell.firstChild.setAttribute("list", "payee-list");
      notesCell.firstChild.setAttribute("list", "notes-list");
      payeeCell.firstChild.autocomplete = "off";
      notesCell.firstChild.autocomplete = "off";
      wireAutofill(payeeCell.firstChild, debitCell.firstChild, creditCell.firstChild, notesCell.firstChild, categoryCell.firstChild, e.id);
      tr.append(
        inputCell("date", e.date),
        payeeCell,
        categoryCell,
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
        cell(e.payee),
        cell(e.category ?? "", "category"),
        cell(e.debit ? formatCents(e.debit) : "", "num"),
        cell(e.credit ? formatCents(e.credit) : "", "num"),
        cell(formatCents(balance), "num " + signClass(balance)),
        cell(e.status, "status"),
        cell(e.notes, "notes")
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
    for (const r of dividersAfter.get(index) ?? []) tbody.append(checkpointRow(r));
  });

  setAmount($("current-balance"), current);
  setAmount($("future-balance"), balance);
  sizeNotes(); // the rows may have brought in a scrollbar, narrowing the table
  refreshSuggestions();

  const due = entries.filter((e) => e.date <= today && e.status === "F").length;
  const bar = $("status-text");
  bar.textContent = due
    ? `${due} unreconciled past transaction${due === 1 ? "" : "s"}`
    : "All past transactions reconciled";
  bar.classList.toggle("has-due", due > 0);
  const drifted = reports.filter((r) => r.changes.length);
  const cpBar = $("status-checkpoint");
  cpBar.textContent = drifted.length
    ? `Checkpoint ${drifted[0].cp.date} has ${drifted[0].changes.length} change${drifted[0].changes.length === 1 ? "" : "s"}` +
      (drifted[0].off ? `, off by ${signedDollars(drifted[0].off)}` : "") +
      (drifted.length > 1 ? ` (+${drifted.length - 1} more)` : "")
    : "";
  cpBar.hidden = !drifted.length;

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

// ── Copy to clipboard ───────────────────────────────────────────────────────

// Category and Notes are copied only while their columns are shown.
function copyColumns() {
  return [
    "Date",
    "Payee",
    ...(showCategories ? ["Category"] : []),
    "Debit",
    "Credit",
    "Balance",
    "Status",
    ...(showNotes ? ["Notes"] : []),
  ];
}

function copyValues(r, amount) {
  return [
    r.date,
    r.payee,
    ...(showCategories ? [r.category ?? ""] : []),
    r.debit ? amount(r.debit) : "",
    r.credit ? amount(r.credit) : "",
    amount(r.balance),
    r.status,
    ...(showNotes ? [r.notes ?? ""] : []),
  ];
}

// The rows, in register order, with the running balance each one shows.
function copyRows(list) {
  const ids = new Set(list.map((e) => e.id));
  const rows = [];
  let balance = 0;
  for (const e of entries) {
    balance += e.credit - e.debit;
    if (ids.has(e.id)) rows.push({ ...e, balance });
  }
  return rows;
}

// Text: aligned columns to read or paste into a note. CSV: a header row and plain numbers, for a spreadsheet.
function formatCopy(rows, format, header) {
  if (format === "csv") {
    const plain = (cents) => (cents / 100).toFixed(2);
    const field = (v) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const lines = rows.map((r) => copyValues(r, plain).map((v) => field(String(v))).join(","));
    return [...(header ? [copyColumns().join(",")] : []), ...lines].join("\r\n") + "\r\n";
  }
  const table = [
    ...(header ? [copyColumns()] : []),
    ...rows.map((r) => copyValues(r, formatCents)),
  ];
  const first = showCategories ? 3 : 2;
  const right = new Set([first, first + 1, first + 2]); // amounts line up on the right
  const widths = copyColumns().map((_, c) => Math.max(...table.map((row) => row[c].length)));
  return (
    table
      .map((row) =>
        row
          .map((v, c) => (right.has(c) ? v.padStart(widths[c]) : v.padEnd(widths[c])))
          .join("  ")
          .trimEnd()
      )
      .join("\n") + "\n"
  );
}

async function copyEntries(list, format, header = false) {
  const rows = copyRows(list);
  const text = formatCopy(rows, format, header);
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
  } else {
    // Plain http on a LAN address has no Clipboard API; the old copy command still works there.
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  }
  flashStatus(`Copied ${rows.length} row${rows.length === 1 ? "" : "s"} as ${format === "csv" ? "CSV" : "text"}${header ? " with header" : ""}`);
}

let flashTimer = null;
function flashStatus(message) {
  const note = $("status-note");
  note.textContent = message;
  note.hidden = false;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => (note.hidden = true), 2000);
}

// ── Reorder within a date ───────────────────────────────────────────────────

// The entry next to this one (step -1 above, +1 below) when it shares the date; otherwise null.
function sameDateNeighbor(entry, step) {
  const i = entries.indexOf(entry);
  const n = entries[i + step];
  return n && n.date === entry.date ? n : null;
}

// Swap places with the neighbour on the same date by swapping their seq.
async function moveEntry(entry, step) {
  const other = sameDateNeighbor(entry, step);
  if (!other) return;
  const crossing = checkpoints.filter((cp) => covers(cp, entry) !== covers(cp, other));
  if (crossing.length && !confirmCheckpoint(crossing, "This move")) return;
  const a = { ...entry, seq: other.seq };
  const b = { ...other, seq: entry.seq };
  await write((store) => {
    store.put(a);
    store.put(b);
  });
  entries = entries.map((e) => (e.id === a.id ? a : e.id === b.id ? b : e));
  sortEntries();
  render();
}

// ── Checkpoints ─────────────────────────────────────────────────────────────
// A checkpoint records the register as it stood, up to and including one row: that row's place in register
// order (date, then order added), the balance there, and the date and amounts of every row it covers. Anything
// that later changes those rows is listed under the checkpoint, so a stray back-dated entry is easy to find.

// Each checkpoint snapshots only its own span: the entries after the previous checkpoint, up to and
// including itself. Every entry is stored once, so storage grows with entries, not entries × checkpoints.
// The balance a checkpoint vouches for is the sum of its span and every span before it.
let checkpoints = []; // sorted: [{ id, date, seq, span: true, snapshot: { [entryId]: { date, seq, payee, debit, credit } }, created }]

function covers(cp, e) {
  return e.date < cp.date || (e.date === cp.date && e.seq <= cp.seq);
}

// A snapshot record as it stood; records from before seq was kept count as covered on their date.
function coversRecord(cp, rec) {
  return rec.date < cp.date || (rec.date === cp.date && (rec.seq ?? -Infinity) <= cp.seq);
}

function previousCheckpoint(cp) {
  const before = checkpoints.filter((x) => x !== cp && covers(cp, x) && !(x.date === cp.date && x.seq === cp.seq));
  return before[before.length - 1] ?? null;
}

function inSpan(cp, e, prev = previousCheckpoint(cp)) {
  return covers(cp, e) && !(prev && covers(prev, e));
}

function snapshotOf(list) {
  const snap = {};
  for (const e of list) snap[e.id] = { date: e.date, seq: e.seq, payee: e.payee, debit: e.debit, credit: e.credit };
  return snap;
}

function snapshotSum(snap) {
  return Object.values(snap).reduce((s, x) => s + x.credit - x.debit, 0);
}

// The running balance the register had at this checkpoint when its spans were last accepted.
function acceptedBalance(cp) {
  return checkpoints.filter((x) => covers(cp, x)).reduce((s, x) => s + snapshotSum(x.snapshot), 0);
}

// Checkpoints saved before spans held the whole history: keep only each one's own span.
async function trimToSpans() {
  if (checkpoints.every((cp) => cp.span)) return;
  const trimmed = checkpoints.map((cp, i) => {
    const prev = checkpoints[i - 1];
    const snapshot = {};
    for (const [id, rec] of Object.entries(cp.snapshot)) {
      const now = entries.find((e) => e.id === id);
      const full = { ...rec, seq: rec.seq ?? (now && now.date === rec.date ? now.seq : undefined) };
      const earlier = prev && (full.seq === undefined ? id in prev.snapshot || rec.date < prev.date : coversRecord(prev, full));
      if (!earlier) snapshot[id] = full;
    }
    const { balance, ...rest } = cp;
    return { ...rest, span: true, snapshot };
  });
  await write((store) => trimmed.forEach((cp) => store.put(cp)), CHECKPOINTS);
  checkpoints = trimmed;
}

function sumOf(list) {
  return list.reduce((s, e) => s + e.credit - e.debit, 0);
}

function dollars(cents) {
  return (cents < 0 ? "-$" : "$") + formatCents(Math.abs(cents));
}

function signedDollars(cents) {
  return (cents < 0 ? "-$" : "+$") + formatCents(Math.abs(cents));
}

function amountText(x) {
  return x.debit ? "-" + formatCents(x.debit) : "+" + formatCents(x.credit);
}

function sortCheckpoints() {
  checkpoints.sort((a, b) => a.date.localeCompare(b.date) || a.seq - b.seq);
}

async function loadSettings() {
  const store = db.transaction(SETTINGS).objectStore(SETTINGS);
  const [title, cats, notes, cps] = await Promise.all([
    request(store.get("title")),
    request(store.get("showCategories")),
    request(store.get("showNotes")),
    request(db.transaction(CHECKPOINTS).objectStore(CHECKPOINTS).getAll()),
  ]);
  if (typeof title === "string" && title) pageTitle = title;
  showCategories = typeof cats === "boolean" ? cats : OPTIONAL_COLUMNS.showCategories.initial;
  showNotes = typeof notes === "boolean" ? notes : OPTIONAL_COLUMNS.showNotes.initial;
  showColumns();
  checkpoints = cps.map(snapshotWithPayees);
  const renamed = checkpoints.filter((cp, i) => cp !== cps[i]);
  if (renamed.length) await write((store) => renamed.forEach((cp) => store.put(cp)), CHECKPOINTS);
  sortCheckpoints();
  await trimToSpans();
  showTitle();
}

async function addCheckpoint(entry) {
  const at = { date: entry.date, seq: entry.seq };
  const replaced = checkpoints.filter((cp) => cp.date === at.date && cp.seq === at.seq);
  const others = checkpoints.filter((x) => !replaced.includes(x));
  const prev = others.filter((x) => covers(at, x)).pop() ?? null;
  const next = others.find((x) => !covers(at, x)) ?? null;
  const list = entries.filter((e) => covers(at, e) && !(prev && covers(prev, e)));
  const cp = { id: newId(), date: at.date, seq: at.seq, span: true, snapshot: snapshotOf(list), created: Date.now() };

  // A checkpoint set inside the next one's span takes over the front of that span, accepting it as it stands now.
  let nextUpdated = null;
  if (next) {
    const listIds = new Set(list.map((e) => e.id));
    const taken = {};
    const kept = {};
    for (const [id, rec] of Object.entries(next.snapshot)) {
      const now = entries.find((e) => e.id === id);
      (now ? listIds.has(id) : coversRecord(at, rec)) ? (taken[id] = rec) : (kept[id] = rec);
    }
    const accepted =
      list.filter((e) => !taken[e.id] || taken[e.id].date !== e.date || taken[e.id].debit !== e.debit || taken[e.id].credit !== e.credit).length +
      Object.keys(taken).filter((id) => !listIds.has(id)).length;
    if (accepted && !confirm(
      `A checkpoint here accepts ${accepted} change${accepted === 1 ? "" : "s"} now listed under the checkpoint at ${next.date}. Go ahead?`
    )) return;
    nextUpdated = { ...next, snapshot: kept };
  }

  await write((store) => {
    replaced.forEach((old) => store.delete(old.id));
    store.put(cp);
    if (nextUpdated) store.put(nextUpdated);
  }, CHECKPOINTS);
  checkpoints = others.map((x) => (x === next ? nextUpdated : x));
  checkpoints.push(cp);
  sortCheckpoints();
  render();
}

// Accept the register as it now stands up to this checkpoint.
async function acceptCheckpoint(cp) {
  const prev = previousCheckpoint(cp);
  const list = entries.filter((e) => inSpan(cp, e, prev));
  Object.assign(cp, { snapshot: snapshotOf(list), created: Date.now() });
  await write((store) => store.put(cp), CHECKPOINTS);
  render();
}

async function removeCheckpoint(cp) {
  if (!confirm(`Remove the checkpoint at ${cp.date}?`)) return;
  // Its span joins the next checkpoint's, so nothing that checkpoint vouched for is lost.
  const next = checkpoints[checkpoints.indexOf(cp) + 1];
  const merged = next && { ...next, snapshot: { ...cp.snapshot, ...next.snapshot } };
  await write((store) => {
    store.delete(cp.id);
    if (merged) store.put(merged);
  }, CHECKPOINTS);
  checkpoints = checkpoints.filter((x) => x.id !== cp.id).map((x) => (x === next ? merged : x));
  render();
}

// What changed in a checkpoint's span since it was accepted: rows added, changed (date or amount), moved out,
// or deleted. Changes in earlier spans show there, and here only as the total being off.
function checkpointReport(cp) {
  const prev = previousCheckpoint(cp);
  const inside = entries.filter((e) => inSpan(cp, e, prev));
  const changes = [];
  const changedIds = [];
  for (const e of inside) {
    const was = cp.snapshot[e.id];
    if (!was) {
      changes.push(`Added: ${e.date} ${e.payee} ${amountText(e)}`);
      changedIds.push(e.id);
    } else if (was.date !== e.date || was.debit !== e.debit || was.credit !== e.credit) {
      const parts = [];
      if (was.date !== e.date) parts.push(`date ${was.date} → ${e.date}`);
      if (was.debit !== e.debit || was.credit !== e.credit) parts.push(`amount ${amountText(was)} → ${amountText(e)}`);
      changes.push(`Changed: ${e.payee}, ${parts.join(", ")}`);
      changedIds.push(e.id);
    }
  }
  const insideIds = new Set(inside.map((e) => e.id));
  for (const [id, was] of Object.entries(cp.snapshot)) {
    if (insideIds.has(id)) continue;
    const now = entries.find((e) => e.id === id);
    changes.push(
      now
        ? `Moved out: ${was.payee} ${amountText(was)}, date ${was.date} → ${now.date}`
        : `Deleted: ${was.date} ${was.payee} ${amountText(was)}`
    );
  }
  const covered = entries.filter((e) => covers(cp, e));
  const lastIndex = covered.length ? entries.indexOf(covered[covered.length - 1]) : -1;
  const balance = acceptedBalance(cp);
  return { cp, changes, changedIds, balance, off: sumOf(covered) - balance, lastIndex };
}

function checkpointRow(r) {
  const tr = document.createElement("tr");
  tr.className = "checkpoint" + (r.changes.length || r.off ? " drift" : "");
  const td = document.createElement("td");
  // Span only the columns showing: a span past them adds a phantom column that takes room from Payee.
  td.colSpan = 6 + showCategories + showNotes;
  const line = document.createElement("div");
  line.className = "cp-line";
  const label = document.createElement("span");
  label.className = "cp-label";
  label.textContent = r.changes.length
    ? `⚠ Checkpoint ${r.cp.date}: was ${dollars(r.balance)}` +
      (r.off ? `, now off by ${signedDollars(r.off)}` : ", same total") +
      ` · ${r.changes.length} change${r.changes.length === 1 ? "" : "s"}`
    : r.off
    ? `⚠ Checkpoint ${r.cp.date}: was ${dollars(r.balance)}, now off by ${signedDollars(r.off)} from an earlier checkpoint's changes`
    : `✓ Checkpoint ${r.cp.date} · ${dollars(r.balance)}`;
  const actions = document.createElement("span");
  actions.className = "cp-actions";
  if (r.changes.length) {
    const accept = button("save", "Accept these changes", () => acceptCheckpoint(r.cp).catch(fail));
    actions.append(accept);
  }
  actions.append(button("cancel", "Remove checkpoint", () => removeCheckpoint(r.cp).catch(fail)));
  line.append(label, actions);
  td.append(line);
  if (r.changes.length) {
    const list = document.createElement("ul");
    list.className = "cp-changes";
    for (const c of r.changes) {
      const li = document.createElement("li");
      li.textContent = c;
      list.append(li);
    }
    td.append(list);
  }
  tr.append(td);
  return tr;
}

// The checkpoints an edit would reach into: any that cover the entry as it was or as it would be.
function checkpointsTouched(...versions) {
  return checkpoints.filter((cp) => versions.some((v) => v && covers(cp, v)));
}

function confirmCheckpoint(touched, what) {
  if (!touched.length) return true;
  const cp = touched[0];
  return confirm(
    `${what} is on or before the checkpoint at ${cp.date} (${dollars(acceptedBalance(cp))}). ` +
      "The checkpoint will list it as a change. Go ahead?"
  );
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
    payee: inputs.payee.value.trim(),
    debit: toCents(inputs.debit.value),
    credit: toCents(inputs.credit.value),
    status: normalStatus(inputs.status.value),
    category: inputs.category.value.trim(),
    notes: inputs.notes.value.trim(),
  };
}

function validate(entry, inputs) {
  if (!entry.date) {
    inputs.date.focus();
    return false;
  }
  if (!entry.payee) {
    inputs.payee.focus();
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
    payee: $("in-payee"),
    category: $("in-category"),
    debit: $("in-debit"),
    credit: $("in-credit"),
    status: $("in-status"),
    notes: $("in-notes"),
  };
  const entry = readRow(inputs);
  if (!validate(entry, inputs)) return;
  // A new entry goes after every entry on its date, so it lands under a checkpoint only if dated before it.
  if (!confirmCheckpoint(checkpointsTouched({ date: entry.date, seq: Infinity }), "This new entry")) return;

  const id = newId();
  await putEntry({ id, seq: nextSeq(), ...entry });
  selectOnly(id);
  resetNewEntry(false);
  inputs.payee.focus();
  render();
}

// Empty the new-entry row; the date goes back to today only when asked (Add keeps it for the next entry).
function resetNewEntry(resetDate = true) {
  if (resetDate) $("in-date").value = todayString();
  for (const id of ["in-payee", "in-category", "in-debit", "in-credit", "in-notes"]) $(id).value = "";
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
  const [date, payee, category, debit, credit, , status, notes] = [...tr.cells].map((td) =>
    td.querySelector("input, select")
  );
  const inputs = { date, payee, category, debit, credit, status, notes };
  const updated = readRow(inputs);
  if (!validate(updated, inputs)) return;

  const old = entries.find((e) => e.id === tr.dataset.id);
  if (!old) return;
  const moneyChanged = old.date !== updated.date || old.debit !== updated.debit || old.credit !== updated.credit;
  if (moneyChanged && !confirmCheckpoint(checkpointsTouched(old, { date: updated.date, seq: old.seq }), "This change"))
    return;
  await putEntry({ id: old.id, seq: old.seq, ...updated });
  editingId = null;
  render();
}

async function deleteEntries(list) {
  if (!list.length) return;
  const touched = checkpointsTouched(...list);
  const question =
    (list.length === 1
      ? `Delete "${list[0].payee}" on ${list[0].date}?`
      : `Delete these ${list.length} transactions?`) +
    (touched.length
      ? `\n\n${list.length === 1 ? "It is" : "Some are"} on or before the checkpoint at ` +
        `${touched[0].date}, which will list ${list.length === 1 ? "it" : "them"} as deleted.`
      : "");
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
  $("in-payee").value = entry.payee;
  $("in-debit").value = centsToInput(entry.debit);
  $("in-credit").value = centsToInput(entry.credit);
  $("in-status").value = DEFAULT_STATUS;
  $("in-notes").value = entry.notes;
  $("in-category").value = entry.category ?? "";
  $("in-payee").focus();
  $("in-payee").select();
}

// ── Right-click menu on a row ───────────────────────────────────────────────

function closeRowMenu() {
  $("row-menu").hidden = true;
  $("settings-menu").hidden = true;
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

  // A menu item that opens a flyout of further items.
  const flyout = (label, items) => {
    const li = document.createElement("li");
    li.className = "item has-sub";
    li.textContent = label;
    li.setAttribute("role", "menuitem");
    li.setAttribute("aria-haspopup", "true");
    const sub = document.createElement("ul");
    sub.className = "submenu";
    sub.setAttribute("role", "menu");
    sub.append(...items);
    li.append(sub);
    return li;
  };

  const markAs = flyout("Mark as", [
    item("Reconciled", () => setStatus(list, "R").catch(fail), all("R") ? "current" : ""),
    item("Follow Up", () => setStatus(list, "F").catch(fail), all("F") ? "current" : ""),
  ]);

  const copy = flyout(many ? `Copy ${list.length} rows as` : "Copy as", [
    item("Text", () => copyEntries(list, "text").catch(fail)),
    item("Text (w/Header)", () => copyEntries(list, "text", true).catch(fail)),
    item("CSV", () => copyEntries(list, "csv").catch(fail)),
    item("CSV (w/Header)", () => copyEntries(list, "csv", true).catch(fail)),
  ]);

  menu.replaceChildren(
    copy,
    item("Duplicate", () => duplicateEntry(list[0]), many ? "disabled" : ""),
    item("Move up", () => moveEntry(list[0], -1).catch(fail), many || !sameDateNeighbor(list[0], -1) ? "disabled" : ""),
    item("Move down", () => moveEntry(list[0], 1).catch(fail), many || !sameDateNeighbor(list[0], 1) ? "disabled" : ""),
    divider(),
    item(many ? `Delete ${list.length} transactions` : "Delete", () => deleteEntries(list).catch(fail), "danger"),
    divider(),
    item("Checkpoint here", () => addCheckpoint(list[0]).catch(fail), many ? "disabled" : ""),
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
  if (ev.key === "Escape" && !($("row-menu").hidden && $("settings-menu").hidden)) {
    closeRowMenu();
    return;
  }
  if (editingId || ev.target.closest("input, select, textarea, button")) return;
  const sel = entries.find((e) => e.id === selectedId);
  if (ev.altKey && (ev.key === "ArrowUp" || ev.key === "ArrowDown")) {
    if (sel && selectedIds.size === 1) moveEntry(sel, ev.key === "ArrowUp" ? -1 : 1).catch(fail);
  } else if (ev.key === "ArrowDown") moveSelection(1, ev.shiftKey);
  else if (ev.key === "ArrowUp") moveSelection(-1, ev.shiftKey);
  else if (ev.key === "Enter" && selectedId) startEdit(selectedId);
  else return;
  ev.preventDefault();
});

setIcon($("add"), "save", "Add");

// ── Settings ────────────────────────────────────────────────────────────────

setIcon($("settings"), "settings", "Settings");
$("settings").addEventListener("click", (ev) => {
  ev.stopPropagation();
  const menu = $("settings-menu");
  const open = menu.hidden;
  closeRowMenu();
  if (!open) return;
  menu.hidden = false;
  const r = $("settings").getBoundingClientRect();
  menu.style.left = Math.min(r.left, innerWidth - menu.offsetWidth - 4) + "px";
  menu.style.top = r.bottom + 4 + "px";
});
$("settings-menu").addEventListener("click", (ev) => ev.stopPropagation());
$("menu-export").addEventListener("click", () => {
  closeRowMenu();
  exportRegister();
});
$("menu-import").addEventListener("click", () => {
  closeRowMenu();
  $("import-file").value = "";
  $("import-file").click();
});
$("import-file").addEventListener("change", () => {
  const file = $("import-file").files[0];
  if (file) importRegister(file).catch(fail);
});
for (const [key, col] of Object.entries(OPTIONAL_COLUMNS)) {
  $(col.item).addEventListener("click", () => {
    closeRowMenu();
    toggleColumn(key).catch(fail);
  });
}
$("menu-about").addEventListener("click", () => {
  closeRowMenu();
  $("about-version").textContent = APP_VERSION;
  $("about").showModal();
});
// A click on the backdrop, outside the box, closes it.
$("about").addEventListener("click", (ev) => {
  if (ev.target === $("about")) $("about").close();
});
// A click inside the menu that is not on an action (Mark as, a divider) leaves it open.
$("row-menu").addEventListener("click", (ev) => ev.stopPropagation());
setIcon($("reset"), "cancel", "Clear");
$("reset").addEventListener("click", () => resetNewEntry());
pairAmounts($("in-debit"), $("in-credit"));
wireAutofill($("in-payee"), $("in-debit"), $("in-credit"), $("in-notes"), $("in-category"));
document.querySelector(".scroll").addEventListener("scroll", closeRowMenu);
$("add").addEventListener("click", () => addEntry().catch(fail));
$("new-entry").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") addEntry().catch(fail);
});
$("in-date").value = todayString();

// The date fields hide their calendar icon to fit the Date column, so a click opens the picker.
document.addEventListener("click", (ev) => {
  const input = ev.target.closest?.('td input[type="date"]');
  if (input && input.showPicker) {
    try {
      input.showPicker();
    } catch {
      // Not allowed here (no user gesture, or cross-origin frame); typing the date still works.
    }
  }
});

// Ask the browser not to clear this data under storage pressure.
if (navigator.storage && navigator.storage.persist) navigator.storage.persist();

$("edit-title").addEventListener("click", startTitleEdit);

loadEntries()
  .then(loadSettings)
  .then(() => {
    render();
    // Open with the highlighted entry as near the middle of the register as it can go.
    $("entries").querySelector("tr.selected")?.scrollIntoView({ block: "center" });
  }, fail);
