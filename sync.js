// Vanilla Register: sync through the user's own Google Drive.
//
// One file, vanilla-register.json in Drive's hidden app-data folder, holds every account (the same shape as an
// Export). Each browser keeps the copy it last agreed with Drive (the base). A sync takes what changed here since
// the base and what changed in Drive since the base, joins them record by record, writes the result to both sides,
// and makes it the new base. Each side also carries when each record last changed (stamps) and when each deleted
// record was deleted (gone), so the newer change wins, and a record missing from Drive with no deletion on record is
// kept: Drive offers no write that fails when the file changed underneath it, so two browsers writing at once can
// overwrite each other, and the next sync puts back what the losing write carried.
//
// Syncs run a few seconds after a change, when the page is hidden or comes back, and every 30 seconds while it
// is on screen. A browser-only app gets no refresh token: Google's access token lasts about an hour, and getting
// a new one needs a tap. So when a connected page opens, or the token runs out and the user next makes a change
// or comes back to the page, a popup asks them to start syncing. "Not now" stops the asking until the next page
// open, leaving "Tap to sync" in the status bar. With no internet, a popup says so once per offline stretch,
// changes wait here, and the browser's "online" event (or a return to the page) picks syncing back up.
// Open tabs share one token and one popup.
//
// The OAuth client id is in index.html (<meta name="google-client-id">); with none there, sync is not offered.

const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.appdata";
const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const DRIVE_FILE = "vanilla-register.json";
const SYNC_DELAY = 5000; // after the last change
const SYNC_POLL = 30000; // while on screen

// Saved in settings as "sync": { fileId, version, base }; null when not connected.
let syncState = null;
let driveToken = null; // { value, expires }

// Google's token is kept in this tab's sessionStorage too, so a reload carries on syncing with no tap. It only
// reaches this app's hidden Drive folder, lasts at most an hour, and the browser drops it when the tab closes.
const TOKEN_KEY = "vanilla-register-drive-token";

function setDriveToken(token) {
  driveToken = token;
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, JSON.stringify(token));
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {} // storage switched off: the token lives in memory only
}

function savedDriveToken() {
  try {
    const token = JSON.parse(sessionStorage.getItem(TOKEN_KEY));
    return token?.value && Date.now() < token.expires ? token : null;
  } catch {
    return null;
  }
}
let tokenClient = null;
let syncTimer = null;
let syncRunning = null; // the sync in flight
let syncAgain = false; // a change arrived while one ran
let applyingRemote = false;
let otherTabWrote = false; // another tab saved something since this tab last compared everything
let changeCount = 0; // changes saved here since the page opened
let syncedCount = 0; // how many of them the last finished sync carried up
let syncStatus = ""; // "", "syncing", "synced", "reconnect", "error"
let lastSynced = null;
let promptDismissed = false; // "Not now" on this page: no more asking until the next page open
let offlineNoticed = false; // the offline popup was shown in this offline stretch
let prompting = false;
let tokenAttempt = null; // the sign-in a "Start syncing" click began
// Open tabs of this browser share Google's token and the answer to the popup.
const syncChannel = "BroadcastChannel" in window ? new BroadcastChannel("vanilla-register-sync") : null;

function driveClientId() {
  return document.querySelector('meta[name="google-client-id"]')?.content.trim() ?? "";
}

// ── Merging ─────────────────────────────────────────────────────────────────

const SYNC_KINDS = ["accounts", "entries", "checkpoints", "history"];

async function localSnapshot() {
  const [list, all, cps, hist] = await Promise.all(
    [ACCOUNTS, STORE, CHECKPOINTS, HISTORY].map((name) => request(db.transaction(name).objectStore(name).getAll()))
  );
  return { accounts: list, entries: all, checkpoints: cps, history: hist };
}

// A record as text with its keys sorted, so the same record compares equal however it was built.
function canon(value) {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v
  );
}

function sameData(a, b) {
  return SYNC_KINDS.every((k) => {
    const ka = new Map((a?.[k] ?? []).map((r) => [r.id, canon(r)]));
    const kb = b?.[k] ?? [];
    return ka.size === kb.length && kb.every((r) => ka.get(r.id) === canon(r));
  });
}

const GONE_KEEP = 180 * 24 * 3600 * 1000; // how long a deletion is remembered

function sameMeta(a, b) {
  return canon({ stamps: a?.stamps ?? {}, gone: a?.gone ?? {} }) === canon({ stamps: b?.stamps ?? {}, gone: b?.gone ?? {} });
}

// History records as read from Drive: only whole ones, in the shape history.js writes.
function cleanHistory(list) {
  if (!Array.isArray(list)) return [];
  const types = new Set(HISTORY_TYPES.map(([t]) => t));
  return list
    .filter((r) => r && typeof r.id === "string" && Number.isFinite(r.at) && types.has(r.type) && typeof r.text === "string")
    .map((r) => ({
      id: r.id,
      at: r.at,
      type: r.type,
      account: typeof r.account === "string" ? r.account : null,
      accountName: typeof r.accountName === "string" ? r.accountName : "",
      text: r.text,
      lines: Array.isArray(r.lines) ? r.lines.filter((x) => typeof x === "string") : [],
      ...(typeof r.entry === "string" ? { entry: r.entry } : {}),
    }));
}

// Stamps and gone marks as read from Drive: only numbers, every kind present.
function cleanMeta(meta) {
  return Object.fromEntries(
    SYNC_KINDS.map((k) => [k, Object.fromEntries(Object.entries(meta?.[k] ?? {}).filter(([, t]) => Number.isFinite(t)))])
  );
}

// This browser's side of a sync: a record that differs from the base changed here now, and one in the base that is
// missing here was deleted here now. A record with no stamp counts as older than any change (0).
function withLocalMeta(base, local, now = Date.now()) {
  const stamps = {};
  const gone = {};
  for (const k of SYNC_KINDS) {
    const before = new Map((base?.[k] ?? []).map((r) => [r.id, canon(r)]));
    const was = base?.stamps?.[k] ?? {};
    stamps[k] = {};
    for (const r of local[k]) stamps[k][r.id] = before.get(r.id) === canon(r) ? was[r.id] ?? 0 : now;
    gone[k] = { ...(base?.gone?.[k] ?? {}) };
    const here = new Set(local[k].map((r) => r.id));
    // A history record past HISTORY_DAYS was dropped for its age, everywhere alike: no deletion to pass on.
    const cutoff = historyCutoff(now);
    const aged = (id) => k === "history" && base[k].find((r) => r.id === id).at < cutoff;
    for (const id of before.keys()) if (!here.has(id) && !aged(id)) gone[k][id] = now;
  }
  return { ...local, stamps, gone };
}

// Join by id. The newer change wins; a deletion wins over a change made before it. A record missing from a side with
// no deletion on record never reached it (or was overwritten there), so it is kept.
function mergeSync(base, local, remote, now = Date.now()) {
  const out = { stamps: {}, gone: {} };
  for (const k of SYNC_KINDS) {
    const index = (data) => new Map((data?.[k] ?? []).map((r) => [r.id, r]));
    const [b, l, r] = [index(base), index(local), index(remote)];
    const [ls, rs, lg, rg] = [local.stamps, remote.stamps, local.gone, remote.gone].map((m) => m?.[k] ?? {});
    const merged = [];
    const stamps = {};
    const gone = {};
    const cutoff = historyCutoff(now);
    for (const id of new Set([...l.keys(), ...r.keys(), ...Object.keys(lg), ...Object.keys(rg)])) {
      const [lr, rr, lt, rt] = [l.get(id), r.get(id), ls[id] ?? 0, rs[id] ?? 0];
      let pick = lr ?? rr;
      let at = lr ? lt : rt;
      if (lr && rr) {
        const same = canon(lr) === canon(rr);
        if (same) at = Math.max(lt, rt);
        else if (rt > lt) [pick, at] = [rr, rt];
        else if (rt === lt && b.get(id) && canon(lr) === canon(b.get(id))) pick = rr; // no stamps to go by: the side that changed wins
      }
      const deleted = Math.max(lg[id] ?? -Infinity, rg[id] ?? -Infinity);
      if (k === "history" && pick?.at < cutoff) continue; // too old to keep
      if (pick && !(deleted >= at)) {
        merged.push(pick);
        stamps[id] = at;
      } else if (deleted > now - GONE_KEEP) gone[id] = deleted;
    }
    out[k] = merged;
    out.stamps[k] = stamps;
    out.gone[k] = gone;
  }
  // Keep the result whole: nothing left in an account that is gone, no transfer pointing at a missing twin.
  const accountIds = new Set(out.accounts.map((a) => a.id));
  out.entries = out.entries.filter((e) => accountIds.has(e.account));
  out.checkpoints = out.checkpoints.filter((cp) => accountIds.has(cp.account));
  const entryIds = new Set(out.entries.map((e) => e.id));
  out.entries = out.entries.map((e) => {
    if (!e.transfer || (entryIds.has(e.transfer) && accountIds.has(e.transferAccount))) return e;
    const { transfer, transferAccount, ...rest } = e;
    return rest;
  });
  for (const k of SYNC_KINDS) {
    const kept = new Set(out[k].map((x) => x.id));
    out.stamps[k] = Object.fromEntries(Object.entries(out.stamps[k]).filter(([id]) => kept.has(id)));
  }
  return out;
}

async function applyLocal(data) {
  applyingRemote = true;
  try {
    const tx = db.transaction([STORE, CHECKPOINTS, ACCOUNTS, HISTORY], "readwrite");
    for (const name of [STORE, CHECKPOINTS, ACCOUNTS, HISTORY]) tx.objectStore(name).clear();
    data.history.forEach((r) => tx.objectStore(HISTORY).put(r));
    data.accounts.forEach((a) => tx.objectStore(ACCOUNTS).put(a));
    data.entries.forEach((e) => tx.objectStore(STORE).put(e));
    data.checkpoints.forEach((cp) => tx.objectStore(CHECKPOINTS).put(cp));
    await finished(tx);
  } finally {
    applyingRemote = false;
  }
  lastSeq = Math.max(lastSeq, ...data.entries.map((e) => e.seq));
  reloadPending = true; // the same reload another tab's change gets; it waits for an edit in progress
  reloadIfIdle();
}

// ── Google ──────────────────────────────────────────────────────────────────

function loadGoogle() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.onload = resolve;
    s.onerror = () => reject(new Error("Could not load Google sign-in."));
    document.head.append(s);
  });
}

// Must run from a tap or click: Google opens its sign-in window, which browsers block otherwise.
async function getDriveToken() {
  await loadGoogle();
  return new Promise((resolve, reject) => {
    tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: driveClientId(),
      scope: DRIVE_SCOPE,
      callback: (res) => {
        if (res.error) return reject(new Error(res.error_description || res.error));
        setDriveToken({ value: res.access_token, expires: Date.now() + (Number(res.expires_in) || 3600) * 1000 - 60000 });
        resolve();
      },
      error_callback: (err) => reject(new Error(err?.message || err?.type || "Google sign-in was closed.")),
    });
    tokenClient.requestAccessToken({ prompt: syncState ? "" : "consent" });
  });
}

function haveToken() {
  return driveToken && Date.now() < driveToken.expires;
}

class ReconnectNeeded extends Error {}
class Offline extends Error {}

async function drive(url, options = {}) {
  if (!haveToken()) throw new ReconnectNeeded();
  let res;
  try {
    res = await fetch(url, { ...options, headers: { ...options.headers, Authorization: `Bearer ${driveToken.value}` } });
  } catch {
    throw new Offline(); // no answer at all: no network, or a network with no way out
  }
  if (res.status === 401) {
    setDriveToken(null);
    throw new ReconnectNeeded();
  }
  if (!res.ok) throw new Error(`Google Drive said ${res.status} ${res.statusText}`);
  return res;
}

async function findDriveFile() {
  const q = encodeURIComponent(`name = '${DRIVE_FILE}'`);
  const res = await drive(`${DRIVE_API}/files?spaces=appDataFolder&q=${q}&fields=files(id,version)`);
  return (await res.json()).files?.[0] ?? null;
}

function backupOf(data) {
  return { app: APP_NAME, format: BACKUP_FORMAT, version: APP_VERSION, exported: new Date().toISOString(), ...data };
}

async function createDriveFile(data) {
  const boundary = "vanilla-register-" + newId();
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
    JSON.stringify({ name: DRIVE_FILE, parents: ["appDataFolder"] }) +
    `\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n` +
    JSON.stringify(backupOf(data)) +
    `\r\n--${boundary}--`;
  const res = await drive(`${DRIVE_UPLOAD}/files?uploadType=multipart&fields=id,version`, {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  });
  return res.json();
}

// The file on Drive is gzipped JSON (a seventh the size), so each sync moves well under a megabyte instead of
// several. A browser without CompressionStream writes plain JSON; reading takes either.
async function driveBody(data) {
  const json = new Blob([JSON.stringify(backupOf(data))], { type: "application/json" });
  return "CompressionStream" in window ? gzip(json) : json;
}

// The size of the data last synced, as it is sent to Drive; null when not connected or nothing has synced yet.
async function syncedSize() {
  return syncState?.base ? (await driveBody(syncState.base)).size : null;
}

async function updateDriveFile(id, data) {
  const body = await driveBody(data);
  const res = await drive(`${DRIVE_UPLOAD}/files/${id}?uploadType=media&fields=id,version`, {
    method: "PATCH",
    headers: { "Content-Type": body.type },
    body,
  });
  return res.json();
}

async function gzip(blob) {
  const zipped = await new Response(blob.stream().pipeThrough(new CompressionStream("gzip"))).blob();
  return new Blob([zipped], { type: "application/gzip" });
}

// The file's text, whether it was stored gzipped or as plain JSON (files written before 0.12.0).
async function driveText(res) {
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return new TextDecoder().decode(bytes);
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
}

async function driveVersion(id) {
  const res = await drive(`${DRIVE_API}/files/${id}?fields=id,version`);
  return (await res.json()).version;
}

async function readDriveFile(id) {
  const res = await drive(`${DRIVE_API}/files/${id}?alt=media`);
  const data = JSON.parse(await driveText(res));
  const { accounts: list, entries: all, checkpoints: cps } = readBackup(data);
  return { accounts: list, entries: all, checkpoints: cps, history: cleanHistory(data.history), stamps: cleanMeta(data.stamps), gone: cleanMeta(data.gone) };
}

// ── Syncing ─────────────────────────────────────────────────────────────────

async function saveSyncState() {
  await write((store) => (syncState ? store.put(syncState, "sync") : store.delete("sync")), SETTINGS, true);
}

function syncNow() {
  if (!syncState) return Promise.resolve();
  if (syncRunning) {
    syncAgain = true;
    return syncRunning;
  }
  clearTimeout(syncTimer);
  syncRunning = runSync()
    .catch((err) => {
      if (err instanceof ReconnectNeeded) return needTap();
      if (err instanceof Offline) return goOffline(true);
      console.error(err);
      showSync("error", err.message);
    })
    .finally(() => {
      syncRunning = null;
      if (syncAgain) {
        syncAgain = false;
        scheduleSync(0);
      }
    });
  return syncRunning;
}

async function runSync() {
  if (!haveToken()) throw new ReconnectNeeded();
  showSync("syncing");
  const carried = changeCount; // changes made after this read wait for the next sync
  // A quiet poll: Drive has the version this browser last synced, and nothing was saved here or in another tab
  // since. There is nothing to merge, so the register is not read and compared (a third of a second with 10,000
  // entries, every 30 seconds).
  if (syncState.fileId && syncState.base && carried === syncedCount && !otherTabWrote) {
    const version = await driveVersion(syncState.fileId);
    if (version === syncState.version) {
      offlineNoticed = false;
      return showSync("synced");
    }
  }
  otherTabWrote = false;
  const local = withLocalMeta(syncState.base, await localSnapshot());
  if (!syncState.fileId) {
    const found = await findDriveFile();
    if (found) {
      syncState.fileId = found.id;
    } else {
      const made = await createDriveFile(local);
      Object.assign(syncState, { fileId: made.id, version: made.version, base: local });
      await saveSyncState();
      syncedCount = carried;
      return showSync("synced");
    }
  }
  const version = await driveVersion(syncState.fileId);
  const remote = version === syncState.version ? syncState.base : await readDriveFile(syncState.fileId);
  const merged = mergeSync(syncState.base, local, remote);
  if (!sameData(merged, local)) await applyLocal(merged);
  let newVersion = version;
  if (!sameData(merged, remote) || !sameMeta(merged, remote)) newVersion = (await updateDriveFile(syncState.fileId, merged)).version;
  Object.assign(syncState, { version: newVersion, base: merged });
  await saveSyncState();
  syncedCount = carried;
  offlineNoticed = false;
  showSync("synced");
}

function scheduleSync(delay = SYNC_DELAY) {
  if (!syncState || applyingRemote) return;
  if (delay === SYNC_DELAY) changeCount++; // a change saved here, not a retry
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncNow, delay);
}

localChanged = () => scheduleSync();

// Leaving the page with a change Drive does not have yet. With a token, no warning: a sync starts now, and if the
// page goes before it finishes, a reload in this tab picks the same token back up and finishes it. Without one
// (Google wants a tap), warn: the change is safe here but will not reach Drive until someone taps. Offline, or with
// sync never connected, there is nothing to warn about.
window.addEventListener("beforeunload", (ev) => {
  if (!syncState || changeCount === syncedCount || syncStatus === "offline") return;
  if (haveToken()) return void syncNow();
  ev.preventDefault();
  ev.returnValue = "";
});

document.addEventListener("visibilitychange", () => {
  if (!syncState) return;
  if (document.hidden) {
    if (syncTimer && haveToken()) syncNow(); // a change still waiting to go up
  } else if (haveToken()) {
    syncNow();
  } else {
    needTap(); // back on the page with no token: ask, unless told "Not now"
  }
});

window.addEventListener("online", () => {
  if (!syncState) return;
  offlineNoticed = false;
  if (haveToken()) syncNow();
  else needTap();
});
window.addEventListener("offline", () => {
  if (syncState) showSync("offline");
});

// ── Asking to sync ──────────────────────────────────────────────────────────

// Is Google reachable? navigator.onLine only knows about a network, not whether it leads anywhere, so this asks
// Google itself. Any answer counts, even "who are you": only no answer within a few seconds means offline.
async function reachable() {
  if (!navigator.onLine) return false;
  try {
    await Promise.race([
      fetch(`${DRIVE_API}/about?fields=kind`, { mode: "no-cors", cache: "no-store" }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000)),
    ]);
    return true;
  } catch {
    return false;
  }
}

// Sync is on but has no token: online, ask to start; offline, say so.
async function needTap() {
  if (!syncState) return;
  if (!(await reachable())) return goOffline(true);
  offlineNoticed = false;
  showSync("reconnect");
  promptStart();
}

function goOffline(notice) {
  showSync("offline");
  if (notice && !offlineNoticed && canPrompt()) {
    offlineNoticed = true;
    askSync("offline");
  }
}

function canPrompt() {
  return !document.hidden && !document.querySelector("dialog[open]");
}

// One tab at a time shows the popup; other tabs hear the outcome over syncChannel.
function promptLock(body) {
  if (!navigator.locks) return body();
  return navigator.locks.request("vanilla-register-sync-prompt", { ifAvailable: true }, (lock) => lock && body());
}

async function promptStart() {
  if (promptDismissed || prompting || haveToken() || !canPrompt() || !driveClientId()) return;
  prompting = true;
  try {
    await promptLock(async () => {
      loadGoogle().catch(() => {}); // ready before the click, so Google's window opens from it
      let kind = "start";
      for (;;) {
        const answer = await askSync(kind);
        if (answer === "shared") return; // another tab got a token, or was told "Not now"
        if (answer !== "go") return dismissPrompt();
        try {
          await tokenAttempt;
          return tokenReady();
        } catch (err) {
          if (kind === "retry") {
            dismissPrompt();
            return showSync("reconnect", err.message);
          }
          kind = "retry";
        }
      }
    });
  } finally {
    prompting = false;
  }
}

const PROMPT_TEXT = {
  start: "Sync with Google Drive? Google asks for a tap each time the register opens, and about once an hour.",
  retry: "Google sign-in didn't finish. Try again?",
  offline: "You're working offline. Changes are saved here and will sync the next time you're online.",
};

function askSync(kind) {
  const d = $("sync-prompt");
  $("sync-prompt-text").textContent = PROMPT_TEXT[kind];
  $("sync-prompt-go").hidden = kind === "offline";
  $("sync-prompt-go").textContent = kind === "retry" ? "Try again" : "Start syncing";
  $("sync-prompt-later").textContent = kind === "offline" ? "OK" : "Not now";
  d.returnValue = "";
  d.showModal();
  return new Promise((resolve) => d.addEventListener("close", () => resolve(d.returnValue), { once: true }));
}

function dismissPrompt() {
  promptDismissed = true;
  syncChannel?.postMessage({ type: "dismissed" });
}

// A token arrived here: share it with the other tabs and sync.
function tokenReady() {
  syncChannel?.postMessage({ type: "token", token: driveToken });
  syncNow();
}

syncChannel?.addEventListener("message", ({ data }) => {
  if (data?.type === "token") {
    setDriveToken(data.token);
    if (syncState) syncNow();
  } else if (data?.type === "dismissed") {
    promptDismissed = true;
  } else {
    return;
  }
  const d = $("sync-prompt");
  if (d.open && $("sync-prompt-go").hidden === false) d.close("shared");
});

// With no token the poll can't sync. A quiet hour lets the token run out with nothing to set off the popup, so the
// status bar says it then: the last sync time stays, with "Tap to sync" after it.
setInterval(() => {
  if (!syncState || document.hidden) return;
  if (haveToken()) syncNow();
  else if (syncStatus === "synced") showSync("reconnect");
}, SYNC_POLL);

// ── Status bar and the sync dialog ──────────────────────────────────────────

function showSync(status, detail = "") {
  syncStatus = status;
  if (status === "synced") lastSynced = new Date();
  const el = $("status-sync");
  el.hidden = !syncState;
  const stale = status === "reconnect" && lastSynced; // synced before, Google now wants a tap
  el.classList.toggle("action", (status === "reconnect" && !stale) || status === "error");
  el.classList.toggle("stale", !!stale);
  if (stale) {
    const link = document.createElement("span");
    link.className = "link";
    link.textContent = "Tap to sync";
    el.replaceChildren(`Synced ${lastSynced.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · `, link);
  } else el.textContent =
    status === "syncing"
      ? "Syncing…"
      : status === "synced"
      ? `Synced ${lastSynced.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
      : status === "reconnect"
      ? "Tap to sync"
      : status === "error"
      ? "Sync failed: tap to retry"
      : status === "offline"
      ? "Offline: changes saved here"
      : "";
  el.title =
    detail ||
    (status === "reconnect"
      ? "Google asks for a tap about once an hour before syncing again"
      : status === "offline"
      ? "Changes sync the next time this device is online"
      : "");
  if ($("sync-dialog").open) fillSyncDialog();
}

async function reconnect() {
  try {
    if (!haveToken()) {
      await getDriveToken();
      return tokenReady();
    }
    await syncNow();
  } catch (err) {
    showSync("reconnect", err.message);
  }
}

function fillSyncDialog() {
  const configured = !!driveClientId();
  $("sync-text").textContent = !configured
    ? "Google Drive sync is not set up on this site yet."
    : syncState
    ? `Syncing with Google Drive. ${
        syncStatus === "reconnect"
          ? "Google needs a tap to keep going."
          : syncStatus === "offline"
          ? "Offline: changes will sync the next time you're online."
          : lastSynced ? `Last synced at ${lastSynced.toLocaleTimeString()}.` : ""
      }`
    : "Keep this register in step on every device you use: it is saved in a hidden folder of your own Google Drive that only this app can see. Each device asks Google for permission once.";
  $("sync-connect").hidden = !configured || !!syncState;
  $("sync-now").hidden = !syncState;
  $("sync-disconnect").hidden = !syncState;
}

async function connectDrive() {
  try {
    await getDriveToken();
  } catch (err) {
    alert(`Could not connect to Google Drive: ${err.message}`);
    return;
  }
  syncState = { fileId: null, version: null, base: null };
  await saveSyncState();
  tokenReady();
  fillSyncDialog();
}

async function disconnectDrive() {
  if (!confirm("Stop syncing this browser with Google Drive? Everything stays here, and the copy in Drive is kept.")) return;
  if (driveToken && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(driveToken.value, () => {});
  setDriveToken(null);
  syncState = null;
  clearTimeout(syncTimer);
  await saveSyncState();
  showSync("");
  fillSyncDialog();
}

let syncStarted = false;
channel?.addEventListener("message", () => {
  otherTabWrote = true; // its changes reach Drive through the next full sync here too, should that tab have no token
});

async function startSync() {
  if (syncStarted) return;
  syncStarted = true;
  syncState = (await request(db.transaction(SETTINGS).objectStore(SETTINGS).get("sync"))) ?? null;
  if (!syncState) return;
  // Changes saved on an earlier visit that never reached Drive still count as waiting.
  if (syncState.base && !sameData(await localSnapshot(), syncState.base)) changeCount++;
  const saved = savedDriveToken(); // a reload in the same tab keeps going without a tap
  if (saved) {
    driveToken = saved;
    return syncNow();
  }
  showSync("reconnect");
  await needTap(); // a new page has no token: ask for the tap, or say it is offline
}

$("menu-sync").addEventListener("click", () => {
  closeRowMenu();
  fillSyncDialog();
  $("sync-dialog").showModal();
});
$("sync-dialog").addEventListener("click", (ev) => {
  if (ev.target === $("sync-dialog")) $("sync-dialog").close();
});
$("sync-connect").addEventListener("click", () => connectDrive().catch(fail));
$("sync-now").addEventListener("click", () => reconnect().catch(fail));
$("sync-disconnect").addEventListener("click", () => disconnectDrive().catch(fail));
$("status-sync").addEventListener("click", () => {
  if (syncStatus === "reconnect" || syncStatus === "error") reconnect().catch(fail);
});
// Start syncing: begin Google's sign-in inside the click itself, or the browser blocks its window.
$("sync-prompt-go").addEventListener("click", () => {
  tokenAttempt = getDriveToken();
  tokenAttempt.catch(() => {}); // handled by promptStart
});

// app.js may have opened the database before this file loaded.
if (db && accounts) startSync().catch(fail);
