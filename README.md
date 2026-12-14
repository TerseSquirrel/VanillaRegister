# Vanilla Register

A plain checkbook register in the browser. It's written in plain HTML, CSS and JavaScript, with no framework, no build step and no server.

**Try it:** https://tersesquirrel.com/VanillaRegister/

![Vanilla Register on a first visit](docs/screenshot.png)

## What it does

- Keeps a running balance, plus a **Current Balance** (entries up to today) and a **Future Balance** (all entries).
- Each entry is **F** (future, not yet reconciled) or **R** (reconciled). Past entries still marked F are flagged, and the status bar counts them.
- Double-click a row to edit it. Right-click a row to copy it (text or CSV), duplicate, move it within its date (or Alt+↑/↓), move it to another account (not transfers), delete or mark it.
- Quick entry: Payee and Notes suggest anything used twice or more, in any account, and picking a payee fills in its last amount, notes and category (this account first).
- Optional columns: the gear (⚙) menu shows or hides Category (suggests every category used) and Notes, both on at first. Payee takes the room a hidden column leaves.
- Click, drag, Shift-click or Ctrl/⌘-click to highlight several rows, then act on them all from the right-click menu.
- Transfers: give an entry the category Transfer and another account as its payee (typing an account's name fills in Transfer). The opposite entry appears in that account, and the two stay in step: date, amount, status and notes changed on either side change on both, and a delete removes both.
- Checkpoints: right-click a balanced row and choose Checkpoint here. Any later change on or before it asks first, and the checkpoint lists exactly what changed.
- Multiple accounts: click the account name for a menu of every account and its balance, plus New account, Rename and Delete account. The browser tab shows the account.

## Your data

Everything is stored in your browser (IndexedDB) and never leaves it. Tabs and windows of the same browser stay in step: a change in one shows in the others, and each tab keeps its own account across a refresh. A first visit starts with a Checking account of a few sample entries you can edit or delete.

To back it up or move it to another browser, use the gear (⚙) next to Future Balance: Export saves every account, with its transactions and checkpoints, as one JSON file. Import reads such a file and asks whether to replace everything or add its accounts beside the ones already here.

## Run it locally

Open `index.html` in a browser, or serve the folder with any static file server.

## License

MIT
