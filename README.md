# Vanilla Register

A plain checkbook register in the browser. It's written in plain HTML, CSS and JavaScript, with no framework, no build step and no server.

**Try it:** https://tersesquirrel.com/VanillaRegister/

![Vanilla Register: a checking account with a checkpoint, transfers and unreconciled entries](docs/screenshot.png)

## What it does

**The register**

- Keeps a running balance, plus a **Current Balance** (entries up to today) and a **Future Balance** (all entries).
- Each entry is **F** (follow up, not yet reconciled) or **R** (reconciled). Past entries still marked F are flagged, and the status bar counts them.
- Quick entry: Payee and Notes suggest anything used twice or more, in any account. Picking a payee fills in its last amount, notes and category, from this account first.

**Rows**

- Double-click a row to edit it. Click, drag, Shift-click or Ctrl/⌘-click to highlight several.
- Right-click to copy (text or CSV), duplicate (today, or the same day next month), move within its date (or Alt+↑/↓), move to another account, delete or mark reconciled.
- Checkpoints: right-click a balanced row and choose Checkpoint here. Any later change on or before it asks first, and the checkpoint lists exactly what changed.

**Accounts and transfers**

- Click the account name for every account with its balance, plus New account, Rename, Archive account and Delete account. An archived account leaves the list for the Archive flyout (tap Archive on a phone), keeps its entries, and is no longer offered for transfers or moves; open it from there to Unarchive it.
- A transfer is an entry with the category Transfer and another account as its payee (the other accounts come first in Payee's suggestions, marked ⇄ Transfer, and picking one fills in Transfer; setting Transfer after typing a payee fits it to the account it starts, or moves it to Notes). The opposite entry appears in that account, and the two stay in step: date, amount, status and notes change on both, and a delete removes both.

![Vanilla Register on a phone: the register as cards, and the edit sheet](docs/screenshot-mobile.png)

On a phone (under 700px wide) the register is a list of cards: tap one to edit it (status included) in a sheet, tap + to add, swipe a card left or right to flip it between F and R (a panel under the card shows what letting go will do), and long-press to pick several and act on them all. From the site, your browser can install it as an app (Install app, or Add to Home Screen). After one visit it opens with no network too: a service worker (`sw.js`) keeps a copy of the app, and serves it when the network is down or too slow. On opening and on every return to the app (a phone app brought back from the background included) it checks for a new release and reloads onto it, or, if something typed is not saved yet, shows "New version · Reload" in the status bar.

## Your data

Everything is stored in your browser (IndexedDB) and leaves it only if you turn on Google Drive Sync. A first visit starts with no accounts: make one, or import a backup.

Tabs and windows of the same browser stay in step: a change in one shows in the others, and each tab keeps its own account across a refresh.

**Google Drive Sync** (gear menu) keeps every device in step through a hidden folder in your own Google Drive: changes go up a few seconds after you make them and come down when you return to the page, or within 30 seconds while it is open. A change made on two devices at once keeps both, record by record. Google needs a tap each time the register opens and about once an hour, so a popup asks to start syncing ("Not now" waits until the next open); a reload in the same tab keeps syncing without a tap, and leaving the page only warns when a change is waiting on that tap. With no internet, a popup says you are working offline once, changes wait here, and syncing picks up when the connection returns. Setting up the Google side: [docs/google-drive-setup.md](docs/google-drive-setup.md).

To back up, or move to another browser, use the gear (⚙): **Export** saves every account, with its transactions, checkpoints and transaction history, as one JSON file named with the date and time. **Import** reads such a file and asks whether to replace everything or add its accounts beside the ones already here.

**Statistics** (gear menu) lists totals across every account: accounts, transactions, how many are not reconciled, the first and last transaction dates, checkpoints, the size of the saved records, and the compressed size Google Drive Sync sends.

## Run it locally

Open `index.html` in a browser, or serve the folder with any static file server.

## License

MIT
