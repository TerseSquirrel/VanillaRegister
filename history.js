// Vanilla Register: the transaction history, under the settings menu.
//
// After every change saved in this browser, the register as it now stands is compared with how it stood after the
// last one, and what changed is written down: one record per thing someone did (an entry added or edited, three
// entries reconciled together, an account renamed, an import). The records sync with everything else, so a change
// made on the phone is listed on the computer too. Changes that arrive from Drive or from another tab are not
// written down again here: the browser that made them did that. Records older than HISTORY_DAYS are dropped.
//
// A record: { id, at, type, account, accountName, text, lines, entry }. type is added, edited, deleted, status or
// other; account and accountName are the account it happened in (null for an import); lines are the details;
// entry is the entry it is about, when there is one to open.

const HISTORY_TYPES = [
  ["added", "Added"],
  ["edited", "Edited"],
  ["deleted", "Deleted"],
  ["status", "Status"],
  ["other", "Other"],
];
const DAY_MS = 24 * 3600 * 1000;

function historyCutoff(now = Date.now()) {
  return now - HISTORY_DAYS * DAY_MS;
}

let historyBase = null; // the register as last compared: { accounts, entries, checkpoints }, each a Map by id
let historyQueue = Promise.resolve(); // comparisons run one at a time, in the order the changes were saved
let historyFilter = { type: "", account: "" };

async function historySnapshot() {
  const tx = db.transaction([ACCOUNTS, CHECKPOINTS]);
  const [list, cps, all] = await Promise.all([
    request(tx.objectStore(ACCOUNTS).getAll()),
    request(tx.objectStore(CHECKPOINTS).getAll()),
    allEntries(), // app.js keeps every entry in memory
  ]);
  const byId = (rows) => new Map(rows.map((r) => [r.id, r]));
  // Sorted by id, as a read from storage returns them, so the history's records come out in the same order.
  const entries = new Map([...all].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
  return { accounts: byId(list), entries, checkpoints: byId(cps) };
}

// The records each saved change touched, so a comparison reads and compares only those, not the whole register
// (a full read and compare of 10,000 entries took most of a second after every edit). Every write to the stores
// goes through put, delete or clear; clear (a replacing import or sync) means compare everything.
const HISTORY_KINDS = { [ACCOUNTS]: "accounts", [STORE]: "entries", [CHECKPOINTS]: "checkpoints" };
const txTouches = new WeakMap(); // IDBTransaction -> touches
let pendingTouches = noTouches(); // touches of transactions that finished since the last comparison

function noTouches() {
  return { all: false, accounts: new Set(), entries: new Set(), checkpoints: new Set() };
}

function touched(store, id) {
  const kind = HISTORY_KINDS[store.name];
  if (!kind) return;
  let t = txTouches.get(store.transaction);
  if (!t) {
    t = noTouches();
    txTouches.set(store.transaction, t);
    // Registered before app.js sets oncomplete, so the touches are pending when historyChanged runs.
    store.transaction.addEventListener("complete", () => {
      pendingTouches.all ||= t.all;
      for (const k of ["accounts", "entries", "checkpoints"]) t[k].forEach((x) => pendingTouches[k].add(x));
    });
  }
  if (id === undefined) t.all = true;
  else t[kind].add(id);
}

{
  const proto = IDBObjectStore.prototype;
  const { put, delete: del, clear } = proto;
  proto.put = function (value, key) {
    touched(this, key ?? value?.id);
    return put.apply(this, arguments);
  };
  proto.delete = function (key) {
    touched(this, typeof key === "string" ? key : undefined);
    return del.apply(this, arguments);
  };
  proto.clear = function () {
    touched(this);
    return clear.apply(this, arguments);
  };
}

function takeTouches() {
  const t = pendingTouches;
  pendingTouches = noTouches();
  return t;
}

// The register as it now stands: the last one compared with the touched records read again, or all of it read
// when there is nothing to start from or everything may have changed.
async function historySnapshotAfter(base, touches) {
  if (!base || touches.all) return historySnapshot();
  const now = { accounts: new Map(base.accounts), entries: new Map(base.entries), checkpoints: new Map(base.checkpoints) };
  const tx = db.transaction([ACCOUNTS, STORE, CHECKPOINTS]);
  const reads = [];
  for (const [name, kind] of Object.entries(HISTORY_KINDS))
    for (const id of touches[kind])
      reads.push(
        request(tx.objectStore(name).get(id)).then((r) => {
          if (r) now[kind].set(id, r);
          else now[kind].delete(id);
        })
      );
  await Promise.all(reads);
  return now;
}

function queueHistory(step) {
  historyQueue = historyQueue.then(step).catch((err) => console.error(err));
  return historyQueue;
}

// Called by app.js as each change in this browser is saved.
function historyChanged() {
  const label = historyLabel;
  historyLabel = undefined;
  const remote = typeof applyingRemote !== "undefined" && applyingRemote; // sync.js writing what came from Drive
  const touches = takeTouches();
  queueHistory(async () => {
    const now = await historySnapshotAfter(historyBase, touches);
    const rows = historyBase && !remote && label !== false ? describeChanges(historyBase, now, label, touches) : [];
    historyBase = now;
    if (rows.length) await write((store) => rows.forEach((r) => store.put(r)), HISTORY);
    if ($("history").open) await renderHistory();
  });
}

// Another tab saved something, and wrote down its own history: take the register as it now stands.
channel?.addEventListener("message", () =>
  queueHistory(async () => {
    takeTouches(); // whatever was pending is in the full read
    historyBase = await historySnapshot();
    if ($("history").open) await renderHistory();
  })
);

async function startHistory() {
  const cutoff = historyCutoff();
  const old = (await request(db.transaction(HISTORY).objectStore(HISTORY).getAll())).filter((r) => r.at < cutoff);
  if (old.length) await write((store) => old.forEach((r) => store.delete(r.id)), HISTORY, true);
  await queueHistory(async () => {
    takeTouches();
    historyBase = await historySnapshot();
  });
}

// ── What changed ────────────────────────────────────────────────────────────

const STATUS_NAME = Object.fromEntries(STATUSES);
const ENTRY_FIELDS = ["date", "payee", "category", "debit", "credit", "status", "notes", "account"];

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function payeeOf(e) {
  return e.payee || "(no payee)";
}

function entryLine(e) {
  return `${historyDate(e.date)} · ${payeeOf(e)} · ${amountText(e)}`;
}

// One record per thing done. label: a text that stands for the whole change (an import). touches: the ids that
// may have changed, when known; only those are compared.
function describeChanges(before, after, label, touches = null) {
  const at = Date.now();
  const rows = [];
  const accountOf = (id) => after.accounts.get(id) ?? before.accounts.get(id) ?? null;
  const add = (type, accountId, text, more = {}) => {
    const acct = accountId ? accountOf(accountId) : null;
    rows.push({ id: newId(), at, type, account: acct?.id ?? null, accountName: acct?.name ?? "", text, lines: [], ...more });
  };
  const diff = (k) => {
    const [b, a] = [before[k], after[k]];
    // Only the touched ids can differ. Sorted as a full read returns them (by id), so the records come out the same.
    const only = touches && !touches.all ? [...touches[k]].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)) : null;
    const values = (m) => (only ? only.map((id) => m.get(id)).filter(Boolean) : [...m.values()]);
    return {
      added: values(a).filter((r) => !b.has(r.id)),
      removed: values(b).filter((r) => !a.has(r.id)),
      changed: values(a).filter((r) => b.has(r.id) && canonRecord(r) !== canonRecord(b.get(r.id))),
    };
  };
  const ac = diff("accounts");
  const en = diff("entries");
  const cp = diff("checkpoints");
  if (!ac.added.length && !ac.removed.length && !ac.changed.length && !en.added.length && !en.removed.length && !en.changed.length && !cp.added.length && !cp.removed.length && !cp.changed.length)
    return rows;
  if (label) {
    add("other", null, label);
    return rows;
  }

  // Accounts.
  const goneAccounts = new Set(ac.removed.map((a) => a.id));
  const renamed = new Set();
  for (const a of ac.added) add("other", a.id, `Added the account ${a.name}`);
  for (const a of ac.removed) {
    const n = [...before.entries.values()].filter((e) => e.account === a.id).length;
    add("deleted", a.id, `Deleted the account ${a.name}`, { lines: [`With ${plural(n, "transaction")}`] });
  }
  for (const a of ac.changed) {
    const was = before.accounts.get(a.id);
    if (was.name !== a.name) {
      renamed.add(a.id);
      add("other", a.id, `Renamed the account "${was.name}" to "${a.name}"`);
    }
    if (!!was.archived !== !!a.archived) add("other", a.id, `${a.archived ? "Archived" : "Unarchived"} the account ${a.name}`);
  }

  // Entries. A transfer and its twin in the other account are one change: the first one seen speaks for both.
  const done = new Set();
  const twinOf = (e) => e.transfer ?? before.entries.get(e.id)?.transfer;
  const take = (e) => {
    if (done.has(e.id)) return false;
    done.add(e.id);
    const twin = twinOf(e);
    if (twin) done.add(twin);
    return true;
  };
  // A transfer reads the same from either side: its amount, and which way the money went.
  const name = (id) => accountOf(id)?.name ?? "another account";
  const what = (e) => (e.transfer ? `a transfer of ${formatCents(e.debit || e.credit)}` : `${payeeOf(e)} ${amountText(e)}`);
  const transferNote = (e) => (e.transfer ? [`${name(e.debit ? e.account : e.transferAccount)} → ${name(e.debit ? e.transferAccount : e.account)}`] : []);
  const statusGroups = new Map();
  const moveGroups = new Map();
  for (const e of en.changed) {
    const was = before.entries.get(e.id);
    const fields = ENTRY_FIELDS.filter((f) => (was[f] ?? "") !== (e[f] ?? ""));
    if (!fields.length) continue; // only its place among same-date entries, or its transfer link, changed
    if (fields.length === 1 && fields[0] === "payee" && renamed.has(e.transferAccount)) continue; // the renamed account's twin
    if (!take(e)) continue;
    if (fields.includes("account")) {
      const key = `${was.account}>${e.account}`;
      moveGroups.set(key, [...(moveGroups.get(key) ?? []), e]);
      continue;
    }
    if (fields.length === 1 && fields[0] === "status") {
      const key = `${e.account}>${e.status}`;
      statusGroups.set(key, [...(statusGroups.get(key) ?? []), e]);
      continue;
    }
    const lines = [];
    if (fields.includes("date")) lines.push(`Date ${historyDate(was.date)} → ${historyDate(e.date)}`);
    if (fields.includes("payee")) lines.push(`Payee "${payeeOf(was)}" → "${payeeOf(e)}"`);
    if (fields.includes("debit") || fields.includes("credit")) lines.push(`Amount ${amountText(was)} → ${amountText(e)}`);
    if (fields.includes("category")) lines.push(`Category "${was.category || "none"}" → "${e.category || "none"}"`);
    if (fields.includes("status")) lines.push(`Status ${STATUS_NAME[was.status] ?? was.status} → ${STATUS_NAME[e.status] ?? e.status}`);
    if (fields.includes("notes")) lines.push(e.notes ? `Notes "${e.notes}"` : "Notes cleared");
    add("edited", e.account, `Edited ${payeeOf(e)}`, { lines, entry: e.id });
  }
  for (const list of statusGroups.values()) {
    const name = STATUS_NAME[list[0].status] ?? list[0].status;
    if (list.length === 1) add("status", list[0].account, `Marked ${payeeOf(list[0])} ${name}`, { lines: [entryLine(list[0])], entry: list[0].id });
    else add("status", list[0].account, `Marked ${plural(list.length, "transaction")} ${name}`, { lines: list.map(entryLine) });
  }
  for (const list of moveGroups.values()) {
    const to = accountOf(list[0].account)?.name ?? "another account";
    const from = before.entries.get(list[0].id).account;
    add("other", from, `Moved ${list.length === 1 ? payeeOf(list[0]) : plural(list.length, "transaction")} to ${to}`, {
      lines: list.map(entryLine),
      entry: list.length === 1 ? list[0].id : undefined,
    });
  }
  for (const e of en.added) {
    if (!take(e)) continue;
    add("added", e.account, `Added ${what(e)}`, { lines: [historyDate(e.date), ...transferNote(e)], entry: e.id });
  }
  const deleted = new Map();
  for (const e of en.removed) {
    if (goneAccounts.has(e.account) || !take(e)) continue;
    deleted.set(e.account, [...(deleted.get(e.account) ?? []), e]);
  }
  for (const list of deleted.values()) {
    if (list.length === 1) add("deleted", list[0].account, `Deleted ${what(list[0])}`, { lines: [historyDate(list[0].date), ...transferNote(list[0])] });
    else add("deleted", list[0].account, `Deleted ${plural(list.length, "transaction")}`, { lines: list.map(entryLine) });
  }

  // Checkpoints. Setting one can also take over part of the next one; that is part of setting it.
  for (const c of cp.added) add("other", c.account, `Set a checkpoint at ${historyDate(c.date)}`);
  for (const c of cp.removed) if (!goneAccounts.has(c.account)) add("other", c.account, `Removed the checkpoint at ${historyDate(c.date)}`);
  if (!cp.added.length && !cp.removed.length)
    for (const c of cp.changed) if (c.created !== before.checkpoints.get(c.id).created) add("other", c.account, `Accepted the checkpoint at ${historyDate(c.date)}`);
  return rows;
}

// A record as text with its keys sorted, so the same record compares equal however it was built.
function canonRecord(value) {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v
  );
}

function historyDate(iso) {
  const [y, m, d] = String(iso).split("-").map(Number);
  if (!y || !m || !d) return String(iso);
  const date = new Date(y, m - 1, d);
  const opts = { month: "short", day: "numeric" };
  if (y !== new Date().getFullYear()) opts.year = "numeric";
  return date.toLocaleDateString(undefined, opts);
}

// ── The page ────────────────────────────────────────────────────────────────

function dayHeading(t) {
  const d = new Date(t);
  const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((start(new Date()) - start(d)) / DAY_MS);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

const el = (tag, cls, text) => {
  const x = document.createElement(tag);
  if (cls) x.className = cls;
  if (text != null) x.textContent = text;
  return x;
};

async function renderHistory() {
  const cutoff = historyCutoff();
  const all = (await request(db.transaction(HISTORY).objectStore(HISTORY).getAll()))
    .filter((r) => r.at >= cutoff)
    .sort((a, b) => b.at - a.at);
  $("history-span").textContent = `Last ${HISTORY_DAYS} days`;

  // Accounts that appear in the history, by their name now (or as they were called, if deleted).
  const names = new Map();
  for (const r of all) if (r.account && !names.has(r.account)) names.set(r.account, accounts.find((a) => a.id === r.account)?.name ?? r.accountName);
  if (historyFilter.account && !names.has(historyFilter.account)) historyFilter.account = "";
  const select = $("history-account");
  select.replaceChildren(new Option("All accounts", ""), ...[...names].sort((a, b) => a[1].localeCompare(b[1])).map(([id, name]) => new Option(name, id)));
  select.value = historyFilter.account;
  select.hidden = names.size < 2;

  const inAccount = all.filter((r) => !historyFilter.account || r.account === historyFilter.account);
  const chips = $("history-chips");
  chips.replaceChildren();
  const chip = (type, label, n) => {
    const b = el("button", "chip", `${label} ${n}`);
    b.type = "button";
    b.dataset.type = type;
    b.setAttribute("aria-pressed", String(historyFilter.type === type));
    b.addEventListener("click", () => {
      historyFilter.type = historyFilter.type === type && type ? "" : type;
      renderHistory().catch(fail);
    });
    chips.append(b);
  };
  chip("", "All", inAccount.length);
  for (const [type, label] of HISTORY_TYPES) {
    const n = inAccount.filter((r) => r.type === type).length;
    if (n || historyFilter.type === type) chip(type, label, n);
  }

  const shown = inAccount.filter((r) => !historyFilter.type || r.type === historyFilter.type);
  const list = $("history-list");
  list.replaceChildren();
  if (!shown.length) {
    list.append(el("p", "history-empty", all.length ? "No changes of this kind." : `No changes in the last ${HISTORY_DAYS} days.`));
    return;
  }
  let day = null;
  let ul = null;
  for (const r of shown) {
    const heading = dayHeading(r.at);
    if (heading !== day) {
      day = heading;
      list.append(el("h3", "history-day", heading));
      ul = el("ul", "history-rows");
      list.append(ul);
    }
    const li = el("li", "history-row");
    li.dataset.type = r.type;
    const time = el("time", "history-time", new Date(r.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
    time.dateTime = new Date(r.at).toISOString();
    const body = el("div", "history-body");
    body.append(el("p", "history-text", r.text));
    const where = r.account ? accounts.find((a) => a.id === r.account)?.name ?? r.accountName : "";
    if (where) body.append(el("p", "history-where", where));
    if (r.lines?.length) {
      const lines = el("ul", "history-lines");
      for (const line of r.lines) lines.append(el("li", null, line));
      body.append(lines);
    }
    li.append(time, el("span", "history-mark"), body);
    // A row about an entry that still exists opens it in its account.
    const target = r.entry && (entries.find((e) => e.id === r.entry) ?? otherEntries.find((e) => e.id === r.entry));
    if (target) {
      li.classList.add("opens");
      li.tabIndex = 0;
      li.setAttribute("role", "button");
      const go = () => showHistoryEntry(target.id, target.account).catch(fail);
      li.addEventListener("click", go);
      li.addEventListener("keydown", (ev) => (ev.key === "Enter" || ev.key === " ") && (ev.preventDefault(), go()));
    }
    ul.append(li);
  }
}

async function showHistoryEntry(id, accountId) {
  $("history").close();
  if (account?.id !== accountId) await openAccount(accountId);
  selectOnly(id);
  render();
  revealEntry(selectedId, "center");
}

$("menu-history").addEventListener("click", () => {
  closeRowMenu();
  historyFilter = { type: "", account: "" };
  renderHistory()
    .then(() => {
      $("history").showModal();
      $("history-list").scrollTop = 0;
    })
    .catch(fail);
});
$("history").addEventListener("click", (ev) => {
  if (ev.target === $("history")) $("history").close();
});
$("history-account").addEventListener("change", (ev) => {
  historyFilter.account = ev.target.value;
  renderHistory().catch(fail);
});

// app.js may have opened the database before this file loaded.
if (db && accounts && !historyBase) startHistory().catch(fail);
