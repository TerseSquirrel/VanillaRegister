// Vanilla Register: entries live in localStorage, amounts are stored in cents.
const STORAGE_KEY = "vanilla-register.entries";

const $ = (id) => document.getElementById(id);

function loadEntries() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY)) || [];
  } catch {
    return [];
  }
}

function saveEntries(entries) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
}

function toCents(value) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function formatCents(cents) {
  const sign = cents < 0 ? "-" : "";
  return sign + (Math.abs(cents) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function cell(text, className) {
  const td = document.createElement("td");
  td.textContent = text;
  if (className) td.className = className;
  return td;
}

function render() {
  const tbody = $("entries");
  tbody.replaceChildren();
  let balance = 0;

  for (const e of loadEntries()) {
    balance += e.credit - e.debit;
    const tr = document.createElement("tr");
    tr.append(
      cell(e.date),
      cell(e.description),
      cell(e.debit ? formatCents(e.debit) : "", "num"),
      cell(e.credit ? formatCents(e.credit) : "", "num"),
      cell(formatCents(balance), balance < 0 ? "num negative" : "num"),
      cell(e.status, "status"),
      cell(e.notes)
    );
    tbody.append(tr);
  }
}

function addEntry() {
  const date = $("in-date").value;
  const description = $("in-desc").value.trim();
  const debit = toCents($("in-debit").value);
  const credit = toCents($("in-credit").value);

  if (!date || !description) {
    (date ? $("in-desc") : $("in-date")).focus();
    return;
  }

  const entries = loadEntries();
  entries.push({
    date,
    description,
    debit,
    credit,
    status: $("in-status").value,
    notes: $("in-notes").value.trim(),
  });
  // Keep the register in date order; entries on the same date keep the order they were added.
  entries.sort((a, b) => a.date.localeCompare(b.date));
  saveEntries(entries);

  for (const id of ["in-desc", "in-debit", "in-credit", "in-notes"]) $(id).value = "";
  $("in-status").value = "";
  $("in-desc").focus();
  render();
}

$("add").addEventListener("click", addEntry);
$("new-entry").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") addEntry();
});
// Local date, not UTC: valueAsDate would show tomorrow in the evening west of UTC.
const now = new Date();
$("in-date").value = [
  now.getFullYear(),
  String(now.getMonth() + 1).padStart(2, "0"),
  String(now.getDate()).padStart(2, "0"),
].join("-");

render();
