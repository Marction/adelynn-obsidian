// Adelynn: records every change in the vault as a Git snapshot, reads
// who made it from the Relay plugin, and shows a timeline that jumps to the
// exact change. Desktop only. Everything stays on this computer.
const { Plugin, ItemView, Modal, Notice, Menu, TFile, PluginSettingTab, Setting, setIcon, Platform, FuzzySuggestModal } = require("obsidian");
// Recording needs Git, which only exists on desktop. Phones get the
// read-only parts: author borders, who typed what, and manual authors.
const execFile = Platform.isDesktopApp ? require("child_process").execFile : null;
const { StateField, StateEffect } = require("@codemirror/state");
const { Decoration, EditorView } = require("@codemirror/view");

const VIEW_TYPE = "adelynn-changes";
const QUIET_MS = 60 * 1000; // save this long after edits stop
const MAX_WAIT_MS = 5 * 60 * 1000; // or this long into continuous editing
const MAX_ENTRIES = 600;
const IGNORED = [/^What Changed\.md$/, /^_changes\//, /^\.vault-history\//, /^\.gitignore$/, /(^|\/)_meta\//];
const META_FILE = "_meta/Authorship.md";
const FEED_FILE = "_meta/Feed.md";
const ICONS_FILE = "_meta/Icons.md";
const VERSION_FILE = "_meta/Version.md";
const ORDER_FILE = "_meta/Order.md";
const IMAGES_DIR = "_meta/Images";
const ATTACH_BAD = ["/", String.fromCharCode(92), ":", "*", "?", '"', "<", ">", "|", "#", "^", "[", "]"];
const ORDER_HEADER = "Order of files and folders. Kept by the Adelynn plugin, best left alone.";
const BADGES = { canvas: { color: "#3f9142" }, doc: { color: "#2f7dd1" }, other: { color: "#8a8f98" } };
const GLYPHS = {
  canvas: '<rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/>',
  doc: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
};
const GRAPH_LABEL_MAX = 26;
const GRAPH_FILE = "_meta/Graph.md";
const GRAPH_HEADER = "Colours for the graph view. Kept by the Adelynn plugin, best left alone.";
const GRAPH_SKIP = /(^|[/])_meta[/]/;
const BRAT_UPDATE = "obsidian42-brat:checkForUpdatesAndUpdate";
const UPDATE_RETRY_MS = 10 * 60 * 1000;
const UPDATE_TRIES = 6;
const ICONS_HEADER = "Icons for folders and files. Kept by the Adelynn plugin, best left alone.";
const FEED_MAX = 200;
const FEED_HEADER =
  "This note is managed by the Adelynn plugin. It is the shared feed of recent changes, so phones and friends can see it. It is not meant to be edited by hand.";

function hashString(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
const META_HEADER =
  "This note is managed by the Adelynn plugin. It keeps track of who wrote what when cards and text are moved between files. It is not meant to be edited by hand.";
const PALETTE = ["#7F77DD", "#1D9E75", "#D85A30", "#D4537E", "#378ADD", "#BA7517", "#639922"];

// ---------------------------------------------------------------- helpers

function isIgnored(path) {
  return IGNORED.some((re) => re.test(path));
}

function kindOf(path) {
  if (/\.md$/i.test(path)) return "note";
  if (/\.canvas$/i.test(path)) return "canvas";
  return "file";
}

function baseName(path) {
  return path.split("/").pop().replace(/\.(md|canvas)$/i, "");
}

function folderOf(path) {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

function compareVersions(a, b) {
  const x = String(a).split(".").map(Number);
  const y = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d;
  }
  return 0;
}

function plural(n, one, many) {
  return n + " " + (n === 1 ? one : many || one + "s");
}

function timeLabel(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function dateTimeLabel(ms) {
  return new Date(ms).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function dayLabel(ms) {
  const d = new Date(ms);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86400000);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
}

// "M\0path\0R100\0old\0new\0" -> [{status, path, oldPath}]
function parseNameStatus(out) {
  const parts = out.split("\0").filter((s) => s.length);
  const res = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++];
    if (status[0] === "R" || status[0] === "C") {
      const oldPath = parts[i++];
      const path = parts[i++];
      res.push({ status: status[0], path, oldPath });
    } else {
      res.push({ status: status[0], path: parts[i++] });
    }
  }
  return res;
}

// Added lines of a "git diff -U0" with their line numbers in the new file.
function parseAddedLines(diff) {
  const added = [];
  let removed = 0;
  let line = 0;
  let inHunk = false;
  for (const l of diff.split("\n")) {
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (m) {
      line = parseInt(m[1], 10);
      inHunk = true;
    } else if (!inHunk) {
      continue;
    } else if (l[0] === "+") {
      added.push({ line: line++, text: l.slice(1).replace(/\r$/, "") });
    } else if (l[0] === "-") {
      removed++;
    }
  }
  return { added, removed };
}

function cardLabel(n) {
  if (!n) return "card";
  if (typeof n.text === "string" && n.text.trim()) {
    const t = n.text.trim().split("\n")[0];
    return t.length > 60 ? t.slice(0, 60) + "..." : t;
  }
  if (n.file) return n.file.split("/").pop();
  if (n.url) return n.url;
  if (n.label) return n.label;
  return (n.type || "card") + " card";
}

function sameBox(a, b) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function sameOther(a, b) {
  const skip = new Set(["x", "y", "width", "height", "text"]);
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    if (skip.has(k)) continue;
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) return false;
  }
  return true;
}

// Compares two canvas files. Returns a list of what happened to cards and
// connections.
function diffCanvas(oldData, newData) {
  const details = [];
  const oldNodes = new Map(((oldData && oldData.nodes) || []).map((n) => [n.id, n]));
  const newNodes = new Map(((newData && newData.nodes) || []).map((n) => [n.id, n]));
  for (const [id, n] of newNodes) {
    const o = oldNodes.get(id);
    if (!o) {
      details.push({ type: "card-added", id, label: cardLabel(n) });
      continue;
    }
    const textChanged = (o.text || "") !== (n.text || "");
    if (textChanged || !sameOther(o, n)) {
      const d = { type: "card-edited", id, label: cardLabel(n), textChanged };
      if (textChanged) {
        d.oldText = o.text || "";
        d.newText = n.text || "";
      }
      details.push(d);
    } else if (!sameBox(o, n)) {
      details.push({ type: "card-moved", id, label: cardLabel(n) });
    }
  }
  for (const [id, o] of oldNodes) {
    if (!newNodes.has(id)) details.push({ type: "card-deleted", id, label: cardLabel(o), oldText: o.text || "" });
  }
  const label = (nodes, id) => cardLabel(nodes.get(id));
  const oldEdges = new Map(((oldData && oldData.edges) || []).map((e) => [e.id, e]));
  const newEdges = new Map(((newData && newData.edges) || []).map((e) => [e.id, e]));
  for (const [id, e] of newEdges) {
    if (!oldEdges.has(id)) {
      details.push({
        type: "edge-added",
        id,
        nodes: [e.fromNode, e.toNode],
        label: label(newNodes, e.fromNode) + " -> " + label(newNodes, e.toNode),
      });
    }
  }
  for (const [id, e] of oldEdges) {
    if (!newEdges.has(id)) {
      details.push({
        type: "edge-removed",
        id,
        nodes: [e.fromNode, e.toNode],
        label: label(oldNodes, e.fromNode) + " -> " + label(oldNodes, e.toNode),
      });
    }
  }
  return details;
}

function canvasSummary(details) {
  const c = {};
  for (const d of details) c[d.type] = (c[d.type] || 0) + 1;
  const parts = [];
  if (c["card-added"]) parts.push(plural(c["card-added"], "card") + " added");
  if (c["card-edited"]) parts.push(plural(c["card-edited"], "card") + " edited");
  if (c["card-deleted"]) parts.push(plural(c["card-deleted"], "card") + " deleted");
  if (c["card-moved"]) parts.push(plural(c["card-moved"], "card") + " moved");
  if (c["edge-added"]) parts.push(plural(c["edge-added"], "connection") + " added");
  if (c["edge-removed"]) parts.push(plural(c["edge-removed"], "connection") + " removed");
  return parts.join(", ") || "Canvas changed";
}

const DETAIL_VERB = {
  "card-added": "placed",
  "card-edited": "edited",
  "card-deleted": "deleted",
  "card-moved": "moved",
  "edge-added": "connected",
  "edge-removed": "disconnected",
};

function safeJson(text) {
  try {
    return JSON.parse(text && text.trim() ? text : "{}");
  } catch (e) {
    return {};
  }
}

// ------------------------------------------------------------ Relay reader
// Reads authorship from the Relay plugin's in-memory documents. Read-only.
// Everything here touches Relay internals, so every entry point is guarded.

class RelayReader {
  constructor(plugin) {
    this.plugin = plugin;
    this.app = plugin.app;
  }

  relay() {
    return this.app.plugins.plugins["system3-relay"] || null;
  }

  folders() {
    const list = [];
    try {
      const sf = this.relay() && this.relay().sharedFolders;
      if (sf) sf.forEach((f) => list.push(f));
    } catch (e) {
      /* Relay not ready */
    }
    return list;
  }

  folderFor(path) {
    return this.folders().find((f) => f && f.path && (path === f.path || path.startsWith(f.path + "/"))) || null;
  }

  isShared(path) {
    return !!this.folderFor(path);
  }

  myName() {
    try {
      const u = this.relay().loginManager.user;
      return (u && u.name) || "You";
    } catch (e) {
      return "You";
    }
  }

  // user id -> name
  directory() {
    const dir = new Map();
    try {
      const users = this.relay().sharedFolders.manager.users;
      users.forEach((u, id) => dir.set(String(id), u && u.name));
    } catch (e) {
      /* ignore */
    }
    return dir;
  }

  // Returns { doc, obj } for a shared file whose Relay document is loaded.
  docFor(path) {
    try {
      const folder = this.folderFor(path);
      if (!folder) return null;
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) return null;
      const obj = folder.getFile(file);
      if (!obj) return null;
      const doc = obj.localDoc || obj.ydoc;
      if (!doc || !doc.share || doc.share.size === 0) return null;
      this.rememberColors(obj);
      return { doc, obj };
    } catch (e) {
      return null;
    }
  }

  rememberColors(obj) {
    try {
      const aw = obj._provider && obj._provider.awareness;
      if (!aw) return;
      aw.getStates().forEach((state) => {
        const u = state && state.user;
        if (u && u.id && u.color) this.plugin.data.colors[String(u.id)] = u.color;
      });
    } catch (e) {
      /* ignore */
    }
  }

  // device id -> user id, from the list Relay keeps inside each document
  clientMap(doc) {
    const map = new Map();
    try {
      if (!doc.share.has("users")) return map;
      doc.getMap("users").forEach((val, userKey) => {
        const arr = val && val.get && val.get("ids");
        const ids = arr && arr.toArray ? arr.toArray() : [];
        for (const id of ids) map.set(String(id), String(userKey));
      });
    } catch (e) {
      /* ignore */
    }
    return map;
  }

  // How far each device had written when we last looked.
  stateVector(doc) {
    const sv = {};
    try {
      doc.store.clients.forEach((structs, client) => {
        const last = structs[structs.length - 1];
        if (last) sv[client] = last.id.clock + last.length;
      });
    } catch (e) {
      /* ignore */
    }
    return sv;
  }

  isFresh(item, prev) {
    if (!prev) return false;
    const seen = prev[item.id.client];
    return seen === undefined || item.id.clock + (item.length || 1) > seen;
  }

  // Characters by user in a text, plus who typed since the last save.
  textInfo(ytext, cmap, prev) {
    const chars = {};
    const fresh = new Set();
    for (let it = ytext._start; it; it = it.right) {
      const user = cmap.get(String(it.id.client));
      if (!user) continue;
      if (!it.deleted) chars[user] = (chars[user] || 0) + it.length;
      if (this.isFresh(it, prev)) fresh.add(user);
    }
    return { chars, fresh };
  }

  myId() {
    try {
      const u = this.relay().loginManager.user;
      return u && u.id ? String(u.id) : null;
    } catch (e) {
      return null;
    }
  }

  // Who placed a card (first write) and who last wrote it.
  mapItemInfo(ymap, id, cmap, prev) {
    const item = ymap._map.get(id);
    if (!item) return null;
    let first = item;
    for (let i = 0; first.left && i < 5000; i++) first = first.left;
    return {
      lastBy: cmap.get(String(item.id.client)) || null,
      placedBy: cmap.get(String(first.id.client)) || null,
      fresh: this.isFresh(item, prev),
    };
  }
}

// --------------------------------------------------------------- highlight

const setHighlight = StateEffect.define();
const highlightField = StateField.define({
  create() {
    return Decoration.none;
  },
  update(value, tr) {
    value = value.map(tr.changes);
    for (const e of tr.effects) if (e.is(setHighlight)) value = e.value;
    return value;
  },
  provide: (f) => EditorView.decorations.from(f),
});
const clearOnEscape = EditorView.domEventHandlers({
  keydown(event, view) {
    if (event.key !== "Escape") return false;
    const deco = view.state.field(highlightField, false);
    if (deco && deco.size) view.dispatch({ effects: setHighlight.of(Decoration.none) });
    return false;
  },
});

// ------------------------------------------------------------------ modals

class DiffModal extends Modal {
  constructor(plugin, entry) {
    super(plugin.app);
    this.plugin = plugin;
    this.entry = entry;
  }

  async onOpen() {
    const e = this.entry;
    this.titleEl.setText(baseName(e.path));
    const c = this.contentEl;
    c.createDiv({ cls: "wc-sub", text: this.plugin.whoText(e) + " · " + dateTimeLabel(e.time) });
    if (e.kind === "canvas") {
      for (const d of e.details || []) {
        const row = c.createDiv({ cls: "wc-modal-row" });
        row.createDiv({ text: this.plugin.detailText(d) });
        if (d.oldText) row.createDiv({ cls: "wc-sub", text: "Before: " + d.oldText });
      }
      return;
    }
    const pre = c.createEl("pre", { cls: "wc-diff" });
    if (e.remote || !this.plugin.canRecord) {
      if (!e.lines || !e.lines.length) pre.setText(e.summary || "No text changes");
      for (const l of e.lines || []) {
        pre.createSpan({ cls: "wc-add", text: l.text });
        pre.appendText("\n");
      }
      return;
    }
    try {
      const diff = await this.plugin.git(["diff", "--word-diff=porcelain", "-U2", "-M", e.base, e.head, "--", e.oldPath || e.path, e.gitPath || e.path]);
      let started = false;
      for (const line of diff.split("\n")) {
        if (line.startsWith("@@")) {
          const m = /\+(\d+)/.exec(line);
          if (started) pre.appendText("\n");
          pre.createSpan({ cls: "wc-hunk", text: "--- around line " + (m ? m[1] : "?") + " ---\n" });
          started = true;
          continue;
        }
        if (!started) continue;
        const kind = line[0];
        const text = line.slice(1);
        if (kind === "~") pre.appendText("\n");
        else if (kind === "+") pre.createSpan({ cls: "wc-add", text });
        else if (kind === "-") pre.createSpan({ cls: "wc-del", text });
        else pre.appendText(text);
      }
      if (!started) pre.setText("No text changes");
    } catch (err) {
      pre.setText("Couldn't load changes");
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

// Draws text with each person's part tinted in their colour, plus a legend.
function renderAuthored(plugin, parent, runs, footnotes) {
  const totals = {};
  let total = 0;
  for (const r of runs) {
    const key = r.user || "";
    totals[key] = (totals[key] || 0) + r.text.length;
    total += r.text.length;
  }
  if (!total) {
    parent.createDiv({ cls: "wc-sub", text: "No text" });
    return;
  }
  const legend = parent.createDiv({ cls: "wc-legend" });
  for (const [user, count] of Object.entries(totals).sort((a, b) => b[1] - a[1])) {
    const chip = legend.createSpan({ cls: "wc-who" });
    const dot = chip.createSpan({ cls: "wc-dot" });
    dot.style.background = user ? plugin.colorForUser(user) : "var(--text-faint)";
    chip.appendText((user ? plugin.userName(user) : "N/A") + " " + Math.round((count / total) * 100) + "%");
  }
  const pre = parent.createEl("pre", { cls: "wc-diff wc-authored-text" });
  for (const r of runs) {
    const span = pre.createSpan({ text: r.text });
    if (!r.user) continue;
    const color = plugin.colorForUser(r.user);
    span.style.background = "color-mix(in srgb, " + color + " 28%, transparent)";
    span.style.borderBottom = "2px solid " + color;
    span.setAttr("aria-label", plugin.userName(r.user));
  }
  for (const line of footnotes || []) parent.createDiv({ cls: "wc-sub", text: line });
}

function emptyMeta() {
  return { owner: new Map(), ranges: new Map(), cards: new Map(), sets: new Map() };
}

function getOrMake(map, key) {
  let v = map.get(key);
  if (!v) {
    v = new Map();
    map.set(key, v);
  }
  return v;
}

function randomId() {
  let s = "";
  for (let i = 0; i < 16; i++) s += Math.floor(Math.random() * 16).toString(16);
  return s;
}

function sleep(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

class TargetPicker extends FuzzySuggestModal {
  constructor(app, items, placeholder, onPick) {
    super(app);
    this.items = items;
    this.onPick = onPick;
    this.setPlaceholder(placeholder);
  }

  getItems() {
    return this.items;
  }

  getItemText(item) {
    return item.label;
  }

  onChooseItem(item) {
    this.onPick(item);
  }
}

class NamePrompt extends Modal {
  constructor(app, title, placeholder, onSubmit) {
    super(app);
    this.titleText = title;
    this.placeholder = placeholder;
    this.onSubmit = onSubmit;
  }

  onOpen() {
    this.titleEl.setText(this.titleText);
    const input = this.contentEl.createEl("input", { type: "text", placeholder: this.placeholder });
    input.style.width = "100%";
    const submit = () => {
      const value = input.value.trim();
      if (!value) return;
      this.close();
      this.onSubmit(value);
    };
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") submit();
    });
    const row = this.contentEl.createDiv({ cls: "wc-modal-buttons" });
    row.createEl("button", { text: "Create", cls: "mod-cta" }).addEventListener("click", submit);
    window.setTimeout(() => input.focus(), 50);
  }

  onClose() {
    this.contentEl.empty();
  }
}

class AuthorPicker extends FuzzySuggestModal {
  constructor(plugin, onPick) {
    super(plugin.app);
    this.plugin = plugin;
    this.onPick = onPick;
    this.setPlaceholder("Set author");
  }

  getItems() {
    const people = [...this.plugin.relay.directory()].map(([id, name]) => ({ id, name: name || id }));
    people.sort((a, b) => a.name.localeCompare(b.name));
    return people.concat([{ id: null, name: "Clear manual author" }]);
  }

  getItemText(item) {
    return item.name;
  }

  onChooseItem(item) {
    this.onPick(item.id);
  }
}

class NoteHistoryModal extends Modal {
  constructor(plugin, path) {
    super(plugin.app);
    this.plugin = plugin;
    this.path = path;
  }

  onOpen() {
    const p = this.plugin;
    this.titleEl.setText(baseName(this.path) + " history");
    const c = this.contentEl;
    c.createEl("h4", { text: "Who wrote what" });
    const info = p.relay.docFor(this.path);
    if (info && info.doc.share.has("contents")) {
      renderAuthored(p, c, p.textRunsFor(info, "contents"), p.originNotes(info, null));
    } else if (!p.relay.isShared(this.path)) {
      c.createDiv({ cls: "wc-sub", text: "Not shared" });
    } else {
      c.createDiv({ cls: "wc-sub", text: "Open the note to load authors" });
    }
    c.createEl("h4", { text: "Saves" });
    const rows = p.allEntries().filter((e) => e.path === this.path || e.oldPath === this.path).sort((a, b) => b.time - a.time);
    if (!rows.length) {
      c.createDiv({ cls: "wc-sub", text: "No saves recorded" });
      return;
    }
    for (const e of rows) {
      const row = c.createDiv({ cls: "wc-modal-row wc-detail" });
      row.createDiv({ text: dateTimeLabel(e.time) + " · " + p.whoText(e) });
      row.createDiv({ cls: "wc-sub", text: e.summary });
      row.addEventListener("click", () => new DiffModal(p, e).open());
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

class GraphColorModal extends Modal {
  constructor(plugin, path) {
    super(plugin.app);
    this.plugin = plugin;
    this.path = path;
  }

  onOpen() {
    const p = this.plugin;
    this.titleEl.setText("Graph colour");
    const current = p.graphColorFor(this.path);
    let picked = current || "#8a8f98";
    new Setting(this.contentEl).setName(baseName(this.path)).addColorPicker((cp) => cp.setValue(picked).onChange((v) => (picked = v)));
    const row = this.contentEl.createDiv({ cls: "wc-modal-buttons" });
    if (current) {
      row.createEl("button", { text: "Clear" }).addEventListener("click", () => {
        this.close();
        p.setGraphColor(this.path, null);
      });
    }
    row.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.close());
    row.createEl("button", { text: "Save", cls: "mod-cta" }).addEventListener("click", () => {
      this.close();
      p.setGraphColor(this.path, picked);
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}

class ConfirmModal extends Modal {
  constructor(app, title, body, confirmLabel, onConfirm) {
    super(app);
    this.titleText = title;
    this.body = body;
    this.confirmLabel = confirmLabel;
    this.onConfirm = onConfirm;
  }

  onOpen() {
    this.titleEl.setText(this.titleText);
    this.contentEl.createEl("p", { text: this.body });
    const row = this.contentEl.createDiv({ cls: "wc-modal-buttons" });
    row.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.close());
    const ok = row.createEl("button", { text: this.confirmLabel, cls: "mod-warning" });
    ok.addEventListener("click", () => {
      this.close();
      this.onConfirm();
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}

class CardHistoryModal extends Modal {
  constructor(plugin, path, nodeId, headerLines) {
    super(plugin.app);
    this.plugin = plugin;
    this.path = path;
    this.nodeId = nodeId;
    this.headerLines = headerLines;
  }

  onOpen() {
    this.titleEl.setText("Edit history");
    const c = this.contentEl;
    for (const l of this.headerLines) c.createDiv({ text: l });
    const info = this.plugin.relay.docFor(this.path);
    if (info && info.doc.share.has(this.nodeId)) {
      c.createEl("h4", { text: "Who typed what" });
      renderAuthored(this.plugin, c, this.plugin.textRunsFor(info, this.nodeId), this.plugin.originNotes(info, this.nodeId));
    }
    c.createEl("h4", { text: "Edits" });
    const rows = [];
    for (const e of this.plugin.allEntries()) {
      if (e.path !== this.path || !e.details) continue;
      for (const d of e.details) {
        if (d.id === this.nodeId || (d.nodes && d.nodes.includes(this.nodeId))) rows.push({ e, d });
      }
    }
    if (!rows.length) {
      c.createDiv({ cls: "wc-sub", text: "No edits recorded" });
      return;
    }
    for (const { e, d } of rows) {
      const row = c.createDiv({ cls: "wc-modal-row" });
      row.createDiv({ text: dateTimeLabel(e.time) });
      row.createDiv({ cls: "wc-sub", text: this.plugin.detailText(d) });
      if (d.oldText) row.createDiv({ cls: "wc-sub", text: "Before: " + d.oldText });
      if (d.newText) row.createDiv({ cls: "wc-sub", text: "After: " + d.newText });
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

// -------------------------------------------------------------------- view

const DETAIL_LABEL = {
  "card-added": "Added",
  "card-edited": "Edited",
  "card-deleted": "Deleted",
  "card-moved": "Moved",
  "edge-added": "Connected",
  "edge-removed": "Disconnected",
};

function shortSummary(e) {
  if (e.status === "D") return "Deleted";
  if (e.kind === "note") {
    const m = /(\d+) lines? added, (\d+) removed/.exec(e.summary || "");
    const counts = m ? "+" + m[1] + " \u2212" + m[2] : "";
    if (e.status === "A") return "Created";
    if (e.status === "R") return "Renamed" + (counts ? " \u00b7 " + counts : "");
    return counts || "Edited";
  }
  if (e.kind === "canvas") return (e.summary || "").replace(/^(New canvas|Renamed) \u00b7 /, "");
  return e.summary || "Changed";
}

class ChangesView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.filterPerson = "";
    this.filterShared = false;
    this.filterText = "";
    this.expanded = new Set();
  }

  getViewType() {
    return VIEW_TYPE;
  }

  getDisplayText() {
    return "Changes";
  }

  getIcon() {
    return "history";
  }

  async onOpen() {
    this.build();
  }

  // Called by the plugin when entries change.
  render() {
    if (!this.listEl) this.build();
    else this.renderList();
  }

  action(parent, icon, label, onClick) {
    const btn = parent.createDiv({ cls: "clickable-icon nav-action-button", attr: { "aria-label": label } });
    setIcon(btn, icon);
    btn.addEventListener("click", onClick);
    return btn;
  }

  build() {
    const p = this.plugin;
    const root = this.containerEl.children[1];
    root.empty();
    root.addClass("wc-panel");

    const header = root.createDiv({ cls: "nav-header" });
    const buttons = header.createDiv({ cls: "nav-buttons-container" });
    this.action(buttons, "save", "Save now", () => p.save(false, true));
    this.action(buttons, "check-check", "Mark all as read", () => {
      p.newSince = Date.now();
      p.data.lastQuit = p.newSince;
      p.persist();
      this.renderList();
    });
    this.filterBtn = this.action(buttons, "filter", "Filter", (ev) => this.filterMenu(ev));
    this.action(buttons, "settings", "Settings", () => {
      this.app.setting.open();
      this.app.setting.openTabById(p.manifest.id);
    });

    const searchWrap = root.createDiv({ cls: "search-input-container wc-search" });
    const search = searchWrap.createEl("input", { type: "search", placeholder: "Search..." });
    search.value = this.filterText;
    search.addEventListener("input", () => {
      this.filterText = search.value.toLowerCase();
      this.renderList();
    });

    this.listEl = root.createDiv({ cls: "wc-list" });
    this.renderList();
  }

  filterMenu(ev) {
    const menu = new Menu();
    const people = new Set();
    for (const e of this.plugin.allEntries()) for (const a of e.authors || []) people.add(a);
    menu.addItem((i) =>
      i.setTitle("Everyone").setChecked(!this.filterPerson).onClick(() => {
        this.filterPerson = "";
        this.renderList();
      })
    );
    for (const name of [...people].sort()) {
      menu.addItem((i) =>
        i.setTitle(name).setChecked(this.filterPerson === name).onClick(() => {
          this.filterPerson = name;
          this.renderList();
        })
      );
    }
    menu.addSeparator();
    menu.addItem((i) =>
      i.setTitle("Shared only").setChecked(this.filterShared).onClick(() => {
        this.filterShared = !this.filterShared;
        this.renderList();
      })
    );
    menu.showAtMouseEvent(ev);
  }

  renderList() {
    const p = this.plugin;
    const list = this.listEl;
    if (!list) return;
    list.empty();
    if (this.filterBtn) this.filterBtn.toggleClass("is-active", !!this.filterPerson || this.filterShared);
    const entries = p
      .allEntries()
      .filter((e) => !this.filterPerson || (e.authors || []).includes(this.filterPerson))
      .filter((e) => !this.filterShared || e.shared)
      .filter((e) => !this.filterText || e.path.toLowerCase().includes(this.filterText))
      .slice()
      .sort((a, b) => b.time - a.time);
    if (!entries.length) {
      list.createDiv({
        cls: "wc-empty",
        text: p.allEntries().length ? "No matches" : "No changes yet",
      });
      return;
    }
    let day = "";
    for (const e of entries) {
      const d = dayLabel(e.time);
      if (d !== day) {
        day = d;
        list.createDiv({ cls: "wc-day", text: d });
      }
      this.renderEntry(list, e);
    }
  }

  renderEntry(list, e) {
    const p = this.plugin;
    const isNew = e.time > p.newSince;
    const row = list.createDiv({ cls: "wc-entry" + (isNew ? " is-new" : "") });
    const icon = row.createDiv({ cls: "wc-entry-icon" });
    setIcon(icon, e.kind === "canvas" ? "layout-dashboard" : e.kind === "note" ? "file-text" : "file");

    const body = row.createDiv({ cls: "wc-entry-body" });
    const title = body.createDiv({ cls: "wc-entry-title" });
    title.createSpan({ cls: "wc-file", text: baseName(e.path) });
    const time = title.createSpan({ cls: "wc-time", text: timeLabel(e.time) });
    time.setAttr("aria-label", e.catchup ? "Synced while Obsidian was closed" : dateTimeLabel(e.time));

    const sub = body.createDiv({ cls: "wc-entry-sub" });
    const authors = e.authors && e.authors.length ? e.authors : e.shared ? [] : [p.relay.myName()];
    for (const a of authors) {
      const dot = sub.createSpan({ cls: "wc-dot" });
      dot.style.background = p.colorForName(a);
    }
    sub.createSpan({ text: (authors.length ? authors.join(", ") + " \u00b7 " : "") + shortSummary(e) });

    const children = [];
    if (e.kind === "note") {
      for (const l of e.lines || []) children.push({ text: l.text, run: () => p.highlightNote(e, [l.line]) });
    } else if (e.kind === "canvas") {
      const moved = (e.details || []).filter((d) => d.type === "card-moved");
      for (const d of e.details || []) {
        if (d.type === "card-moved") continue;
        children.push({
          tag: DETAIL_LABEL[d.type] || "Changed",
          by: authors.length > 1 ? d.by : null,
          text: d.label,
          run: () => p.focusCanvas(e.path, d.nodes || [d.id]),
        });
      }
      if (moved.length) {
        children.push({
          tag: "Moved",
          text: plural(moved.length, "card"),
          run: () => p.focusCanvas(e.path, moved.map((d) => d.id)),
        });
      }
    }

    let kids = null;
    if (children.length) {
      const open = this.expanded.has(e.id);
      const chev = row.createDiv({ cls: "clickable-icon wc-chevron" + (open ? " is-open" : "") });
      setIcon(chev, "chevron-right");
      kids = list.createDiv({ cls: "wc-children" });
      kids.toggle(open);
      for (const c of children) {
        const line = kids.createDiv({ cls: "wc-child" });
        if (c.tag) line.createSpan({ cls: "wc-tag", text: c.tag });
        line.createSpan({ text: c.text });
        if (c.by) line.createSpan({ cls: "wc-by", text: c.by });
        line.addEventListener("click", async () => {
          const ok = await c.run();
          if (!ok) new DiffModal(p, e).open();
        });
      }
      chev.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const nowOpen = !this.expanded.has(e.id);
        if (nowOpen) this.expanded.add(e.id);
        else this.expanded.delete(e.id);
        chev.toggleClass("is-open", nowOpen);
        kids.toggle(nowOpen);
      });
    }

    row.addEventListener("click", () => p.openEntry(e));
    row.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      const menu = new Menu();
      menu.addItem((i) => i.setTitle("Show changes").setIcon("diff").onClick(() => new DiffModal(p, e).open()));
      menu.addItem((i) => i.setTitle("Open").setIcon("file").onClick(() => p.openFile(e.path)));
      if (e.kind === "note") {
        menu.addItem((i) => i.setTitle("Note history").setIcon("history").onClick(() => new NoteHistoryModal(p, e.path).open()));
      }
      if (e.kind !== "file" && !e.remote && p.canRecord) {
        menu.addSeparator();
        menu.addItem((i) =>
          i
            .setTitle(e.status === "D" ? "Restore file" : "Restore this version")
            .setIcon("rotate-ccw")
            .onClick(() => p.confirmRestore(e))
        );
      }
      menu.showAtMouseEvent(ev);
    });
  }
}

class SettingsTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const p = this.plugin;
    const c = this.containerEl;
    c.empty();
    new Setting(c)
      .setName("Author borders")
      .setDesc("Colour canvas cards and connections by who made them.")
      .addToggle((t) => t.setValue(!!p.data.borders).onChange((v) => p.setBorders(v)));
    new Setting(c)
      .setName("Show _meta folder")
      .setDesc("The folder the plugin keeps its notes and shared images in.")
      .addToggle((t) => t.setValue(!!p.data.showMeta).onChange((v) => p.setShowMeta(v)));
    new Setting(c)
      .setName("Folder graph")
      .setDesc("Draw the graph view from folders.")
      .addToggle((t) => t.setValue(p.graphOn()).onChange((v) => p.setFolderGraph(v)));
    const people = [...p.relay.directory()].sort((a, b) => String(a[1]).localeCompare(String(b[1])));
    if (people.length) new Setting(c).setName("Colours").setHeading();
    for (const [id, name] of people) {
      new Setting(c).setName(name || id).addColorPicker((cp) =>
        cp.setValue(p.colorForUser(id)).onChange((v) => {
          p.setUserColor(id, v);
          p.refreshView();
        })
      );
    }
  }
}

// ------------------------------------------------------------------ plugin

class WhatsChanged extends Plugin {
  async onload() {
    this.data = Object.assign(
      { lastHash: null, entries: [], sv: {}, stamps: {}, colors: {}, borders: true, lastQuit: 0 },
      (await this.loadData()) || {}
    );
    this.newSince = this.data.lastQuit || 0;
    this.pending = new Map();
    this.saving = false;
    this.saveAgain = false;
    this.logLines = [];
    this.relay = new RelayReader(this);
    const adapter = this.app.vault.adapter;
    this.canRecord = Platform.isDesktopApp && typeof adapter.getBasePath === "function";
    this.basePath = this.canRecord ? adapter.getBasePath() : null;
    this.meta = emptyMeta();
    this.sharedEntries = [];

    this.registerView(VIEW_TYPE, (leaf) => new ChangesView(leaf, this));
    this.addSettingTab(new SettingsTab(this.app, this));
    this.registerEditorExtension([highlightField, clearOnEscape]);
    this.addRibbonIcon("history", "Changes", () => this.activateView());
    this.addCommand({ id: "open", name: "Open changes", callback: () => this.activateView() });
    this.addCommand({ id: "save-now", name: "Save a snapshot now", callback: () => this.save(false, true) });
    this.addCommand({
      id: "toggle-borders",
      name: "Toggle author borders on canvas cards",
      callback: () => this.setBorders(!this.data.borders),
    });

    this.registerEvent(
      this.app.workspace.on("canvas:node-menu", (menu, node) => {
        try {
          this.addCardMenu(menu, node);
        } catch (e) {
          this.log("card menu failed: " + e);
        }
      })
    );
    this.registerEvent(
      this.app.workspace.on("canvas:edge-menu", (menu, edge) => {
        try {
          this.addEdgeMenu(menu, edge);
        } catch (e) {
          this.log("arrow menu failed: " + e);
        }
      })
    );
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor, info) => {
        const file = info && info.file;
        if (!file) return;
        menu.addItem((i) =>
          i
            .setTitle("Who wrote this line?")
            .setIcon("user")
            .onClick(() => this.whoWroteLine(editor, file))
        );
        menu.addItem((i) =>
          i
            .setTitle("Note history")
            .setIcon("history")
            .onClick(() => new NoteHistoryModal(this, file.path).open())
        );
        if (this.relay.isShared(file.path) && editor.getSelection().trim()) {
          menu.addItem((i) =>
            i
              .setTitle("Move selection to note")
              .setIcon("folder-input")
              .onClick(() => this.pickTarget(file.path, "md", (dst) => this.moveText(file, editor, dst)))
          );
        }
        if (this.relay.isShared(file.path)) {
          menu.addItem((i) =>
            i
              .setTitle("Toggle author colours")
              .setIcon("palette")
              .onClick(() => this.toggleAttribution())
          );
        }
      })
    );
    this.registerEvent(
      this.app.workspace.on("canvas:selection-menu", (menu, canvas) => {
        try {
          this.addSelectionMenu(menu, canvas);
        } catch (e) {
          this.log("selection menu failed: " + e);
        }
      })
    );
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!(file instanceof TFile) || file.extension !== "md") return;
        if (this.relay.isShared(file.path) && !isIgnored(file.path) && this.canSetAuthor(file.path)) {
          menu.addItem((i) =>
            i
              .setTitle("Set note author")
              .setIcon("user-pen")
              .onClick(() => new AuthorPicker(this, (userId) => this.setAuthor(file.path, null, userId)).open())
          );
        }
        menu.addItem((i) =>
          i
            .setTitle("Show note history")
            .setIcon("history")
            .onClick(() => new NoteHistoryModal(this, file.path).open())
        );
      })
    );
    this.addCommand({
      id: "note-history",
      name: "Show history for the current note",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (!checking) new NoteHistoryModal(this, file.path).open();
        return true;
      },
    });

    this.app.workspace.onLayoutReady(() => {
      const touch = (file) => {
        if (file instanceof TFile) this.touch(file.path);
      };
      this.registerEvent(this.app.vault.on("modify", touch));
      this.registerEvent(this.app.vault.on("create", touch));
      this.registerEvent(this.app.vault.on("delete", touch));
      this.registerEvent(this.app.vault.on("rename", touch));
      this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.renamed(file, oldPath)));
      this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.orderRenamed(file, oldPath)));
      this.patchAttachments();
      const hook = () => {
        this.patchExplorer();
        this.patchGraphs();
      };
      this.registerEvent(this.app.workspace.on("layout-change", hook));
      hook();
      this.registerEvent(
        this.app.workspace.on("file-menu", (menu, file) => {
          try {
            this.addOrderMenu(menu, file);
            this.addGraphColorMenu(menu, file);
          } catch (e) {
            this.log("order menu failed: " + e);
          }
        })
      );
      this.registerInterval(window.setInterval(() => this.refreshBorders(), 4000));
      this.registerInterval(window.setInterval(() => this.syncIcons(), 5000));
      this.registerInterval(window.setInterval(() => this.checkVersion(), 60000));
      window.setTimeout(() => this.checkVersion(), 8000);
      this.registerInterval(window.setInterval(() => this.baselineMissing(), 60000));
      this.registerInterval(
        window.setInterval(() => {
          this.data.lastQuit = Date.now();
          this.persist();
        }, 120000)
      );
      window.setTimeout(() => this.startup(), 6000);
    });
    this.log("loaded");
  }

  onunload() {
    window.clearTimeout(this.quietTimer);
    window.clearTimeout(this.maxTimer);
    this.clearBorders();
    this.unpatchExplorer();
    this.unpatchGraphs();
    this.unpatchAttachments();
    this.data.lastQuit = Date.now();
    this.persist();
  }

  // ---- plumbing

  log(msg) {
    const line = new Date().toISOString() + " " + msg;
    this.logLines.push(line);
    try {
      this.app.vault.adapter.append(this.manifest.dir + "/debug.log", line + "\n");
    } catch (e) {
      /* ignore */
    }
  }

  // Settings live beside the plugin folder, not in it, so that an update
  // which replaces the folder does not wipe them.
  dataPath() {
    return this.app.vault.configDir + "/adelynn.json";
  }

  async loadData() {
    try {
      const adapter = this.app.vault.adapter;
      if (await adapter.exists(this.dataPath())) return JSON.parse(await adapter.read(this.dataPath()));
    } catch (e) {
      /* fall back to the old place */
    }
    return super.loadData();
  }

  async saveData(data) {
    await this.app.vault.adapter.write(this.dataPath(), JSON.stringify(data));
  }

  async persist() {
    try {
      await this.saveData(this.data);
    } catch (e) {
      this.log("persist failed: " + e);
    }
  }

  git(args, opts) {
    const allowFail = opts && opts.allowFail;
    if (!this.canRecord) {
      return allowFail ? Promise.resolve({ code: 1, stdout: "" }) : Promise.reject(new Error("Git is not available on this device"));
    }
    return new Promise((resolve, reject) => {
      execFile(
        "git",
        ["-c", "core.quotepath=false", ...args],
        { cwd: this.basePath, maxBuffer: 256 * 1024 * 1024, windowsHide: true, encoding: "utf8" },
        (err, stdout, stderr) => {
          if (err && !allowFail) reject(new Error((stderr || err.message || "").trim()));
          else resolve(allowFail ? { code: err ? err.code || 1 : 0, stdout } : stdout);
        }
      );
    });
  }

  refreshView() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof ChangesView) leaf.view.render();
    }
  }

  async activateView() {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
  }

  // ---- names and colours

  userName(userId) {
    if (!userId) return null;
    return this.relay.directory().get(String(userId)) || String(userId);
  }

  // A colour you picked in the panel wins. Otherwise each person gets the
  // next unused colour from the palette, so no two people share one.
  colorForUser(userId) {
    const id = String(userId);
    const custom = (this.data.customColors || {})[id];
    if (custom) return custom;
    const ids = [...this.relay.directory().keys()].sort();
    const taken = new Set(Object.values(this.data.customColors || {}).map((c) => c.toLowerCase()));
    const free = PALETTE.filter((c) => !taken.has(c.toLowerCase()));
    const pool = free.length ? free : PALETTE;
    const others = ids.filter((x) => !(this.data.customColors || {})[x]);
    const index = Math.max(0, others.indexOf(id));
    return pool[index % pool.length];
  }

  setUserColor(userId, color) {
    this.data.customColors = this.data.customColors || {};
    this.data.customColors[String(userId)] = color;
    this.persist();
    this.refreshBorders();
  }

  colorForName(name) {
    for (const [id, n] of this.relay.directory()) if (n === name) return this.colorForUser(id);
    return "var(--text-faint)";
  }

  whoText(e) {
    if (e.authors && e.authors.length) return e.authors.join(", ");
    return e.shared ? "Someone" : this.relay.myName();
  }

  detailText(d) {
    const verb = DETAIL_VERB[d.type] || "changed";
    return (d.by ? d.by + " " + verb + ": " : verb[0].toUpperCase() + verb.slice(1) + ": ") + d.label;
  }

  // Relay's own per-author text colouring inside the editor.
  toggleAttribution() {
    this.attributionOn = !this.attributionOn;
    const id = "system3-relay:" + (this.attributionOn ? "enable" : "disable") + "-user-attribution";
    const ok = this.app.commands.executeCommandById(id);
    if (!ok) new Notice("Author colours unavailable");
  }

  // ---- recording

  // Fills the feed from Git history that existed before this plugin ran.
  async backfill() {
    const out = await this.git(["log", "--reverse", "--format=%H %ct", this.data.lastHash]);
    const commits = out
      .split("\n")
      .filter(Boolean)
      .map((l) => ({ hash: l.split(" ")[0], time: parseInt(l.split(" ")[1], 10) * 1000 }));
    const have = new Set(this.data.entries.map((e) => e.head));
    const made = [];
    for (let i = 1; i < commits.length; i++) {
      const base = commits[i - 1].hash;
      const head = commits[i].hash;
      if (have.has(head)) continue;
      const changed = parseNameStatus(await this.git(["diff", "--name-status", "-M", "-z", base, head]));
      for (const c of changed) {
        if (isIgnored(c.path)) continue;
        try {
          const entry = await this.buildEntry(base, head, c, null, commits[i].time, false, true);
          if (entry) made.push(entry);
        } catch (e) {
          this.log("backfill entry failed for " + c.path + ": " + e);
        }
      }
    }
    this.data.entries = made.concat(this.data.entries);
    this.data.backfilled = true;
    await this.persist();
    this.log("backfilled " + made.length + " entries");
    this.refreshView();
  }

  touch(path) {
    if (path.endsWith("/" + META_FILE)) {
      window.clearTimeout(this.overrideTimer);
      this.overrideTimer = window.setTimeout(async () => {
        await this.loadOverrides();
        this.refreshBorders();
      }, 500);
    }
    if (path.endsWith("/" + GRAPH_FILE)) {
      window.clearTimeout(this.graphColorTimer);
      this.graphColorTimer = window.setTimeout(() => this.loadGraphColors(), 500);
    }
    if (path.endsWith("/" + ORDER_FILE)) {
      window.clearTimeout(this.orderTimer);
      this.orderTimer = window.setTimeout(() => this.loadOrder(), 500);
    }
    if (path.endsWith("/" + VERSION_FILE)) {
      window.clearTimeout(this.versionTimer);
      this.versionTimer = window.setTimeout(() => this.checkVersion(), 1500);
    }
    if (path.endsWith("/" + ICONS_FILE)) {
      window.clearTimeout(this.iconTimer);
      this.iconTimer = window.setTimeout(() => this.syncIcons(), 800);
    }
    if (path.endsWith("/" + FEED_FILE)) {
      window.clearTimeout(this.feedTimer);
      this.feedTimer = window.setTimeout(async () => {
        await this.loadFeed();
        this.refreshView();
      }, 800);
    }
    if (!this.canRecord) return;
    if (isIgnored(path) || path.startsWith(".")) return;
    if (!this.pending.size) this.log("change seen: " + path);
    const now = Date.now();
    const p = this.pending.get(path);
    if (p) p.last = now;
    else this.pending.set(path, { first: now, last: now });
    window.clearTimeout(this.quietTimer);
    this.quietTimer = window.setTimeout(() => this.save(false), QUIET_MS);
    if (!this.maxTimer) this.maxTimer = window.setTimeout(() => this.save(false), MAX_WAIT_MS);
  }

  async startup() {
    try {
      await this.loadOverrides();
      await this.loadFeed();
      await this.loadOrder();
      await this.loadGraphColors();
      this.refreshView();
      if (!this.canRecord) {
        this.refreshBorders();
        return;
      }
      const inside = await this.git(["rev-parse", "--is-inside-work-tree"], { allowFail: true });
      if (inside.code !== 0) {
        new Notice("No Git history in this vault");
        this.log("not a git repo");
        return;
      }
      if (!this.data.lastHash) {
        await this.commitAll("Adelynn: starting point");
        this.data.lastHash = (await this.git(["rev-parse", "HEAD"])).trim();
        this.baselineMissing();
        await this.persist();
        this.log("baseline at " + this.data.lastHash);
      } else {
        await this.save(true);
      }
      if (!this.data.backfilled) await this.backfill();
      this.refreshBorders();
    } catch (e) {
      this.log("startup failed: " + (e.stack || e));
    }
  }

  async commitAll(message) {
    await this.git(["add", "-A"]);
    const staged = await this.git(["diff", "--cached", "--quiet"], { allowFail: true });
    if (staged.code === 0) return false;
    await this.git(["commit", "-q", "-m", message]);
    return true;
  }

  // Remember how far each device had written, for shared files we have not
  // looked at yet, so the next change can be attributed.
  baselineMissing() {
    try {
      for (const folder of this.relay.folders()) {
        const prefix = folder.path + "/";
        for (const file of this.app.vault.getFiles()) {
          if (!file.path.startsWith(prefix) || kindOf(file.path) === "file") continue;
          if (this.data.sv[file.path]) continue;
          if (this.pending.has(file.path)) continue;
          const info = this.relay.docFor(file.path);
          if (info) this.data.sv[file.path] = this.relay.stateVector(info.doc);
        }
      }
    } catch (e) {
      this.log("baseline failed: " + e);
    }
  }

  async save(catchup, manual) {
    if (!this.canRecord) return;
    if (this.saving) {
      this.saveAgain = true;
      return;
    }
    this.saving = true;
    window.clearTimeout(this.quietTimer);
    window.clearTimeout(this.maxTimer);
    this.maxTimer = null;
    const pending = this.pending;
    this.pending = new Map();
    try {
      const now = Date.now();
      await this.commitAll("save: " + new Date(now).toISOString());
      const head = (await this.git(["rev-parse", "HEAD"])).trim();
      const base = this.data.lastHash;
      if (!base || base === head) {
        this.data.lastHash = head;
        if (manual) new Notice("Nothing new to save");
        return;
      }
      const changed = parseNameStatus(await this.git(["diff", "--name-status", "-M", "-z", base, head]));
      let count = 0;
      const fresh = [];
      for (const c of changed) {
        if (isIgnored(c.path)) continue;
        const stamp = pending.get(c.path) || (c.oldPath && pending.get(c.oldPath));
        try {
          const entry = await this.buildEntry(base, head, c, stamp, now, catchup);
          if (entry) {
            this.data.entries.push(entry);
            fresh.push(entry);
            count++;
          }
        } catch (e) {
          this.log("entry failed for " + c.path + ": " + (e.stack || e));
        }
      }
      if (this.data.entries.length > MAX_ENTRIES) this.data.entries = this.data.entries.slice(-MAX_ENTRIES);
      this.data.lastHash = head;
      await this.persist();
      this.log("saved " + head.slice(0, 7) + " with " + count + " entries" + (catchup ? " (catch-up)" : ""));
      if (manual) new Notice("Saved " + plural(count, "change"));
      this.publish(fresh).catch((e) => this.log("publish failed: " + (e.stack || e)));
      this.refreshView();
    } catch (e) {
      // Put the timestamps back so the next attempt still has them.
      for (const [k, v] of pending) if (!this.pending.has(k)) this.pending.set(k, v);
      this.log("save failed: " + (e.stack || e));
      if (manual) new Notice("Save failed");
    } finally {
      this.saving = false;
      if (this.saveAgain) {
        this.saveAgain = false;
        window.setTimeout(() => this.save(false), 2000);
      }
    }
  }

  async buildEntry(base, head, c, stamp, now, catchup, historic) {
    const { status, path, oldPath } = c;
    const kind = kindOf(path);
    const shared = this.relay.isShared(path);
    const entry = {
      id: head.slice(0, 7) + ":" + path,
      time: stamp ? stamp.last : now,
      since: stamp ? stamp.first : null,
      base,
      head,
      path,
      oldPath: oldPath || null,
      kind,
      status,
      shared,
      authors: [],
      summary: "",
      catchup: !!catchup && !stamp,
    };
    const me = this.relay.myName();
    const info = status === "D" || historic ? null : this.relay.docFor(path);
    const prev = historic ? null : this.data.sv[path] || (oldPath && this.data.sv[oldPath]) || null;
    const cmap = info ? this.relay.clientMap(info.doc) : new Map();
    const authors = new Set();

    if (status === "D") {
      entry.summary = "Deleted";
      if (!historic) delete this.data.sv[path];
    } else if (kind === "note") {
      const diff = await this.git(["diff", "-U0", "-M", base, head, "--", oldPath || path, path]);
      const { added, removed } = parseAddedLines(diff);
      const preview = (added.find((a) => a.text.trim()) || { text: "" }).text.trim();
      const parts = [];
      if (status === "A") parts.push("New note");
      if (status === "R") parts.push("Renamed from " + baseName(oldPath));
      if (added.length || removed) {
        parts.push(plural(added.length, "line") + " added, " + removed + " removed");
      }
      entry.summary = parts.join(" · ") + (preview ? ": " + (preview.length > 80 ? preview.slice(0, 80) + "..." : preview) : "");
      const shown = added.filter((a) => a.text.trim());
      entry.lines = shown.slice(0, 40).map((a) => ({ line: a.line, text: a.text.trim().slice(0, 200) }));
      if (shown.length > 40) entry.moreLines = shown.length - 40;
      if (info && info.doc.share.has("contents")) {
        const t = this.relay.textInfo(info.doc.getText("contents"), cmap, prev);
        for (const u of t.fresh) authors.add(this.userName(u));
      }
    } else if (kind === "canvas") {
      const oldData = status === "A" ? {} : safeJson(await this.git(["show", base + ":" + (oldPath || path)]));
      const newData = safeJson(await this.git(["show", head + ":" + path]));
      const details = diffCanvas(oldData, newData);
      if (status === "M" && !details.length) {
        if (info) this.data.sv[path] = this.relay.stateVector(info.doc);
        return null; // only formatting changed
      }
      const stamps = (this.data.stamps[path] = this.data.stamps[path] || {});
      for (const d of details) {
        if (info) this.attributeDetail(d, info.doc, cmap, prev);
        if (d.by) authors.add(d.by);
        if (d.type === "card-added") {
          stamps[d.id] = Object.assign(stamps[d.id] || {}, { placedAt: entry.time, placedBy: d.by || null });
        } else if (d.type === "card-edited" && d.textChanged) {
          stamps[d.id] = Object.assign(stamps[d.id] || {}, { textAt: entry.time, textBy: d.by || null });
        } else if (d.type === "card-deleted") {
          delete stamps[d.id];
        }
      }
      entry.details = details.slice(0, 400);
      entry.summary = (status === "A" ? "New canvas · " : status === "R" ? "Renamed · " : "") + canvasSummary(details);
    } else {
      entry.summary = status === "A" ? "Added" : status === "R" ? "Renamed from " + baseName(oldPath) : "Replaced";
    }

    if (info) this.data.sv[path] = this.relay.stateVector(info.doc);
    if (oldPath && oldPath !== path && !historic) {
      delete this.data.sv[oldPath];
      if (this.data.stamps[oldPath]) {
        this.data.stamps[path] = Object.assign(this.data.stamps[oldPath], this.data.stamps[path] || {});
        delete this.data.stamps[oldPath];
      }
    }
    entry.authors = [...authors].filter(Boolean);
    if (!entry.authors.length && !shared) entry.authors = [me];
    return entry;
  }

  attributeDetail(d, doc, cmap, prev) {
    try {
      if (d.type === "edge-added") {
        if (!doc.share.has("edges")) return;
        const m = this.relay.mapItemInfo(doc.getMap("edges"), d.id, cmap, prev);
        if (m) d.by = this.userName(m.lastBy);
        return;
      }
      if (d.type === "card-deleted" || d.type === "edge-removed") return;
      if (!doc.share.has("nodes")) return;
      const m = this.relay.mapItemInfo(doc.getMap("nodes"), d.id, cmap, prev);
      if (d.type === "card-edited" && d.textChanged && doc.share.has(d.id)) {
        const t = this.relay.textInfo(doc.getText(d.id), cmap, prev);
        if (t.fresh.size) {
          d.by = [...t.fresh].map((u) => this.userName(u)).join(", ");
          return;
        }
      }
      if (!m) return;
      if (d.type === "card-added") d.by = this.userName(m.placedBy || m.lastBy);
      else if (m.fresh || !prev) d.by = this.userName(m.lastBy);
    } catch (e) {
      this.log("attribute failed: " + e);
    }
  }

  // ---- opening changes

  findLeaf(path) {
    let found = null;
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (!found && leaf.view && leaf.view.file && leaf.view.file.path === path) found = leaf;
    });
    return found;
  }

  async openFile(path) {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      new Notice("File no longer exists");
      return null;
    }
    let leaf = this.findLeaf(path);
    if (!leaf) {
      leaf = this.app.workspace.getLeaf(false);
      await leaf.openFile(file);
    }
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    return leaf;
  }

  async openEntry(e) {
    try {
      if (e.status === "D") {
        new DiffModal(this, e).open();
        return;
      }
      if (e.kind === "canvas") {
        const ids = [];
        for (const d of e.details || []) {
          if (d.type === "card-deleted") continue;
          if (d.nodes) ids.push(...d.nodes);
          else ids.push(d.id);
        }
        const ok = await this.focusCanvas(e.path, ids);
        if (!ok) new DiffModal(this, e).open();
        return;
      }
      if (e.kind === "note") {
        const ok = await this.highlightNote(e);
        if (!ok) new DiffModal(this, e).open();
        return;
      }
      await this.openFile(e.path);
    } catch (err) {
      this.log("open failed: " + (err.stack || err));
      new Notice("Couldn't open change");
    }
  }

  async highlightNote(e, onlyLines) {
    // Entries from the shared feed have no Git history here, so match on text.
    const loose = !!e.remote || !this.canRecord;
    const key = (t) => (loose ? t.trim().slice(0, 200) : t);
    let added;
    if (loose) {
      added = (e.lines || []).map((l) => ({ line: l.line, text: l.text }));
    } else {
      const diff = await this.git(["diff", "-U0", "-M", e.base, e.head, "--", e.oldPath || e.path, e.gitPath || e.path]);
      added = parseAddedLines(diff).added.filter((a) => a.text.trim());
    }
    if (onlyLines) added = added.filter((a) => onlyLines.includes(a.line));
    if (!added.length) return false;
    const leaf = await this.openFile(e.path);
    if (!leaf) return true;
    const editor = leaf.view && leaf.view.editor;
    const cm = editor && editor.cm;
    if (!cm) return false;
    const doc = cm.state.doc;
    const used = new Set();
    const byText = new Map();
    for (let i = 1; i <= doc.lines; i++) {
      const t = key(doc.line(i).text);
      if (!byText.has(t)) byText.set(t, []);
      byText.get(t).push(i);
    }
    for (const a of added) {
      if (a.line <= doc.lines && key(doc.line(a.line).text) === a.text && !used.has(a.line)) {
        used.add(a.line);
        continue;
      }
      const candidates = (byText.get(a.text) || []).filter((n) => !used.has(n));
      if (candidates.length) used.add(candidates[0]);
    }
    if (!used.size) return false;
    const lines = [...used].sort((x, y) => x - y);
    const ranges = lines.map((n) => Decoration.line({ class: "wc-hl" }).range(doc.line(n).from));
    cm.dispatch({
      effects: [
        setHighlight.of(Decoration.set(ranges, true)),
        EditorView.scrollIntoView(doc.line(lines[0]).from, { y: "center" }),
      ],
    });
    if (used.size < added.length) {
      new Notice("Part of this change was edited later");
    }
    return true;
  }

  async focusCanvas(path, ids) {
    const leaf = await this.openFile(path);
    if (!leaf) return true;
    for (let attempt = 0; attempt < 10; attempt++) {
      const canvas = leaf.view && leaf.view.canvas;
      if (canvas && canvas.nodes && canvas.nodes.size) {
        const nodes = [...new Set(ids)].map((id) => canvas.nodes.get(id)).filter(Boolean);
        if (!nodes.length) return false;
        try {
          canvas.deselectAll();
          for (const n of nodes) canvas.select(n);
          canvas.zoomToSelection();
        } catch (e) {
          this.log("canvas focus failed: " + e);
          return false;
        }
        return true;
      }
      await new Promise((r) => window.setTimeout(r, 150));
    }
    return false;
  }

  // ---- restore

  confirmRestore(e) {
    const deleted = e.status === "D";
    const body =
      (deleted
        ? "This puts back " + baseName(e.path) + " as it was before it was deleted."
        : "This replaces " + baseName(e.path) + " with how it looked after the save at " + dateTimeLabel(e.time) + ".") +
      (e.shared ? " It is in a shared folder, so your friends will get the restored version too." : "") +
      " The current version stays in the history, so you can undo this the same way.";
    new ConfirmModal(this.app, "Restore " + baseName(e.path) + "?", body, "Restore", () => this.restore(e)).open();
  }

  async restore(e) {
    try {
      const spec = e.status === "D" ? e.base + ":" + (e.oldPath || e.path) : e.head + ":" + (e.gitPath || e.path);
      const content = await this.git(["show", spec]);
      const file = this.app.vault.getAbstractFileByPath(e.path);
      if (file instanceof TFile) await this.app.vault.modify(file, content);
      else await this.app.vault.create(e.path, content);
      new Notice("Restored " + baseName(e.path) + ".");
    } catch (err) {
      this.log("restore failed: " + (err.stack || err));
      new Notice("Restore failed");
    }
  }

  // ---- right-click: canvas card

  cardInfo(path, nodeId) {
    const lines = [];
    const stamp = (this.data.stamps[path] || {})[nodeId] || {};
    const info = this.relay.docFor(path);
    let placedBy = stamp.placedBy || null;
    let placedAt = stamp.placedAt || null;
    if (info) {
      const cmap = this.relay.clientMap(info.doc);
      const ynodes = info.doc.share.has("nodes") ? info.doc.getMap("nodes") : null;
      const who = this.placedBy(info, cmap, ynodes, nodeId);
      if (who) placedBy = this.userName(who);
      placedAt = this.placedAt(info, path, nodeId);
      if (info.doc.share.has(nodeId)) {
        const shares = this.cardShares(info, cmap, ynodes, nodeId);
        const total = Object.values(shares).reduce((a, b) => a + b, 0);
        if (total) {
          const text = Object.entries(shares)
            .sort((a, b) => b[1] - a[1])
            .map(([u, w]) => this.userName(u) + " " + Math.round((w / total) * 100) + "%");
          lines.push("Text · " + text.join(", "));
        }
      }
    }
    lines.unshift("Placed by " + (placedBy || "N/A") + " · " + (placedAt ? dateTimeLabel(placedAt) : "N/A"));
    if (stamp.textAt) lines.push("Edited by " + (stamp.textBy || "N/A") + " · " + dateTimeLabel(stamp.textAt));
    return lines;
  }

  // Lines for the history window about where a card or note came from.
  originNotes(info, nodeId) {
    const notes = [];
    if (!info) return notes;
    const guid = info.obj.guid;
    const card = nodeId ? (this.meta.cards.get(guid) || new Map()).get(nodeId) : null;
    if (card && card.from) notes.push("Moved from " + baseName(card.from) + " · " + dateTimeLabel(card.at));
    const set = this.setFor(guid, nodeId);
    if (set) notes.push("Author set by " + (this.userName(set.by) || "N/A") + " · " + dateTimeLabel(set.at));
    return notes;
  }

  addCardMenu(menu, node) {
    const view = node.canvas && node.canvas.view;
    const path = view && view.file && view.file.path;
    if (!path) return;
    const lines = this.cardInfo(path, node.id);
    menu.addSeparator();
    for (const l of lines) menu.addItem((i) => i.setTitle(l).setIcon("user").setDisabled(true));
    menu.addItem((i) =>
      i
        .setTitle("Edit history")
        .setIcon("history")
        .onClick(() => new CardHistoryModal(this, path, node.id, lines).open())
    );
    if (!this.relay.isShared(path)) return;
    menu.addItem((i) =>
      i
        .setTitle("Move to canvas")
        .setIcon("folder-input")
        .onClick(() => this.pickTarget(path, "canvas", (dst) => this.moveCards(path, [node.id], dst)))
    );
    if (this.canSetAuthor(path)) {
      menu.addItem((i) =>
        i
          .setTitle("Set author")
          .setIcon("user-pen")
          .onClick(() => new AuthorPicker(this, (userId) => this.setAuthor(path, [node.id], userId)).open())
      );
    }
  }

  addSelectionMenu(menu, canvas) {
    const path = canvas && canvas.view && canvas.view.file && canvas.view.file.path;
    if (!path || !this.relay.isShared(path) || !canvas.selection) return;
    const ids = [...canvas.selection].filter((item) => item && item.nodeEl).map((item) => item.id);
    const edgeIds = [...canvas.selection].filter((item) => item && !item.nodeEl && item.path).map((item) => item.id);
    if (!ids.length) {
      if (edgeIds.length && this.canSetAuthor(path)) {
        menu.addItem((i) =>
          i
            .setTitle("Set author for " + plural(edgeIds.length, "arrow"))
            .setIcon("user-pen")
            .onClick(() => new AuthorPicker(this, (userId) => this.setAuthor(path, edgeIds, userId)).open())
        );
      }
      return;
    }
    menu.addItem((i) =>
      i
        .setTitle("Move " + plural(ids.length, "card") + " to canvas")
        .setIcon("folder-input")
        .onClick(() => this.pickTarget(path, "canvas", (dst) => this.moveCards(path, ids, dst)))
    );
    if (this.canSetAuthor(path)) {
      menu.addItem((i) =>
        i
          .setTitle("Set author for " + plural(ids.length, "card") + (edgeIds.length ? " and " + plural(edgeIds.length, "arrow") : ""))
          .setIcon("user-pen")
          .onClick(() => new AuthorPicker(this, (userId) => this.setAuthor(path, ids.concat(edgeIds), userId)).open())
      );
    }
  }

  // Who added an arrow: a hand-set author wins, otherwise whoever drew it.
  edgeAuthor(info, cmap, id) {
    const set = this.setFor(info.obj.guid, id);
    if (set) return set.u;
    if (!info.doc.share.has("edges")) return null;
    const m = this.relay.mapItemInfo(info.doc.getMap("edges"), id, cmap, null);
    return m ? m.placedBy || m.lastBy : null;
  }

  addEdgeMenu(menu, edge) {
    const view = edge.canvas && edge.canvas.view;
    const path = view && view.file && view.file.path;
    if (!path || !this.relay.isShared(path)) return;
    const info = this.relay.docFor(path);
    const who = info ? this.edgeAuthor(info, this.relay.clientMap(info.doc), edge.id) : null;
    menu.addSeparator();
    menu.addItem((i) => i.setTitle("Added by " + (who ? this.userName(who) : "N/A")).setIcon("user").setDisabled(true));
    if (this.canSetAuthor(path)) {
      menu.addItem((i) =>
        i
          .setTitle("Set author")
          .setIcon("user-pen")
          .onClick(() => new AuthorPicker(this, (userId) => this.setAuthor(path, [edge.id], userId)).open())
      );
    }
  }

  // ---- shared feed: recent changes to shared files, kept in a synced note
  // so phones and friends see them. One JSON object per line, so two
  // computers adding entries at once still merge cleanly.

  relPath(path) {
    const f = this.relay.folderFor(path);
    return f ? path.slice(f.path.length + 1) : path;
  }

  // Identifies a change by what it did, so the same change recorded on two
  // computers is only listed once.
  sigFor(e) {
    let items = "";
    if (e.kind === "canvas") items = (e.details || []).map((d) => d.type + ":" + d.id).sort().join(",");
    else if (e.kind === "note") items = (e.lines || []).map((l) => l.text).join("\n");
    return hashString(this.relPath(e.path) + "|" + e.status + "|" + items);
  }

  async readFeed(folder) {
    const file = this.app.vault.getAbstractFileByPath(folder.path + "/" + FEED_FILE);
    if (!(file instanceof TFile)) return { file: null, entries: [] };
    const entries = [];
    try {
      const text = await this.app.vault.read(file);
      for (const line of text.split("\n")) {
        if (line[0] !== "{") continue;
        try {
          const e = JSON.parse(line);
          if (e && e.sig && e.path && e.time) entries.push(e);
        } catch (err) {
          /* skip a damaged line */
        }
      }
    } catch (e) {
      this.log("feed unreadable: " + e);
    }
    return { file, entries };
  }

  async loadFeed() {
    const all = [];
    for (const folder of this.relay.folders()) {
      const { entries } = await this.readFeed(folder);
      for (const e of entries) {
        all.push(
          Object.assign({}, e, {
            id: "feed:" + folder.path + ":" + e.sig + ":" + e.time,
            path: this.currentPath(folder.path + "/" + e.path),
            oldPath: e.oldPath ? folder.path + "/" + e.oldPath : null,
            shared: true,
            remote: true,
          })
        );
      }
    }
    this.sharedEntries = all;
  }

  // Everything to show: what this device recorded, plus shared-feed entries
  // it did not record itself.
  allEntries() {
    const local = this.data.entries;
    if (!this.sharedEntries.length) return local;
    const mine = new Set(local.filter((e) => e.shared).map((e) => this.sigFor(e)));
    return local.concat(this.sharedEntries.filter((e) => !mine.has(e.sig)));
  }

  async publish(entries) {
    const byFolder = new Map();
    for (const e of entries) {
      if (!e.shared) continue;
      const folder = this.relay.folderFor(e.path);
      if (!folder) continue;
      if (!byFolder.has(folder)) byFolder.set(folder, []);
      byFolder.get(folder).push(e);
    }
    for (const [folder, list] of byFolder) {
      const { file, entries: existing } = await this.readFeed(folder);
      const cut = (t) => (typeof t === "string" && t.length > 300 ? t.slice(0, 300) + "..." : t);
      const add = [];
      for (const e of list) {
        const sig = this.sigFor(e);
        const dup = existing.concat(add).some((x) => x.sig === sig && Math.abs(x.time - e.time) < 30 * 60 * 1000);
        if (dup) continue;
        add.push({
          sig,
          time: e.time,
          since: e.since || null,
          path: this.relPath(e.path),
          oldPath: e.oldPath ? this.relPath(e.oldPath) : null,
          kind: e.kind,
          status: e.status,
          authors: e.authors || [],
          summary: e.summary,
          catchup: !!e.catchup,
          by: this.relay.myId(),
          lines: (e.lines || []).slice(0, 20),
          moreLines: (e.moreLines || 0) + Math.max(0, (e.lines || []).length - 20) || undefined,
          details: (e.details || []).slice(0, 60).map((d) => ({
            type: d.type,
            id: d.id,
            label: d.label,
            by: d.by,
            nodes: d.nodes,
            textChanged: d.textChanged,
            oldText: cut(d.oldText),
            newText: cut(d.newText),
          })),
        });
      }
      if (!add.length) continue;
      const lines = existing.concat(add).slice(-FEED_MAX).map((e) => JSON.stringify(e));
      const body = FEED_HEADER + "\n\n```json\n" + lines.join("\n") + "\n```\n";
      if (file) {
        await this.app.vault.modify(file, body);
      } else {
        const dir = folder.path + "/" + FEED_FILE.split("/")[0];
        if (!this.app.vault.getAbstractFileByPath(dir)) await this.app.vault.createFolder(dir);
        await this.app.vault.create(folder.path + "/" + FEED_FILE, body);
      }
      this.log("published " + add.length + " to " + folder.path + "/" + FEED_FILE);
    }
    await this.loadFeed();
  }

  // ---- authorship records, shared through a note in each shared folder.
  // One JSON object per line, added to and never rewritten, so several
  // devices can add records at once. Records are tied to Relay's permanent
  // file id, so they survive renames and folder moves.
  //   owner: who may set authors by hand
  //   range: a stretch of text (by Relay's internal ids) and who wrote it
  //   card:  who placed a card and when, carried over from a move
  //   set:   an author set by hand for a card or a whole note

  metaFile(folder) {
    return this.app.vault.getAbstractFileByPath(folder.path + "/" + META_FILE);
  }

  async loadOverrides() {
    const meta = emptyMeta();
    for (const folder of this.relay.folders()) {
      const file = this.metaFile(folder);
      if (!(file instanceof TFile)) continue;
      let text = "";
      try {
        text = await this.app.vault.read(file);
      } catch (e) {
        continue;
      }
      for (const line of text.split("\n")) {
        if (line[0] !== "{") continue;
        let r;
        try {
          r = JSON.parse(line);
        } catch (e) {
          continue;
        }
        if (r.t === "owner") {
          if (!meta.owner.has(folder.path)) meta.owner.set(folder.path, r.u);
        } else if (r.t === "range") {
          const byClient = getOrMake(getOrMake(meta.ranges, r.g), r.k);
          const list = byClient.get(r.c) || [];
          list.push({ a: r.a, b: r.b, u: r.u });
          byClient.set(r.c, list);
        } else if (r.t === "card") {
          getOrMake(meta.cards, r.g).set(r.n, r);
        } else if (r.t === "set") {
          const sets = getOrMake(meta.sets, r.g);
          const key = r.n || "";
          const current = sets.get(key);
          if (!current || current.at <= r.at) sets.set(key, r);
        }
      }
    }
    for (const byKey of meta.ranges.values()) {
      for (const byClient of byKey.values()) {
        for (const list of byClient.values()) list.sort((x, y) => x.a - y.a);
      }
    }
    this.meta = meta;
  }

  async appendMeta(folder, records) {
    if (!records.length) return;
    const fence = String.fromCharCode(96).repeat(3);
    const lines = records.map((r) => JSON.stringify(r)).join("\n");
    const file = this.metaFile(folder);
    if (file instanceof TFile) {
      const text = await this.app.vault.read(file);
      const at = text.lastIndexOf("\n" + fence);
      const body = at >= 0 ? text.slice(0, at) + "\n" + lines + text.slice(at) : text + "\n" + lines + "\n";
      await this.app.vault.modify(file, body);
    } else {
      await this.ensureFolder(folder.path + "/" + META_FILE.split("/")[0]);
      const owner = JSON.stringify({ t: "owner", u: this.relay.myId() });
      await this.app.vault.create(
        folder.path + "/" + META_FILE,
        META_HEADER + "\n\n" + fence + "json\n" + owner + "\n" + lines + "\n" + fence + "\n"
      );
    }
    await this.loadOverrides();
    this.refreshBorders();
  }

  async ensureFolder(path) {
    if (!path) return;
    let current = "";
    for (const part of path.split("/")) {
      current = current ? current + "/" + part : part;
      if (!this.app.vault.getAbstractFileByPath(current)) await this.app.vault.createFolder(current);
    }
  }

  // Only the person who created the authorship file may set authors by hand.
  canSetAuthor(path) {
    const folder = this.relay.folderFor(path);
    if (!folder) return false;
    const owner = this.meta.owner.get(folder.path);
    return !owner || owner === this.relay.myId();
  }

  // nodeId null means the whole note.
  setFor(guid, nodeId) {
    const sets = this.meta.sets.get(guid);
    const r = sets && sets.get(nodeId || "");
    return r && r.u ? r : null;
  }

  // The live text of a card or note as pieces, each with its author.
  // key is "contents" for a note or the card id for a card.
  pieces(info, key, cmap) {
    const doc = info.doc;
    if (!doc.share.has(key)) return [];
    const guid = info.obj.guid;
    const set = this.setFor(guid, key === "contents" ? null : key);
    const setPoint = set && set.sv && Object.keys(set.sv).length ? set.sv : null;
    const byKey = this.meta.ranges.get(guid);
    const byClient = byKey && byKey.get(key);
    const out = [];
    for (let it = doc.getText(key)._start; it; it = it.right) {
      if (it.deleted) continue;
      const str = it.content && typeof it.content.str === "string" ? it.content.str : null;
      const client = it.id.client;
      const start = it.id.clock;
      const length = it.length;
      const base = cmap.get(String(client)) || null;
      const push = (x, y, user) => {
        if (y > x) out.push({ user, len: y - x, text: str ? str.slice(x, y) : "" });
      };
      if (set && !(setPoint && this.relay.isFresh(it, setPoint))) {
        push(0, length, set.u);
        continue;
      }
      const ranges = byClient && byClient.get(client);
      if (!ranges) {
        push(0, length, base);
        continue;
      }
      let pos = start;
      for (const r of ranges) {
        if (r.b <= pos) continue;
        if (r.a >= start + length) break;
        if (r.a > pos) push(pos - start, r.a - start, base);
        const x = Math.max(r.a, pos);
        const y = Math.min(r.b, start + length);
        push(x - start, y - start, r.u);
        pos = y;
      }
      push(pos - start, length, base);
    }
    return out;
  }

  textRunsFor(info, key) {
    const runs = [];
    for (const p of this.pieces(info, key, this.relay.clientMap(info.doc))) {
      if (!p.text) continue;
      const last = runs[runs.length - 1];
      if (last && last.user === p.user) last.text += p.text;
      else runs.push({ user: p.user, text: p.text });
    }
    return runs;
  }

  placedBy(info, cmap, ynodes, id) {
    const guid = info.obj.guid;
    const set = this.setFor(guid, id);
    if (set) return set.u;
    const card = (this.meta.cards.get(guid) || new Map()).get(id);
    if (card && card.u) return card.u;
    if (!ynodes) return null;
    const m = this.relay.mapItemInfo(ynodes, id, cmap, null);
    return m ? m.placedBy || m.lastBy : null;
  }

  placedAt(info, path, id) {
    const card = (this.meta.cards.get(info.obj.guid) || new Map()).get(id);
    if (card && card.pa) return card.pa;
    const stamp = (this.data.stamps[path] || {})[id];
    return (stamp && stamp.placedAt) || null;
  }

  // Weighted authorship of a card: { userId: weight }.
  cardShares(info, cmap, ynodes, id) {
    const shares = {};
    for (const p of this.pieces(info, id, cmap)) {
      if (p.user) shares[p.user] = (shares[p.user] || 0) + p.len;
    }
    if (Object.keys(shares).length) return shares;
    const who = this.placedBy(info, cmap, ynodes, id);
    return who ? { [who]: 1 } : {};
  }

  // userId null clears the hand-set author.
  async setAuthor(path, nodeIds, userId) {
    try {
      if (!this.canSetAuthor(path)) return;
      const folder = this.relay.folderFor(path);
      const info = this.relay.docFor(path);
      if (!folder || !info || !info.obj.guid) {
        new Notice("Open the file first");
        return;
      }
      const at = Date.now();
      const sv = this.relay.stateVector(info.doc);
      const records = (nodeIds || [null]).map((n) => ({ t: "set", g: info.obj.guid, n, u: userId, sv, by: this.relay.myId(), at }));
      await this.appendMeta(folder, records);
      new Notice(userId ? "Author set to " + this.userName(userId) : "Author reset");
    } catch (e) {
      this.log("set author failed: " + (e.stack || e));
      new Notice("Couldn't set author");
    }
  }

  // ---- moving cards and text while keeping who wrote them

  async waitFor(check, ms) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      let value = null;
      try {
        value = check();
      } catch (e) {
        value = null;
      }
      if (value) return value;
      await sleep(250);
    }
    return null;
  }

  // The parts of a text's internal items that cover [from, to).
  spanItems(ytext, from, to) {
    const out = [];
    let pos = 0;
    for (let it = ytext._start; it; it = it.right) {
      if (it.deleted) continue;
      const s = pos;
      const e = pos + it.length;
      pos = e;
      if (e <= from) continue;
      if (s >= to) break;
      const x = Math.max(s, from);
      const y = Math.min(e, to);
      out.push({ c: it.id.client, a: it.id.clock + (x - s), b: it.id.clock + (y - s), off: x - from });
    }
    return out;
  }

  // Authors of the source text, as [{ user, len }], for the span [from, to).
  runsIn(info, key, cmap, from, to) {
    const runs = [];
    let pos = 0;
    for (const p of this.pieces(info, key, cmap)) {
      const s = pos;
      const e = pos + p.len;
      pos = e;
      if (e <= from) continue;
      if (s >= to) break;
      runs.push({ user: p.user, len: Math.min(e, to) - Math.max(s, from) });
    }
    return runs;
  }

  // Pairs the source authors with the destination's new items, giving the
  // range records that say who really wrote each stretch.
  rangesFromRuns(runs, items, cmap) {
    const out = [];
    for (const it of items) {
      let off = it.off;
      let a = it.a;
      while (a < it.b) {
        let acc = 0;
        let run = null;
        for (const r of runs) {
          if (off < acc + r.len) {
            run = r;
            break;
          }
          acc += r.len;
        }
        if (!run) break;
        const take = Math.min(it.b - a, acc + run.len - off);
        if (run.user && run.user !== cmap.get(String(it.c))) {
          const last = out[out.length - 1];
          if (last && last.c === it.c && last.b === a && last.u === run.user) last.b = a + take;
          else out.push({ c: it.c, a, b: a + take, u: run.user });
        }
        a += take;
        off += take;
      }
    }
    return out;
  }

  // Lets the user choose an existing file in the same shared folder, or
  // name a new one. Calls back with the destination path.
  pickTarget(srcPath, ext, onPick) {
    const folder = this.relay.folderFor(srcPath);
    if (!folder) return;
    const prefix = folder.path + "/";
    const items = this.app.vault
      .getFiles()
      .filter((f) => f.extension === ext && f.path.startsWith(prefix) && f.path !== srcPath && !isIgnored(f.path))
      .map((f) => ({ label: f.path.slice(prefix.length).replace(/\.(md|canvas)$/i, ""), path: f.path }))
      .sort((a, b) => a.label.localeCompare(b.label));
    const kind = ext === "canvas" ? "canvas" : "note";
    items.push({ label: "New " + kind + "...", create: true });
    new TargetPicker(this.app, items, "Move to", (item) => {
      if (!item.create) {
        onPick(item.path);
        return;
      }
      new NamePrompt(this.app, "New " + kind, "Folder/Name", (name) => {
        const clean = name.replace(/\.(md|canvas)$/i, "").replace(/^\/+|\/+$/g, "");
        onPick(prefix + clean + "." + ext);
      }).open();
    }).open();
  }

  async moveCards(srcPath, ids, dstPath) {
    const vault = this.app.vault;
    try {
      const srcFile = vault.getAbstractFileByPath(srcPath);
      const srcInfo = this.relay.docFor(srcPath);
      const dstFolder = this.relay.folderFor(dstPath);
      if (!(srcFile instanceof TFile) || !srcInfo || !srcInfo.obj.guid || !dstFolder) {
        new Notice("Couldn't read this canvas");
        return;
      }
      const srcLeaf = this.findLeaf(srcPath);
      const srcCanvas = srcLeaf && srcLeaf.view && srcLeaf.view.canvas;
      if (srcCanvas && srcCanvas.requestSave) {
        srcCanvas.requestSave();
        await sleep(600);
      }
      const srcData = safeJson(await vault.read(srcFile));
      const idSet = new Set(ids);
      const nodes = (srcData.nodes || []).filter((n) => idSet.has(n.id));
      if (!nodes.length) return;
      const edges = (srcData.edges || []).filter((e) => idSet.has(e.fromNode) && idSet.has(e.toNode));

      // Who placed and typed each card, read before anything changes.
      const cmapS = this.relay.clientMap(srcInfo.doc);
      const ynodesS = srcInfo.doc.share.has("nodes") ? srcInfo.doc.getMap("nodes") : null;
      const carried = nodes.map((n) => ({
        id: n.id,
        text: typeof n.text === "string" ? n.text : "",
        placedBy: this.placedBy(srcInfo, cmapS, ynodesS, n.id),
        placedAt: this.placedAt(srcInfo, srcPath, n.id),
        runs: this.pieces(srcInfo, n.id, cmapS).map((p) => ({ user: p.user, len: p.len })),
      }));

      // Add the cards to the destination, to the right of what is there.
      let dstFile = vault.getAbstractFileByPath(dstPath);
      const created = !(dstFile instanceof TFile);
      const dstOriginal = created ? null : await vault.read(dstFile);
      const dstData = created ? {} : safeJson(dstOriginal);
      dstData.nodes = dstData.nodes || [];
      dstData.edges = dstData.edges || [];
      let dx = 0;
      let dy = 0;
      if (dstData.nodes.length) {
        const maxX = Math.max(...dstData.nodes.map((n) => n.x + (n.width || 0)));
        const minY = Math.min(...dstData.nodes.map((n) => n.y));
        dx = maxX + 300 - Math.min(...nodes.map((n) => n.x));
        dy = minY - Math.min(...nodes.map((n) => n.y));
      }
      const taken = new Set(dstData.nodes.map((n) => n.id).concat(dstData.edges.map((e) => e.id)));
      const idMap = new Map();
      for (const n of nodes) {
        const id = taken.has(n.id) ? randomId() : n.id;
        idMap.set(n.id, id);
        dstData.nodes.push(Object.assign({}, n, { id, x: n.x + dx, y: n.y + dy }));
      }
      for (const e of edges) {
        dstData.edges.push(
          Object.assign({}, e, {
            id: taken.has(e.id) ? randomId() : e.id,
            fromNode: idMap.get(e.fromNode),
            toNode: idMap.get(e.toNode),
          })
        );
      }
      const body = JSON.stringify(dstData, null, "\t");
      if (created) {
        await this.ensureFolder(folderOf(dstPath));
        dstFile = await vault.create(dstPath, body);
      } else {
        await vault.modify(dstFile, body);
      }

      // Wait until Relay has taken the new cards in, so their ids exist.
      const dstInfo = await this.waitFor(() => {
        const info = this.relay.docFor(dstPath);
        if (!info || !info.obj.guid || !info.doc.share.has("nodes")) return null;
        const ymap = info.doc.getMap("nodes");
        for (const c of carried) {
          const id = idMap.get(c.id);
          const item = ymap._map.get(id);
          if (!item || item.deleted) return null;
          if (c.text && (!info.doc.share.has(id) || info.doc.getText(id).toString() !== c.text)) return null;
        }
        return info;
      }, 20000);
      if (!dstInfo) {
        if (created) await vault.delete(dstFile);
        else await vault.modify(dstFile, dstOriginal);
        this.log("move cards: destination did not sync, rolled back");
        new Notice("Couldn't move: destination didn't sync");
        return;
      }

      // Record who placed and wrote everything, against the new cards.
      const cmapD = this.relay.clientMap(dstInfo.doc);
      const guid = dstInfo.obj.guid;
      const at = Date.now();
      const records = [];
      for (const c of carried) {
        const id = idMap.get(c.id);
        records.push({ t: "card", g: guid, n: id, u: c.placedBy, pa: c.placedAt, from: this.relPath(srcPath), by: this.relay.myId(), at });
        if (c.text && dstInfo.doc.share.has(id)) {
          const items = this.spanItems(dstInfo.doc.getText(id), 0, c.text.length);
          for (const r of this.rangesFromRuns(c.runs, items, cmapD)) {
            records.push({ t: "range", g: guid, k: id, c: r.c, a: r.a, b: r.b, u: r.u });
          }
        }
      }
      await this.appendMeta(dstFolder, records);

      // Take the cards out of the source.
      const latest = safeJson(await vault.read(srcFile));
      latest.nodes = (latest.nodes || []).filter((n) => !idSet.has(n.id));
      latest.edges = (latest.edges || []).filter((e) => !idSet.has(e.fromNode) && !idSet.has(e.toNode));
      await vault.modify(srcFile, JSON.stringify(latest, null, "\t"));

      const stampsS = this.data.stamps[srcPath] || {};
      const stampsD = (this.data.stamps[dstPath] = this.data.stamps[dstPath] || {});
      for (const c of carried) {
        if (stampsS[c.id]) stampsD[idMap.get(c.id)] = stampsS[c.id];
        delete stampsS[c.id];
      }
      this.persist();
      this.log("moved " + nodes.length + " cards from " + srcPath + " to " + dstPath + " with " + records.length + " records");
      new Notice("Moved " + plural(nodes.length, "card") + " to " + baseName(dstPath));
      this.focusCanvas(dstPath, [...idMap.values()]);
    } catch (e) {
      this.log("move cards failed: " + (e.stack || e));
      new Notice("Couldn't move cards");
    }
  }

  async moveText(srcFile, editor, dstPath) {
    const vault = this.app.vault;
    try {
      const text = editor.getSelection();
      const srcInfo = this.relay.docFor(srcFile.path);
      const dstFolder = this.relay.folderFor(dstPath);
      if (!text.trim() || !dstFolder) return;
      if (!srcInfo || !srcInfo.obj.guid || !srcInfo.doc.share.has("contents")) {
        new Notice("Couldn't read this note");
        return;
      }

      // Find the selection inside Relay's copy of the note.
      const cmapS = this.relay.clientMap(srcInfo.doc);
      const whole = srcInfo.doc.getText("contents").toString();
      let from = editor.posToOffset(editor.getCursor("from"));
      if (whole.slice(from, from + text.length) !== text) from = whole.indexOf(text);
      if (from < 0) {
        new Notice("Couldn't move: note is still syncing");
        return;
      }
      const runs = this.runsIn(srcInfo, "contents", cmapS, from, from + text.length);

      // Add the text to the end of the destination.
      let dstFile = vault.getAbstractFileByPath(dstPath);
      const created = !(dstFile instanceof TFile);
      const dstOriginal = created ? "" : await vault.read(dstFile);
      const gap = !dstOriginal ? "" : dstOriginal.endsWith("\n\n") ? "" : dstOriginal.endsWith("\n") ? "\n" : "\n\n";
      const body = dstOriginal + gap + text + (text.endsWith("\n") ? "" : "\n");
      if (created) {
        await this.ensureFolder(folderOf(dstPath));
        dstFile = await vault.create(dstPath, body);
      } else {
        await vault.modify(dstFile, body);
      }
      // Relay only loads a note's history while it is open.
      const leaf = this.app.workspace.getLeaf("tab");
      await leaf.openFile(dstFile, { active: false });

      const dstInfo = await this.waitFor(() => {
        const info = this.relay.docFor(dstPath);
        if (!info || !info.obj.guid || !info.doc.share.has("contents")) return null;
        return info.doc.getText("contents").toString().includes(text) ? info : null;
      }, 20000);
      if (!dstInfo) {
        if (created) await vault.delete(dstFile);
        else await vault.modify(dstFile, dstOriginal);
        this.log("move text: destination did not sync, rolled back");
        new Notice("Couldn't move: destination didn't sync");
        return;
      }

      const ytext = dstInfo.doc.getText("contents");
      const at = ytext.toString().lastIndexOf(text);
      const items = this.spanItems(ytext, at, at + text.length);
      const records = this.rangesFromRuns(runs, items, this.relay.clientMap(dstInfo.doc)).map((r) => ({
        t: "range",
        g: dstInfo.obj.guid,
        k: "contents",
        c: r.c,
        a: r.a,
        b: r.b,
        u: r.u,
      }));
      await this.appendMeta(dstFolder, records);

      editor.replaceSelection("");
      this.log("moved " + text.length + " characters from " + srcFile.path + " to " + dstPath + " with " + records.length + " records");
      new Notice("Moved to " + baseName(dstPath));
    } catch (e) {
      this.log("move text failed: " + (e.stack || e));
      new Notice("Couldn't move text");
    }
  }

  // ---- files that were renamed or moved to another folder

  renamed(file, oldPath) {
    if (!(file instanceof TFile)) return;
    const newPath = file.path;
    const carry = (obj) => {
      if (obj && obj[oldPath]) {
        obj[newPath] = obj[oldPath];
        delete obj[oldPath];
      }
    };
    carry(this.data.sv);
    carry(this.data.stamps);
    for (const e of this.data.entries) {
      if (e.path !== oldPath) continue;
      e.gitPath = e.gitPath || oldPath;
      e.path = newPath;
    }
    this.data.renames = this.data.renames || {};
    this.data.renames[oldPath] = newPath;
    delete this.data.renames[newPath];
    this.persist();
    this.loadFeed().then(() => this.refreshView());
  }

  // Where a file from an older feed entry lives now.
  currentPath(path) {
    const renames = this.data.renames || {};
    for (let i = 0; i < 20 && renames[path]; i++) path = renames[path];
    return path;
  }

  // ---- right-click: line in a note

  async whoWroteLine(editor, file) {
    try {
      const lineNo = editor.getCursor().line;
      const parts = [];
      const info = this.relay.docFor(file.path);
      if (info && info.doc.share.has("contents")) {
        const from = editor.posToOffset({ line: lineNo, ch: 0 });
        const to = from + editor.getLine(lineNo).length;
        const cmap = this.relay.clientMap(info.doc);
        const chars = {};
        let pos = 0;
        for (const p of this.pieces(info, "contents", cmap)) {
          const start = pos;
          pos += p.len;
          if (start >= to) break;
          const overlap = Math.min(pos, to) - Math.max(start, from);
          if (overlap <= 0) continue;
          const name = p.user ? this.userName(p.user) : "N/A";
          chars[name] = (chars[name] || 0) + overlap;
        }
        const total = Object.values(chars).reduce((a, b) => a + b, 0);
        if (total) {
          parts.push(
            "Written by " +
              Object.entries(chars)
                .sort((a, b) => b[1] - a[1])
                .map(([n, c]) => n + " " + Math.round((c / total) * 100) + "%")
                .join(", ")
          );
        }
      } else if (!this.relay.isShared(file.path)) {
        parts.push("Written by " + this.relay.myName());
      } else {
        parts.push("Written by N/A");
      }
      const n = lineNo + 1;
      const blame = await this.git(["blame", "-L", n + "," + n, "--porcelain", "--", file.path], { allowFail: true });
      if (blame.code === 0) {
        const hash = blame.stdout.slice(0, 40);
        const m = /^author-time (\d+)/m.exec(blame.stdout);
        const root = await this.rootHash();
        if (/^0+$/.test(hash)) parts.push("Not saved yet");
        else if (hash === root) parts.push("Saved N/A");
        else if (m) parts.push("Saved " + dateTimeLabel(parseInt(m[1], 10) * 1000));
      }
      new Notice(parts.join("\n") || "N/A", 8000);
    } catch (e) {
      this.log("who wrote failed: " + (e.stack || e));
      new Notice("Lookup failed");
    }
  }

  async rootHash() {
    if (!this._root) {
      this._root = (await this.git(["rev-list", "--max-parents=0", "HEAD"])).trim().split("\n")[0];
    }
    return this._root;
  }

  // ---- icons: folder and file icons from the Iconize plugin, shared through
  // a note in each shared folder. One line per change, newest wins.

  iconize() {
    const iz = this.app.plugins.plugins["obsidian-icon-folder"];
    return iz && typeof iz.getData === "function" && typeof iz.addFolderIcon === "function" ? iz : null;
  }

  async readIcons(folder) {
    const map = new Map();
    const file = this.app.vault.getAbstractFileByPath(folder.path + "/" + ICONS_FILE);
    if (!(file instanceof TFile)) return null;
    const text = await this.app.vault.read(file);
    for (const line of text.split("\n")) {
      if (line[0] !== "{") continue;
      let r;
      try {
        r = JSON.parse(line);
      } catch (e) {
        continue;
      }
      if (typeof r.p !== "string") continue;
      const old = map.get(r.p);
      if (!old || (r.at || 0) >= (old.at || 0)) map.set(r.p, r);
    }
    return map;
  }

  async appendIcons(folder, records) {
    const fence = String.fromCharCode(96).repeat(3);
    const lines = records.map((r) => JSON.stringify(r)).join("\n");
    const path = folder.path + "/" + ICONS_FILE;
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) {
      const text = await this.app.vault.read(file);
      const at = text.lastIndexOf("\n" + fence);
      const body = at >= 0 ? text.slice(0, at) + "\n" + lines + text.slice(at) : text + "\n" + lines + "\n";
      await this.app.vault.modify(file, body);
    } else {
      await this.ensureFolder(folder.path + "/" + ICONS_FILE.split("/")[0]);
      await this.app.vault.create(path, ICONS_HEADER + "\n\n" + fence + "json\n" + lines + "\n" + fence + "\n");
    }
  }

  showIcon(iz, path, icon, color) {
    try {
      const sel = '[data-path="' + CSS.escape(path) + '"]';
      if (!document.querySelector(sel)) return;
      const dom = iz.api && iz.api.util && iz.api.util.dom;
      if (!dom) return;
      if (icon) dom.createIconNode(iz, path, icon, color ? { color } : undefined);
      else dom.removeIconInPath(path);
    } catch (e) {
      this.log("icon draw failed: " + e);
    }
  }

  async syncIcons() {
    if (this.iconBusy) return;
    const iz = this.iconize();
    if (!iz) return;
    this.iconBusy = true;
    try {
      const base = this.data.iconBase || (this.data.iconBase = {});
      let dirty = false;
      let drew = false;
      for (const folder of this.relay.folders()) {
        const root = folder.path;
        if (!root || !this.app.vault.getAbstractFileByPath(root)) continue;
        const shared = (await this.readIcons(folder)) || new Map();
        const data = iz.getData();
        const local = new Map();
        for (const [full, v] of Object.entries(data)) {
          if (full === "settings") continue;
          if (full !== root && !full.startsWith(root + "/")) continue;
          const name = v && typeof v === "object" ? v.iconName : v;
          const tone = v && typeof v === "object" && typeof v.iconColor === "string" && v.iconColor ? "|" + v.iconColor : "";
          if (typeof name === "string" && name) local.set(full === root ? "" : full.slice(root.length + 1), name + tone);
        }
        const publish = [];
        const rels = new Set([...local.keys(), ...shared.keys()]);
        for (const full of Object.keys(base)) {
          if (full === root) rels.add("");
          else if (full.startsWith(root + "/")) rels.add(full.slice(root.length + 1));
        }
        for (const rel of rels) {
          const full = rel ? root + "/" + rel : root;
          const mine = local.get(rel) || "";
          const rec = shared.get(rel);
          const theirs = rec ? (rec.i ? rec.i + (rec.c ? "|" + rec.c : "") : "") : null;
          const was = base[full];
          let take = false;
          let send = false;
          if (was === undefined) {
            if (rec) take = theirs !== mine;
            else if (mine) send = true;
            else continue;
          } else if (mine !== was) {
            send = theirs !== mine;
          } else if (rec) {
            take = theirs !== was;
          } else if (mine) {
            send = true;
          }
          let now = mine;
          if (take) {
            const cut = theirs.indexOf("|");
            const name = cut < 0 ? theirs : theirs.slice(0, cut);
            const tone = cut < 0 ? null : theirs.slice(cut + 1);
            if (name) {
              iz.addFolderIcon(full, name);
              if (tone) {
                iz.getData()[full] = { iconName: name, iconColor: tone };
                if (typeof iz.saveIconFolderData === "function") iz.saveIconFolderData();
              }
            } else iz.removeFolderIcon(full);
            this.showIcon(iz, full, name, tone);
            drew = true;
            now = theirs;
          } else if (send) {
            const cut = mine.indexOf("|");
            const record = { p: rel, i: (cut < 0 ? mine : mine.slice(0, cut)) || null, by: this.relay.myId(), at: Date.now() };
            if (cut >= 0) record.c = mine.slice(cut + 1);
            publish.push(record);
          }
          if (base[full] !== now) {
            base[full] = now;
            dirty = true;
          }
        }
        if (publish.length) {
          await this.appendIcons(folder, publish);
          this.log("shared " + plural(publish.length, "icon"));
        }
      }
      if (drew && typeof iz.notifyPlugins === "function") iz.notifyPlugins();
      if (dirty) await this.persist();
    } catch (e) {
      if (!this._iconErrorLogged) {
        this._iconErrorLogged = true;
        this.log("icons failed: " + (e.stack || e));
      }
    } finally {
      this.iconBusy = false;
    }
  }

  // ---- updates: each shared folder keeps a note of the newest plugin
  // version anyone is running. A device that is behind asks BRAT to update.

  async checkVersion() {
    if (this.versionBusy) return;
    this.versionBusy = true;
    try {
      const mine = this.manifest.version;
      let newest = mine;
      for (const folder of this.relay.folders()) {
        if (!folder.path || !this.app.vault.getAbstractFileByPath(folder.path)) continue;
        const path = folder.path + "/" + VERSION_FILE;
        const file = this.app.vault.getAbstractFileByPath(path);
        let top = null;
        if (file instanceof TFile) {
          for (const line of (await this.app.vault.read(file)).split("\n")) {
            const v = line.trim();
            if (/^[0-9]+([.][0-9]+)*$/.test(v) && (!top || compareVersions(v, top) > 0)) top = v;
          }
        }
        if (top && compareVersions(top, newest) > 0) newest = top;
        if (!top || compareVersions(mine, top) > 0) {
          const body = "Newest Adelynn plugin version in use. Kept by the plugin.\n\n" + mine + "\n";
          if (file instanceof TFile) await this.app.vault.modify(file, body);
          else {
            await this.ensureFolder(folder.path + "/" + VERSION_FILE.split("/")[0]);
            await this.app.vault.create(path, body);
          }
        }
      }
      if (compareVersions(newest, mine) <= 0) return;
      const t = this.data.updateTry && this.data.updateTry.v === newest ? this.data.updateTry : { v: newest, n: 0, at: 0 };
      if (t.n >= UPDATE_TRIES || Date.now() - t.at < UPDATE_RETRY_MS) return;
      if (!this.app.commands.findCommand(BRAT_UPDATE)) return;
      t.n++;
      t.at = Date.now();
      this.data.updateTry = t;
      await this.persist();
      this.log("version " + newest + " is out, asking BRAT to update");
      this.app.commands.executeCommandById(BRAT_UPDATE);
    } catch (e) {
      this.log("version check failed: " + (e.stack || e));
    } finally {
      this.versionBusy = false;
    }
  }

  // ---- order: a hand-picked order for files and folders inside a shared
  // folder, kept in a synced note. One line per change, newest wins.

  async loadOrder() {
    const order = new Map();
    for (const folder of this.relay.folders()) {
      const root = folder.path;
      const file = root ? this.app.vault.getAbstractFileByPath(root + "/" + ORDER_FILE) : null;
      if (!(file instanceof TFile)) continue;
      let text = "";
      try {
        text = await this.app.vault.read(file);
      } catch (e) {
        continue;
      }
      const latest = new Map();
      for (const line of text.split("\n")) {
        if (line[0] !== "{") continue;
        let r;
        try {
          r = JSON.parse(line);
        } catch (e) {
          continue;
        }
        if (typeof r.d !== "string") continue;
        const old = latest.get(r.d);
        if (!old || (r.at || 0) >= (old.at || 0)) latest.set(r.d, r);
      }
      for (const [d, r] of latest) {
        if (Array.isArray(r.o) && r.o.length) order.set(d ? root + "/" + d : root, r.o);
      }
    }
    this.order = order;
    this.resortExplorers();
  }

  async appendOrder(folder, record) {
    const fence = String.fromCharCode(96).repeat(3);
    const line = JSON.stringify(record);
    const path = folder.path + "/" + ORDER_FILE;
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) {
      const text = await this.app.vault.read(file);
      const at = text.lastIndexOf("\n" + fence);
      const body = at >= 0 ? text.slice(0, at) + "\n" + line + text.slice(at) : text + "\n" + line + "\n";
      await this.app.vault.modify(file, body);
    } else {
      await this.ensureFolder(folder.path + "/" + ORDER_FILE.split("/")[0]);
      await this.app.vault.create(path, ORDER_HEADER + "\n\n" + fence + "json\n" + line + "\n" + fence + "\n");
    }
    await this.loadOrder();
  }

  // Puts the listed names first, in their listed order. The rest keep
  // whatever order Obsidian gave them.
  applyOrder(folder, items) {
    const names = this.order && folder ? this.order.get(folder.path) : null;
    if (!names) return items;
    const rank = new Map(names.map((n, i) => [n, i]));
    const at = (item) => (item && item.file && rank.has(item.file.name) ? rank.get(item.file.name) : Infinity);
    return items
      .map((item, i) => ({ item, i, r: at(item) }))
      .sort((a, b) => (a.r === b.r ? a.i - b.i : a.r - b.r))
      .map((x) => x.item);
  }

  explorers() {
    return this.app.workspace
      .getLeavesOfType("file-explorer")
      .map((leaf) => leaf.view)
      .filter((view) => view && typeof view.getSortedFolderItems === "function");
  }

  // Obsidian has no setting for this, so the file list's own sorting is
  // wrapped. Undone when the plugin is turned off.
  patchExplorer() {
    if (this.explorerPatch) return;
    const view = this.explorers()[0];
    if (!view) return;
    const proto = Object.getPrototypeOf(view);
    const original = proto.getSortedFolderItems;
    const plugin = this;
    proto.getSortedFolderItems = function (folder) {
      const items = original.call(this, folder);
      try {
        return plugin.hideMeta(folder, plugin.applyOrder(folder, items));
      } catch (e) {
        return items;
      }
    };
    this.explorerPatch = { proto, original };
    this.resortExplorers();
  }

  unpatchExplorer() {
    if (!this.explorerPatch) return;
    this.explorerPatch.proto.getSortedFolderItems = this.explorerPatch.original;
    this.explorerPatch = null;
    this.resortExplorers();
  }

  resortExplorers() {
    for (const view of this.explorers()) {
      if (typeof view.requestSort === "function") view.requestSort();
    }
  }

  // The names in a folder, in the order they show right now.
  shownOrder(parent) {
    const view = this.explorers()[0];
    if (view) {
      const names = view
        .getSortedFolderItems(parent)
        .map((item) => item && item.file && item.file.name)
        .filter(Boolean);
      if (names.length) return names;
    }
    return parent.children.map((f) => f.name);
  }

  canOrder(file) {
    const parent = file && file.parent;
    if (!parent || !this.explorerPatch) return null;
    const folder = this.relay.folderFor(file.path);
    if (!folder || !folder.path) return null;
    if (parent.path !== folder.path && !parent.path.startsWith(folder.path + "/")) return null;
    return folder;
  }

  addOrderMenu(menu, file) {
    const folder = this.canOrder(file);
    if (!folder) return;
    const parent = file.parent;
    const names = this.shownOrder(parent);
    const at = names.indexOf(file.name);
    if (at < 0) return;
    const move = (to) => {
      const next = names.slice();
      next.splice(at, 1);
      next.splice(to, 0, file.name);
      this.saveOrder(folder, parent, next);
    };
    if (at > 0) {
      menu.addItem((i) => i.setTitle("Move up").setIcon("arrow-up").onClick(() => move(at - 1)));
      menu.addItem((i) => i.setTitle("Move to top").setIcon("arrow-up-to-line").onClick(() => move(0)));
    }
    if (at < names.length - 1) {
      menu.addItem((i) => i.setTitle("Move down").setIcon("arrow-down").onClick(() => move(at + 1)));
      menu.addItem((i) => i.setTitle("Move to bottom").setIcon("arrow-down-to-line").onClick(() => move(names.length - 1)));
    }
    if (this.order && this.order.has(parent.path)) {
      menu.addItem((i) => i.setTitle("Reset order here").setIcon("rotate-ccw").onClick(() => this.saveOrder(folder, parent, null)));
    }
  }

  async saveOrder(folder, parent, names) {
    try {
      const d = parent.path === folder.path ? "" : parent.path.slice(folder.path.length + 1);
      await this.appendOrder(folder, { d, o: names, by: this.relay.myId(), at: Date.now() });
    } catch (e) {
      this.log("order failed: " + (e.stack || e));
      new Notice("Couldn't change the order");
    }
  }

  // Keeps a renamed file or folder in its place.
  orderRenamed(file, oldPath) {
    const parent = file.parent;
    if (!parent || !this.order) return;
    const oldName = oldPath.slice(oldPath.lastIndexOf("/") + 1);
    const oldParent = oldPath.includes("/") ? oldPath.slice(0, oldPath.lastIndexOf("/")) : "/";
    if (oldParent !== parent.path || oldName === file.name) return;
    const names = this.order.get(parent.path);
    if (!names || !names.includes(oldName) || names.includes(file.name)) return;
    const folder = this.relay.folderFor(file.path);
    if (!folder || !folder.path) return;
    this.saveOrder(
      folder,
      parent,
      names.map((n) => (n === oldName ? file.name : n))
    );
  }

  // ---- hidden folder: _meta holds the plugin's own notes and shared
  // images, so it stays out of the file list unless switched on.

  hideMeta(folder, items) {
    if (this.data.showMeta || !folder) return items;
    const roots = this.relay.folders().map((f) => f && f.path);
    if (!roots.includes(folder.path)) return items;
    const hidden = folder.path + "/" + IMAGES_DIR.split("/")[0];
    return items.filter((item) => !(item && item.file && item.file.path === hidden));
  }

  setShowMeta(on) {
    this.data.showMeta = !!on;
    this.persist();
    this.resortExplorers();
  }

  // ---- images: anything pasted or dropped into a shared note or canvas is
  // saved inside the shared folder, so everyone gets the file.

  patchAttachments() {
    if (this.attachPatch) return;
    const vault = this.app.vault;
    if (typeof vault.getAvailablePathForAttachments !== "function" || typeof vault.getAvailablePath !== "function") return;
    const had = Object.prototype.hasOwnProperty.call(vault, "getAvailablePathForAttachments");
    const original = vault.getAvailablePathForAttachments;
    const plugin = this;
    vault.getAvailablePathForAttachments = async function (name, ext, source) {
      try {
        const folder = source && source.path ? plugin.relay.folderFor(source.path) : null;
        if (folder && folder.path) {
          const dir = folder.path + "/" + IMAGES_DIR;
          await plugin.ensureFolder(dir);
          const clean = String(name || "File")
            .split("")
            .filter((ch) => !ATTACH_BAD.includes(ch))
            .join("")
            .trim()
            .slice(0, 200);
          return this.getAvailablePath(dir + "/" + (clean || "File"), ext);
        }
      } catch (e) {
        plugin.log("attachment path failed: " + e);
      }
      return original.call(this, name, ext, source);
    };
    this.attachPatch = { had, original };
  }

  unpatchAttachments() {
    if (!this.attachPatch) return;
    const vault = this.app.vault;
    if (this.attachPatch.had) vault.getAvailablePathForAttachments = this.attachPatch.original;
    else delete vault.getAvailablePathForAttachments;
    this.attachPatch = null;
  }

  // ---- graph colours: a colour picked for a folder or file in the graph.
  // Shared ones live in a synced note, private ones stay on this device.

  async loadGraphColors() {
    const colors = new Map();
    for (const folder of this.relay.folders()) {
      const root = folder.path;
      const file = root ? this.app.vault.getAbstractFileByPath(root + "/" + GRAPH_FILE) : null;
      if (!(file instanceof TFile)) continue;
      let text = "";
      try {
        text = await this.app.vault.read(file);
      } catch (e) {
        continue;
      }
      const latest = new Map();
      for (const line of text.split("\n")) {
        if (line[0] !== "{") continue;
        let r;
        try {
          r = JSON.parse(line);
        } catch (e) {
          continue;
        }
        if (typeof r.p !== "string") continue;
        const old = latest.get(r.p);
        if (!old || (r.at || 0) >= (old.at || 0)) latest.set(r.p, r);
      }
      for (const [p, r] of latest) {
        if (typeof r.c === "string" && r.c) colors.set(p ? root + "/" + p : root, r.c);
      }
    }
    this.graphColors = colors;
  }

  graphColorFor(path) {
    const shared = this.graphColors && this.graphColors.get(path);
    if (shared) return shared;
    const local = this.data.graphColors && this.data.graphColors[path];
    return local || null;
  }

  async setGraphColor(path, color) {
    try {
      const folder = this.relay.folderFor(path);
      if (folder && folder.path) {
        const fence = String.fromCharCode(96).repeat(3);
        const rel = path === folder.path ? "" : path.slice(folder.path.length + 1);
        const line = JSON.stringify({ p: rel, c: color || null, by: this.relay.myId(), at: Date.now() });
        const target = folder.path + "/" + GRAPH_FILE;
        const file = this.app.vault.getAbstractFileByPath(target);
        if (file instanceof TFile) {
          const text = await this.app.vault.read(file);
          const at = text.lastIndexOf("\n" + fence);
          const body = at >= 0 ? text.slice(0, at) + "\n" + line + text.slice(at) : text + "\n" + line + "\n";
          await this.app.vault.modify(file, body);
        } else {
          await this.ensureFolder(folder.path + "/" + GRAPH_FILE.split("/")[0]);
          await this.app.vault.create(target, GRAPH_HEADER + "\n\n" + fence + "json\n" + line + "\n" + fence + "\n");
        }
        await this.loadGraphColors();
      } else {
        this.data.graphColors = this.data.graphColors || {};
        if (color) this.data.graphColors[path] = color;
        else delete this.data.graphColors[path];
        await this.persist();
      }
    } catch (e) {
      this.log("graph colour failed: " + (e.stack || e));
      new Notice("Couldn't set the colour");
    }
  }

  addGraphColorMenu(menu, file) {
    if (!file || !file.path || !this.graphOn() || isIgnored(file.path)) return;
    menu.addItem((i) =>
      i
        .setTitle("Set graph colour")
        .setIcon("palette")
        .onClick(() => new GraphColorModal(this, file.path).open())
    );
    // Sit right under Iconize's own colour item when it is there.
    try {
      const items = menu.items;
      if (!Array.isArray(items)) return;
      const mine = items[items.length - 1];
      const at = items.findIndex((it) => it && it.titleEl && /colou?r of icon/i.test(it.titleEl.textContent || ""));
      if (at >= 0 && at < items.length - 2) {
        items.pop();
        items.splice(at + 1, 0, mine);
        if (items[at].section !== undefined) mine.section = items[at].section;
      }
    } catch (e) {
      /* leave it at the end */
    }
  }

  // ---- graph: the graph view drawn from folders, not links. Each folder
  // is a hub joined to what is inside it.

  graphOn() {
    return this.data.folderGraph !== false;
  }

  setFolderGraph(on) {
    this.data.folderGraph = !!on;
    this.persist();
    if (on) this.patchGraphs();
    else this.unpatchGraphs();
  }

  patchGraphs() {
    if (!this.graphOn()) return;
    for (const leaf of this.app.workspace.getLeavesOfType("graph")) {
      const view = leaf.view;
      const renderer = view && view.renderer;
      if (!renderer || typeof renderer.setData !== "function" || renderer._adelynn) continue;
      const plugin = this;
      const saved = {
        setData: renderer.setData,
        onNodeClick: renderer.onNodeClick,
        onNodeHover: renderer.onNodeHover,
        folders: new Set(),
        info: {},
        pins: [],
        textures: new Map(),
      };
      renderer._adelynn = saved;
      renderer.setData = function (data) {
        let next = data;
        try {
          next = plugin.folderGraphData(data, view, saved);
        } catch (e) {
          plugin.log("graph failed: " + (e.stack || e));
        }
        const out = saved.setData.call(this, next);
        try {
          plugin.dressGraph(this, saved);
        } catch (e) {
          plugin.log("graph nodes failed: " + (e.stack || e));
        }
        return out;
      };
      renderer.onNodeClick = function (ev, id, type) {
        if (saved.folders.has(id)) {
          plugin.revealFolder(id);
          return;
        }
        if (saved.onNodeClick) return saved.onNodeClick.call(this, ev, id, type);
      };
      renderer.onNodeHover = function (ev, id, type) {
        if (saved.folders.has(id)) return;
        if (saved.onNodeHover) return saved.onNodeHover.call(this, ev, id, type);
      };
      this.addPrivateToggle(view);
      this.redrawGraph(view);
    }
    document.body.classList.add("adelynn-graph");
  }

  addPrivateToggle(view) {
    try {
      const filter = view.dataEngine && view.dataEngine.filterOptions;
      const host = filter && filter.childrenEl;
      if (!host || host.querySelector(".adelynn-private")) return;
      const setting = new Setting(host).setName("Private").addToggle((t) =>
        t.setValue(!!this.data.graphPrivate).onChange((v) => {
          this.data.graphPrivate = !!v;
          this.persist();
          for (const leaf of this.app.workspace.getLeavesOfType("graph")) {
            const el = leaf.view && leaf.view.contentEl && leaf.view.contentEl.querySelector(".adelynn-private .checkbox-container");
            if (el) el.classList.toggle("is-enabled", !!v);
            if (leaf.view) this.redrawGraph(leaf.view);
          }
        })
      );
      setting.settingEl.addClass("mod-toggle", "adelynn-private");
      if (typeof filter.setCollapsed === "function") filter.setCollapsed(false, false);
    } catch (e) {
      this.log("graph panel failed: " + e);
    }
  }

  unpatchGraphs() {
    document.body.classList.remove("adelynn-graph");
    document.querySelectorAll(".adelynn-private").forEach((el) => el.remove());
    for (const leaf of this.app.workspace.getLeavesOfType("graph")) {
      const view = leaf.view;
      const renderer = view && view.renderer;
      const saved = renderer && renderer._adelynn;
      if (!saved) continue;
      renderer.setData = saved.setData;
      renderer.onNodeClick = saved.onNodeClick;
      renderer.onNodeHover = saved.onNodeHover;
      delete renderer._adelynn;
      for (const node of renderer.nodes || []) {
        if (!node._adelynn) continue;
        this.dropGraphIcon(node);
        this.dropGraphBadge(node);
        delete node.getDisplayText;
        delete node.getTextStyle;
        if (saved.folders.has(node.id)) node.color = null;
        node.fontDirty = true;
        delete node.getSize;
        delete node.render;
        delete node.clearGraphics;
        delete node._adelynn;
      }
      for (const link of renderer.links || []) {
        if (!link._adelynn) continue;
        delete link.render;
        delete link._adelynn;
      }
      try {
        for (const pin of saved.pins) renderer.worker.postMessage({ forceNode: { id: pin.id, x: null, y: null } });
      } catch (e) {
        /* worker gone */
      }
      this.redrawGraph(view);
    }
  }

  redrawGraph(view) {
    try {
      if (view.dataEngine && typeof view.dataEngine.render === "function") view.dataEngine.render();
    } catch (e) {
      this.log("graph redraw failed: " + e);
    }
  }

  // Folders become hubs joined to what is inside them. Each shared folder
  // is its own tree; everything else hangs off the vault.
  folderGraphData(data, view, saved) {
    const vault = this.app.vault;
    const nodes = {};
    const folders = new Set();
    const info = {};
    // The hub for everything that is not shared. Named so it cannot clash
    // with a real folder, such as a shared folder named after the vault.
    let rootId = "Private";
    while (vault.getAbstractFileByPath(rootId)) rootId += " ";
    saved.rootId = rootId;
    const shared = new Set(this.relay.folders().map((f) => f && f.path).filter(Boolean));
    const depthOf = (folder) => {
      let d = 0;
      for (let f = folder; f && !f.isRoot() && !shared.has(f.path); f = f.parent) d++;
      return d;
    };
    const showPrivate = !!this.data.graphPrivate;
    const isShared = (path) => {
      for (const root of shared) if (path.startsWith(root + "/")) return true;
      return false;
    };
    const add = (file, type, color) => {
      if (GRAPH_SKIP.test(file.path)) return;
      if (!showPrivate && !isShared(file.path)) return;
      const node = { type, links: {} };
      if (color) node.color = color;
      nodes[file.path] = node;
      const idOf = (f) => (f.isRoot() ? rootId : f.path);
      info[file.path] = { depth: depthOf(file.parent) + 1, folder: false, parent: idOf(file.parent) };
      let child = file.path;
      let folder = file.parent;
      while (folder) {
        const id = folder.isRoot() ? rootId : folder.path;
        if (!nodes[id]) {
          nodes[id] = { type: "", links: {} };
          folders.add(id);
          const top = folder.isRoot() || shared.has(folder.path) || !folder.parent;
          info[id] = { depth: depthOf(folder), folder: true, parent: top ? null : idOf(folder.parent) };
        }
        nodes[id].links[child] = true;
        if (shared.has(folder.path)) break;
        child = id;
        folder = folder.parent;
      }
    };
    for (const id of Object.keys((data && data.nodes) || {})) {
      const n = data.nodes[id];
      if (n.type === "tag" || n.type === "unresolved") continue;
      const file = vault.getAbstractFileByPath(id);
      if (file instanceof TFile) add(file, n.type, n.color);
    }
    const filtered = view.dataEngine && view.dataEngine.hasFilter;
    if (!filtered) {
      for (const file of vault.getFiles()) {
        if (file.extension === "canvas" && !nodes[file.path]) add(file, "attachment", null);
      }
    }
    // Shared trees sit on the left, private things on the right.
    const far = 300 + 45 * Math.sqrt(Object.keys(nodes).length);
    const pins = [];
    let row = 0;
    for (const path of shared) {
      if (nodes[path]) pins.push({ id: path, x: -far, y: row++ * far });
    }
    if (nodes[rootId] && pins.length) pins.push({ id: rootId, x: far, y: 0 });
    // With nothing to keep apart, the shared tree is left to sit in the middle.
    if (!nodes[rootId] && pins.length === 1) pins.length = 0;
    saved.folders = folders;
    saved.info = info;
    saved.pins = pins;
    return Object.assign({}, data, { nodes });
  }

  // Sizes by depth, folder hubs, file glyphs, tidy labels, and the hubs
  // held apart.
  dressGraph(renderer, saved) {
    const plugin = this;
    saved.looks = {};
    for (const node of renderer.nodes || []) {
      if (node._adelynn) continue;
      node._adelynn = { sprite: null, key: null, badge: null, alpha: 1 };
      const proto = Object.getPrototypeOf(node);
      node.getSize = function () {
        const i = saved.info[this.id];
        if (!i) return proto.getSize.call(this);
        const base = i.folder ? Math.max(20, 44 - 12 * i.depth) : Math.max(15, 19 - 2 * i.depth);
        return base;
      };
      node.getDisplayText = function () {
        const i = saved.info[this.id];
        if (!i) return proto.getDisplayText.call(this);
        let name = this.id.slice(this.id.lastIndexOf("/") + 1);
        if (!i.folder && name.includes(".")) name = name.slice(0, name.lastIndexOf("."));
        return name.length > GRAPH_LABEL_MAX ? name.slice(0, GRAPH_LABEL_MAX - 1).trimEnd() + "…" : name;
      };
      node.getTextStyle = function () {
        const style = proto.getTextStyle.call(this);
        const i = saved.info[this.id];
        if (!i) return style;
        try {
          style.wordWrap = false;
          if (i.folder) {
            style.fontSize = Math.max(18, 26 - 4 * i.depth);
            style.fontWeight = "700";
          } else {
            style.fontSize = 16;
            style.fontWeight = "600";
          }
        } catch (e) {
          /* keep Obsidian's style */
        }
        return style;
      };
      node.render = function () {
        proto.render.call(this);
        try {
          plugin.drawGraphNode(this, saved);
        } catch (e) {
          if (!plugin._graphIconLogged) {
            plugin._graphIconLogged = true;
            plugin.log("graph node failed: " + (e.stack || e));
          }
        }
      };
      node.clearGraphics = function () {
        plugin.dropGraphIcon(this);
        plugin.dropGraphBadge(this);
        return proto.clearGraphics.call(this);
      };
      if (node.text) {
        try {
          node.text.text = node.getDisplayText();
        } catch (e) {
          /* drawn later */
        }
      }
      node.fontDirty = true;
    }
    for (const link of renderer.links || []) {
      if (link._adelynn) continue;
      link._adelynn = true;
      const proto = Object.getPrototypeOf(link);
      link.render = function () {
        proto.render.call(this);
        try {
          plugin.drawGraphLink(this, saved);
        } catch (e) {
          /* keep Obsidian's line */
        }
      };
    }
    if (renderer.worker) {
      const held = new Set(saved.pins.map((pin) => pin.id));
      for (const id of saved.held || []) {
        if (!held.has(id)) renderer.worker.postMessage({ forceNode: { id, x: null, y: null } });
      }
      saved.held = held;
      for (const pin of saved.pins) renderer.worker.postMessage({ forceNode: { id: pin.id, x: pin.x, y: pin.y } });
      if (!saved.spaced) {
        saved.spaced = true;
        renderer.worker.postMessage({ forces: { linkDistance: 150, repelStrength: 2700 }, alpha: 0.3, run: true });
      }
    }
  }

  dropGraphIcon(node) {
    const mine = node._adelynn;
    if (!mine || !mine.sprite) return;
    const sprite = mine.sprite;
    mine.sprite = null;
    mine.key = null;
    try {
      if (sprite.parent) sprite.parent.removeChild(sprite);
      sprite.destroy();
    } catch (e) {
      /* already gone */
    }
  }

  dropGraphBadge(node) {
    const mine = node._adelynn;
    if (!mine || !mine.badge) return;
    const badge = mine.badge;
    mine.badge = null;
    try {
      if (badge.parent) badge.parent.removeChild(badge);
      badge.destroy();
    } catch (e) {
      /* already gone */
    }
  }

  // Any CSS colour as a number, or null.
  cssColor(value) {
    if (!value || typeof value !== "string") return null;
    try {
      const ctx = (this._colorCanvas = this._colorCanvas || document.createElement("canvas")).getContext("2d");
      ctx.fillStyle = "#010203";
      ctx.fillStyle = value;
      const out = ctx.fillStyle;
      if (out === "#010203" && value.trim().toLowerCase() !== "#010203") return null;
      return out[0] === "#" && out.length === 7 ? parseInt(out.slice(1), 16) : null;
    } catch (e) {
      return null;
    }
  }

  // The main colour of an emoji, taken from how it is drawn.
  emojiColor(emoji) {
    this._emojiColors = this._emojiColors || new Map();
    if (this._emojiColors.has(emoji)) return this._emojiColors.get(emoji);
    let color = null;
    try {
      const size = 24;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.font = '18px "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';
      ctx.fillText(emoji, size / 2, size / 2 + 1);
      const px = ctx.getImageData(0, 0, size, size).data;
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let i = 0; i < px.length; i += 4) {
        const a = px[i + 3] / 255;
        if (a < 0.5) continue;
        const max = Math.max(px[i], px[i + 1], px[i + 2]);
        const min = Math.min(px[i], px[i + 1], px[i + 2]);
        // Colourful pixels count for more than greys, so outlines and
        // highlights do not wash the result out.
        const w = 0.15 + (max - min) / 255;
        r += px[i] * w;
        g += px[i + 1] * w;
        b += px[i + 2] * w;
        n += w;
      }
      if (n > 0) color = (Math.round(r / n) << 16) | (Math.round(g / n) << 8) | Math.round(b / n);
    } catch (e) {
      color = null;
    }
    this._emojiColors.set(emoji, color);
    return color;
  }

  // What a node should look like: its icon and colour. The colour is the
  // one set in Iconize, or the emoji's own, or the nearest folder's above.
  graphLook(id, saved) {
    const bucket = Math.floor(Date.now() / 3000);
    if (saved.lookAt !== bucket) {
      saved.lookAt = bucket;
      saved.looks = {};
    }
    if (saved.looks[id]) return saved.looks[id];
    const info = saved.info[id];
    const look = { icon: null, emoji: false, own: null, color: null };
    saved.looks[id] = look;
    if (!info) return look;
    const iz = this.iconize();
    if (iz && id !== saved.rootId) {
      const data = iz.getData();
      const v = data[id];
      const name = v && typeof v === "object" ? v.iconName : v;
      if (typeof name === "string" && name) {
        look.icon = name;
        let known = null;
        try {
          known = iz.api && iz.api.getIconByName ? iz.api.getIconByName(name) : null;
        } catch (e) {
          known = null;
        }
        look.emoji = !known;
      }
    }
    look.own = this.cssColor(id === saved.rootId ? null : this.graphColorFor(id));
    if (look.own === null && look.emoji) look.own = this.emojiColor(look.icon);
    look.color = look.own;
    if (look.color === null && info.parent && info.parent !== id) look.color = this.graphLook(info.parent, saved).color;
    return look;
  }

  graphTexture(PIXI, saved, key, markup) {
    let texture = saved.textures.get(key);
    if (!texture) {
      texture = PIXI.Texture.from("data:image/svg+xml;charset=utf8," + encodeURIComponent(markup));
      saved.textures.set(key, texture);
    }
    return texture;
  }

  // A white drawing of an icon, coloured later by tinting.
  graphIconSprite(PIXI, saved, name, emoji) {
    if (emoji) {
      const text = new PIXI.Text(name, { fontSize: 96, fontFamily: '"Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif' });
      text.anchor.set(0.5, 0.5);
      if (typeof text.updateText === "function") text.updateText(true);
      return text;
    }
    let texture = saved.textures.get("icon|" + name);
    if (!texture) {
      let source = null;
      if (GLYPHS[name]) {
        source =
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + GLYPHS[name] + "</svg>";
      } else {
        const iz = this.iconize();
        let icon = null;
        try {
          icon = iz && iz.api && iz.api.getIconByName ? iz.api.getIconByName(name) : null;
        } catch (e) {
          icon = null;
        }
        if (!icon) return null;
        source = icon.svgElement || '<svg viewBox="' + (icon.svgViewbox || "0 0 24 24") + '">' + (icon.svgContent || "") + "</svg>";
      }
      const holder = document.createElement("div");
      holder.innerHTML = source;
      const svg = holder.querySelector("svg");
      if (!svg) return null;
      svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
      svg.setAttribute("width", "96");
      svg.setAttribute("height", "96");
      if (!svg.getAttribute("viewBox")) svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("stroke-width", "2.5");
      const markup = new XMLSerializer().serializeToString(svg).split("currentColor").join("#ffffff");
      texture = this.graphTexture(PIXI, saved, "icon|" + name, markup);
    }
    const sprite = new PIXI.Sprite(texture);
    sprite.anchor.set(0.5, 0.5);
    return sprite;
  }

  drawGraphNode(node, saved) {
    const mine = node._adelynn;
    const circle = node.circle;
    const PIXI = window.PIXI;
    if (!mine || !circle || !PIXI || !node.rendered) return;
    const info = saved.info[node.id];
    if (!info) return;
    const renderer = node.renderer;
    const colors = renderer.colors || {};
    const look = this.graphLook(node.id, saved);
    const shown = circle.alpha;
    mine.alpha = shown;
    const radius = node.getSize() * renderer.nodeScale;
    const kind = info.folder ? null : node.id.endsWith(".canvas") ? "canvas" : node.id.endsWith(".md") ? "doc" : "file";

    // Which drawing, how big, and what colour.
    let name;
    let emoji = false;
    let tint;
    let scale;
    let hideDot;
    if (info.folder) {
      name = look.icon || (node.id === saved.rootId ? "lock" : "folder");
      emoji = look.emoji;
      const fill = look.color !== null ? look.color : (colors.fill && colors.fill.rgb) || 0x888888;
      // The hub takes the folder's colour; the icon sits on it in
      // whichever of white or near-black reads better.
      const want = look.color !== null ? { a: 1, rgb: look.color } : null;
      if ((node.color && node.color.rgb) !== (want && want.rgb)) node.color = want;
      const lum = (0.299 * ((fill >> 16) & 255) + 0.587 * ((fill >> 8) & 255) + 0.114 * (fill & 255)) / 255;
      tint = lum > 0.6 ? 0x1c1c1c : 0xffffff;
      scale = emoji ? 2.3 : 1.25;
      hideDot = emoji;
    } else {
      name = look.icon || kind;
      emoji = look.emoji;
      tint = look.icon ? (look.own !== null ? look.own : (colors.text && colors.text.rgb) || 0xdddddd) : parseInt(BADGES[kind === "file" ? "other" : kind].color.slice(1), 16);
      scale = 2.3;
      hideDot = true;
    }

    const key = name + "|" + (emoji ? "e" : "i");
    if (mine.key !== key) {
      this.dropGraphIcon(node);
      const sprite = this.graphIconSprite(PIXI, saved, name, emoji);
      mine.key = key;
      if (sprite) {
        sprite.eventMode = "none";
        sprite.zIndex = 1.5;
        renderer.hanger.addChild(sprite);
        mine.sprite = sprite;
      }
    }
    const sprite = mine.sprite;
    if (sprite) {
      sprite.visible = circle.visible;
      if (circle.visible) {
        sprite.x = circle.x;
        sprite.y = circle.y;
        const w = sprite.texture && sprite.texture.width > 1 ? sprite.texture.width : 0;
        const h = sprite.texture && sprite.texture.height > 1 ? sprite.texture.height : 0;
        if (w && h) sprite.scale.x = sprite.scale.y = (radius * scale) / Math.max(w, h);
        sprite.alpha = shown;
        if (!emoji) sprite.tint = tint;
      }
      // The dot stays for clicking and dragging but is not seen.
      if (hideDot) circle.alpha = 0;
    }

    // Files that carry their own icon also get a corner mark for the type.
    const badgeKind = !info.folder && look.icon && (kind === "canvas" || kind === "doc") ? kind : null;
    if (!badgeKind) {
      if (mine.badge) this.dropGraphBadge(node);
      return;
    }
    if (!mine.badge) {
      const markup =
        '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 32 32">' +
        '<rect width="32" height="32" rx="8" fill="' + BADGES[badgeKind].color + '"/>' +
        '<g transform="translate(4 4)" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        GLYPHS[badgeKind] +
        "</g></svg>";
      const badge = new PIXI.Sprite(this.graphTexture(PIXI, saved, "badge|" + badgeKind, markup));
      badge.anchor.set(0.5, 0.5);
      badge.eventMode = "none";
      badge.zIndex = 1.6;
      renderer.hanger.addChild(badge);
      mine.badge = badge;
    }
    const badge = mine.badge;
    badge.visible = circle.visible;
    if (!circle.visible) return;
    badge.x = circle.x - radius * 0.8;
    badge.y = circle.y + radius * 0.8;
    const bw = badge.texture && badge.texture.width > 1 ? badge.texture.width : 0;
    if (bw) badge.scale.x = badge.scale.y = Math.max(radius * 0.95, 5 * renderer.nodeScale) / bw;
    badge.alpha = shown;
  }

  // Lines take the colour of the folder they hang off, with no arrowheads,
  // and are thicker between folders.
  drawGraphLink(link, saved) {
    if (!link.rendered) return;
    if (link.arrow) link.arrow.visible = false;
    const line = link.line;
    const target = link.target;
    const source = link.source;
    if (!line || !target || !source) return;
    const renderer = link.renderer;
    const lit = renderer.getHighlightNode && renderer.getHighlightNode();
    if (!(lit && (lit === source || lit === target))) {
      const look = this.graphLook(target.id, saved);
      if (look.color !== null) line.tint = look.color;
    }
    const info = saved.info[target.id];
    if (info && info.folder && line.visible) {
      const h = line.height * 2.2;
      line.height = h;
      line.y = -h / 2;
    }
  }

  revealFolder(id) {
    try {
      const folder = this.app.vault.getAbstractFileByPath(id);
      const view = this.explorers()[0];
      if (!folder || !view || typeof view.revealInFolder !== "function") return;
      this.app.workspace.revealLeaf(view.leaf);
      view.revealInFolder(folder);
    } catch (e) {
      this.log("reveal failed: " + e);
    }
  }

  // ---- canvas borders

  setBorders(on) {
    this.data.borders = !!on;
    this.persist();
    if (on) this.refreshBorders();
    else this.clearBorders();
    this.refreshView();
  }

  clearBorders() {
    document.querySelectorAll(".canvas-node.wc-authored").forEach((el) => {
      el.classList.remove("wc-authored");
      el.style.removeProperty("--wc-border");
    });
    for (const leaf of this.app.workspace.getLeavesOfType("canvas")) {
      const canvas = leaf.view && leaf.view.canvas;
      if (!canvas || !canvas.edges) continue;
      canvas.edges.forEach((edge) => {
        const el = edge.path && edge.path.display;
        if (el && el.dataset.wcStroke) {
          el.style.removeProperty("stroke");
          delete el.dataset.wcStroke;
        }
      });
    }
  }

  refreshBorders() {
    if (!this.data.borders) return;
    try {
      for (const leaf of this.app.workspace.getLeavesOfType("canvas")) {
        const view = leaf.view;
        const canvas = view && view.canvas;
        const path = view && view.file && view.file.path;
        if (!canvas || !canvas.nodes || !path) continue;
        const info = this.relay.docFor(path);
        if (!info || !info.doc.share.has("nodes")) continue;
        const cmap = this.relay.clientMap(info.doc);
        const ynodes = info.doc.getMap("nodes");
        canvas.nodes.forEach((node, id) => {
          const el = node.nodeEl;
          if (!el) return;
          const css = this.borderCss(this.cardShares(info, cmap, ynodes, id));
          if (!css) {
            if (el.classList.contains("wc-authored")) {
              el.classList.remove("wc-authored");
              el.style.removeProperty("--wc-border");
            }
            return;
          }
          if (el.style.getPropertyValue("--wc-border") !== css) el.style.setProperty("--wc-border", css);
          if (!el.classList.contains("wc-authored")) el.classList.add("wc-authored");
        });
        if (canvas.edges) {
          canvas.edges.forEach((edge, id) => {
            const el = edge.path && edge.path.display;
            if (!el) return;
            const who = this.edgeAuthor(info, cmap, id);
            if (!who) return;
            const color = this.colorForUser(who);
            if (el.dataset.wcStroke !== color) {
              el.style.setProperty("stroke", color);
              el.dataset.wcStroke = color;
            }
          });
        }
      }
    } catch (e) {
      if (!this._borderErrorLogged) {
        this._borderErrorLogged = true;
        this.log("borders failed: " + (e.stack || e));
      }
    }
  }

  borderCss(shares) {
    const entries = Object.entries(shares).sort((a, b) => b[1] - a[1]);
    const total = entries.reduce((a, [, n]) => a + n, 0);
    if (!total) return "";
    if (entries.length === 1) return this.colorForUser(entries[0][0]);
    let at = 0;
    const stops = [];
    for (const [user, n] of entries) {
      const next = at + (n / total) * 100;
      stops.push(this.colorForUser(user) + " " + at.toFixed(1) + "% " + next.toFixed(1) + "%");
      at = next;
    }
    return "conic-gradient(" + stops.join(", ") + ")";
  }
}

WhatsChanged._test = { parseNameStatus, parseAddedLines, diffCanvas, canvasSummary, kindOf, isIgnored };
module.exports = WhatsChanged;
