// Vanilla Register: entries live in localStorage, amounts are stored in cents.
const STORAGE_KEY = "vanilla-register.entries";

const $ = (id) => document.getElementById(id);

let editingId = null;

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function loadEntries() {
  let entries;
  try {
    entries = JSON.parse(localStorage.getItem(STORAGE_KEY)) || [];
  } catch {
    entries = [];
  }
  // Entries saved before edit/delete existed have no id.
  let changed = false;
  for (const e of entries) {
    if (!e.id) {
      e.id = newId();
      changed = true;
    }
  }
  if (changed) saveEntries(entries);
  return entries;
}

function saveEntries(entries) {
  // Keep the register in date order; same-date entries keep their order.
  entries.sort((a, b) => a.date.localeCompare(b.date));
  localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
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
  for (const v of ["", "C", "R"]) select.add(new Option(v, v, false, v === value));
  td.append(select);
  return td;
}

function button(label, onClick) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  b.addEventListener("click", (ev) => {
    ev.stopPropagation();
    onClick();
  });
  return b;
}

function setAmount(el, cents) {
  el.textContent = formatCents(cents);
  el.classList.toggle("negative", cents < 0);
}

function render() {
  const tbody = $("entries");
  tbody.replaceChildren();
  const today = todayString();
  let balance = 0;
  let current = 0;

  for (const e of loadEntries()) {
    balance += e.credit - e.debit;
    if (e.date <= today) current = balance;

    const tr = document.createElement("tr");
    tr.dataset.id = e.id;

    if (e.id === editingId) {
      tr.className = "editing";
      const actions = document.createElement("td");
      actions.className = "actions";
      actions.append(
        button("Save", () => saveEdit(tr)),
        button("Cancel", cancelEdit),
        button("Delete", () => deleteEntry(e))
      );
      tr.append(
        inputCell("date", e.date),
        inputCell("text", e.description),
        inputCell("number", centsToInput(e.debit), { min: "0", step: "0.01", placeholder: "0.00" }),
        inputCell("number", centsToInput(e.credit), { min: "0", step: "0.01", placeholder: "0.00" }),
        actions,
        statusCell(e.status),
        inputCell("text", e.notes)
      );
      tr.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") saveEdit(tr);
        if (ev.key === "Escape") cancelEdit();
      });
    } else {
      tr.title = "Click to edit";
      tr.append(
        cell(e.date),
        cell(e.description),
        cell(e.debit ? formatCents(e.debit) : "", "num"),
        cell(e.credit ? formatCents(e.credit) : "", "num"),
        cell(formatCents(balance), balance < 0 ? "num negative" : "num"),
        cell(e.status, "status"),
        cell(e.notes)
      );
      tr.addEventListener("click", () => startEdit(e.id));
    }
    tbody.append(tr);
  }

  setAmount($("current-balance"), current);
  setAmount($("future-balance"), balance);

  const editRow = tbody.querySelector("tr.editing input");
  if (editRow) editRow.focus();
}

function readRow(inputs) {
  return {
    date: inputs.date.value,
    description: inputs.desc.value.trim(),
    debit: toCents(inputs.debit.value),
    credit: toCents(inputs.credit.value),
    status: inputs.status.value,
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
  return true;
}

function addEntry() {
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

  const entries = loadEntries();
  entries.push({ id: newId(), ...entry });
  saveEntries(entries);

  for (const key of ["desc", "debit", "credit", "notes", "status"]) inputs[key].value = "";
  inputs.desc.focus();
  render();
}

function startEdit(id) {
  editingId = id;
  render();
}

function cancelEdit() {
  editingId = null;
  render();
}

function saveEdit(tr) {
  const [date, desc, debit, credit, , status, notes] = [...tr.cells].map((td) =>
    td.querySelector("input, select")
  );
  const inputs = { date, desc, debit, credit, status, notes };
  const updated = readRow(inputs);
  if (!validate(updated, inputs)) return;

  const entries = loadEntries();
  const i = entries.findIndex((e) => e.id === tr.dataset.id);
  if (i !== -1) entries[i] = { id: entries[i].id, ...updated };
  saveEntries(entries);
  editingId = null;
  render();
}

function deleteEntry(entry) {
  if (!confirm(`Delete "${entry.description}" on ${entry.date}?`)) return;
  saveEntries(loadEntries().filter((e) => e.id !== entry.id));
  editingId = null;
  render();
}

$("add").addEventListener("click", addEntry);
$("new-entry").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") addEntry();
});
$("in-date").value = todayString();

render();
