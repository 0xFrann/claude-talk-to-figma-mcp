// SPIKE, throwaway. Plugin-side outline of the file: pages > sections (nested) > what sits directly in them.
// Plain JS for Figma's sandbox, appended to code.js by build-probe.mjs. Three strategies over one scan, to compare:
//   live : scan the page on every question, keep nothing
//   dirty: keep the scan; a nodechange event marks the page dirty and the next question scans it again
//   patch: keep the scan; every nodechange event edits it in place (the "AST updated by a middleware" idea)
// plus mcp: the same as dirty, but only commands that pass through handleCommand mark the page (no events).
const OUTLINE_CONTAINERS = ["PAGE", "SECTION"];
// Cursor = "<epoch>.<seq>". The epoch is this run of the plugin: after a restart every old cursor asks for a resync.
const OUTLINE_EPOCH = Date.now().toString(36);
const OUTLINE_LOG_MAX = 5000;
const outline = { pages: {}, seq: 0, dropped: 0, log: [], listening: {}, stats: { events: 0, changes: 0, handlerMs: 0, lastEventAt: 0 } };

function outlineRound(v) { return typeof v === "number" ? Math.round(v * 100) / 100 : null; }

function outlineEntry(node, pageId, parentId) {
  let kids = 0;
  try { kids = "children" in node ? node.children.length : 0; } catch (e) { kids = 0; }
  return {
    id: node.id, name: node.name, type: node.type, page: pageId, parent: parentId,
    x: outlineRound(node.x), y: outlineRound(node.y), w: outlineRound(node.width), h: outlineRound(node.height),
    kids: kids, visible: node.visible !== false
  };
}

function outlineWalk(container, pageId, into) {
  const kids = container.children;
  for (let i = 0; i < kids.length; i++) {
    into[kids[i].id] = outlineEntry(kids[i], pageId, container.id);
    if (kids[i].type === "SECTION") outlineWalk(kids[i], pageId, into);
  }
  return into;
}

function outlineScan(page) { return outlineWalk(page, page.id, {}); }

function outlineSame(a, b) {
  const keys = ["name", "type", "parent", "x", "y", "w", "h", "kids", "visible"];
  return keys.filter(function (k) { return a[k] !== b[k]; });
}

function outlineDiff(before, after) {
  const out = [];
  Object.keys(after).forEach(function (id) {
    if (!before[id]) out.push({ id: id, change: "created", name: after[id].name });
    else {
      const f = outlineSame(before[id], after[id]);
      if (f.length) out.push({ id: id, change: "changed", fields: f, name: after[id].name });
    }
  });
  Object.keys(before).forEach(function (id) {
    if (!after[id]) out.push({ id: id, change: "deleted", name: before[id].name });
  });
  return out;
}

function outlineRemember(changes, pageId, source) {
  const at = Date.now();
  changes.forEach(function (c) { outline.seq++; outline.log.push(Object.assign({ seq: outline.seq, at: at, page: pageId, source: source }, c)); });
  while (outline.log.length > OUTLINE_LOG_MAX) outline.dropped = outline.log.shift().seq;
}

// In-place patch from one NodeChange. `node` may be a RemovedNode (only id, type, removed).
function outlinePatch(nodes, pageId, change) {
  const node = change.node;
  if (change.type === "DELETE" || node.removed) {
    const gone = [node.id];
    while (gone.length) {
      const id = gone.pop();
      delete nodes[id];
      Object.keys(nodes).forEach(function (k) { if (nodes[k].parent === id) gone.push(k); });
    }
    return;
  }
  const parent = node.parent;
  if (parent && OUTLINE_CONTAINERS.indexOf(parent.type) !== -1) {
    nodes[node.id] = outlineEntry(node, pageId, parent.id);
    if (nodes[parent.id]) nodes[parent.id].kids = parent.children.length;
    if (node.type === "SECTION" && change.type === "CREATE") outlineWalk(node, pageId, nodes);
  } else {
    delete nodes[node.id]; // moved inside a frame: out of the outline
    if (parent && nodes[parent.id]) nodes[parent.id].kids = parent.children.length;
  }
}

function outlineOnChange(pageId, event) {
  const t = Date.now();
  const kept = outline.pages[pageId];
  outline.stats.events++;
  outline.stats.changes += event.nodeChanges.length;
  outline.stats.lastEventAt = t;
  if (kept) {
    try {
      event.nodeChanges.forEach(function (c) { outlinePatch(kept.patched, pageId, c); });
    } catch (e) { kept.patchError = String(e && e.message ? e.message : e); }
  }
  outline.stats.handlerMs += Date.now() - t;
}

// Page events never report components, so the dirty flag comes from the document's. Any change makes every page due:
// an instance resized by its main component has no event of its own, on any page.
let outlineDocListening = false;
async function outlineListenDocument() {
  if (outlineDocListening) return;
  outlineDocListening = true;
  const t = Date.now();
  await figma.loadAllPagesAsync();
  outline.stats.loadAllMs = Date.now() - t;
  figma.on("documentchange", function () {
    outline.stats.docEvents = (outline.stats.docEvents || 0) + 1;
    Object.keys(outline.pages).forEach(function (id) { outline.pages[id].eventDirty = true; });
  });
}

async function outlinePage(pageId) {
  await outlineListenDocument();
  const page = await figma.getNodeByIdAsync(pageId);
  if (!page || page.type !== "PAGE") throw new Error("Page not found with ID: " + pageId);
  const t0 = Date.now();
  await page.loadAsync();
  const loadMs = Date.now() - t0;
  if (!outline.listening[pageId]) {
    page.on("nodechange", function (event) { outlineOnChange(pageId, event); });
    outline.listening[pageId] = true;
  }
  return { page: page, loadMs: loadMs };
}

function outlineRescan(page, reason) {
  const t = Date.now();
  const nodes = outlineScan(page);
  const ms = Date.now() - t;
  const kept = outline.pages[page.id];
  if (kept) outlineRemember(outlineDiff(kept.nodes, nodes), page.id, reason);
  outline.pages[page.id] = {
    nodes: nodes, patched: JSON.parse(JSON.stringify(nodes)), mcp: kept ? kept.mcp : JSON.parse(JSON.stringify(nodes)),
    asOf: Date.now(), eventDirty: false, scanMs: ms, patchError: null
  };
  return outline.pages[page.id];
}

// get_outline {pageId?, parentId?, types?, nameContains?, since?, live?}. Compact rows, freshness on every answer.
async function outlineGet(params) {
  const p = params || {};
  const pages = figma.root.children.filter(function (x) { return x.type === "PAGE" && (!p.pageId || x.id === p.pageId); });
  if (p.pagesOnly) return { pages: pages.map(function (x) { return [x.id, x.name]; }), source: "live" };
  const out = { cols: ["id", "name", "type", "parent", "x", "y", "w", "h", "kids"], rows: [], pages: [] };
  const needle = p.nameContains ? String(p.nameContains).toLowerCase() : null;
  for (let i = 0; i < pages.length; i++) {
    const got = await outlinePage(pages[i].id);
    let kept = outline.pages[pages[i].id];
    const stale = !kept || kept.eventDirty || p.live === true;
    if (stale) kept = outlineRescan(got.page, p.live ? "live" : "events");
    out.pages.push({ id: pages[i].id, name: pages[i].name, source: stale ? "live" : "cache", asOf: new Date(kept.asOf).toISOString(), loadMs: got.loadMs, scanMs: stale ? kept.scanMs : 0 });
    Object.keys(kept.nodes).forEach(function (id) {
      const n = kept.nodes[id];
      if (p.parentId && n.parent !== p.parentId) return;
      if (p.types && p.types.indexOf(n.type) === -1) return;
      if (needle && n.name.toLowerCase().indexOf(needle) === -1) return;
      out.rows.push([n.id, n.name, n.type, n.parent, n.x, n.y, n.w, n.h, n.kids]);
    });
  }
  out.cursor = OUTLINE_EPOCH + "." + outline.seq; // continue from here with get_changes: no gap between both reads
  if (p.since) return { since: p.since, pages: out.pages, changes: outline.log.filter(function (c) { return c.at > p.since; }) };
  return out;
}

// get_changes {cursor?, limit?}: what an external subscriber would receive. Never silent about a gap: it says resync.
async function outlineChanges(params) {
  const p = params || {};
  const base = { contract: "1.0", fileKey: figma.fileKey || null };
  const pages = Object.keys(outline.pages);
  for (let i = 0; i < pages.length; i++) {
    if (!outline.pages[pages[i]].eventDirty) continue;
    const page = await figma.getNodeByIdAsync(pages[i]);
    if (page) { outlineRescan(page, "events"); continue; }
    outlineRemember(outlineDiff(outline.pages[pages[i]].nodes, {}), pages[i], "page deleted");
    delete outline.pages[pages[i]];
  }
  const cursor = OUTLINE_EPOCH + "." + outline.seq;
  const watched = Object.keys(outline.pages);
  const resync = function (reason) { return Object.assign(base, { resync: true, reason: reason, cursor: cursor, watched: watched, changes: [] }); };
  if (!p.cursor) return resync("no_cursor");
  const parts = String(p.cursor).split("."), from = Number(parts[1]);
  if (parts[0] !== OUTLINE_EPOCH) return resync("plugin_restarted");
  if (!(from >= 0) || from > outline.seq) return resync("unknown_cursor");
  if (from < outline.dropped) return resync("cursor_too_old");
  const limit = Math.min(Math.max(Number(p.limit) || 200, 1), 1000);
  const all = outline.log.filter(function (c) { return c.seq > from; });
  const changes = all.slice(0, limit);
  return Object.assign(base, {
    resync: false, watched: watched, changes: changes, more: all.length > changes.length,
    cursor: changes.length ? OUTLINE_EPOCH + "." + changes[changes.length - 1].seq : cursor
  });
}

// Which of the strategies is wrong right now? Compares each one with a fresh scan; changes nothing kept.
async function outlineAudit(params) {
  const got = await outlinePage(params.pageId);
  const kept = outline.pages[params.pageId];
  if (!kept) throw new Error("Call get_outline first");
  const truth = outlineScan(got.page);
  const real = outlineDiff(kept.nodes, truth);
  return {
    changedInFigma: real,
    dirtyFlag: kept.eventDirty, // the dirty strategy is wrong only if something changed and no event said so
    dirtyWrong: real.length > 0 && !kept.eventDirty,
    patchWrong: outlineDiff(kept.patched, truth),
    patchError: kept.patchError,
    mcpWrong: outlineDiff(kept.mcp, truth)
  };
}

// Cheap layout checks over the outline alone.
function outlineChecks(nodes, namePattern) {
  const list = Object.keys(nodes).map(function (k) { return nodes[k]; });
  const by = {};
  list.forEach(function (n) { (by[n.parent] = by[n.parent] || []).push(n); });
  const overlaps = [];
  Object.keys(by).forEach(function (parent) {
    const s = by[parent].filter(function (n) { return n.w !== null && n.visible; }).sort(function (a, b) { return a.x - b.x; });
    for (let i = 0; i < s.length; i++) {
      for (let j = i + 1; j < s.length && s[j].x < s[i].x + s[i].w; j++) {
        if (s[i].y < s[j].y + s[j].h && s[j].y < s[i].y + s[i].h) overlaps.push([s[i].id, s[j].id]);
      }
    }
  });
  const re = namePattern ? new RegExp(namePattern) : null;
  return {
    overlaps: overlaps,
    loose: list.filter(function (n) { return n.parent === n.page && n.type !== "SECTION"; }).map(function (n) { return n.id; }),
    badNames: re ? list.filter(function (n) { return !re.test(n.name); }).map(function (n) { return n.id; }) : []
  };
}

// Texts, components and annotations of everything below: what the second step of the idea would keep.
async function outlineDeep(params) {
  const got = await outlinePage(params.pageId);
  const t = Date.now();
  const previous = figma.skipInvisibleInstanceChildren;
  figma.skipInvisibleInstanceChildren = true;
  let nodes = 0, texts = 0, instances = 0, annotated = 0, bytes = 0;
  try {
    const stack = got.page.children.slice();
    while (stack.length) {
      const n = stack.pop();
      nodes++;
      const e = { id: n.id };
      if (n.type === "TEXT") { texts++; e.text = n.characters; }
      if (n.type === "INSTANCE") { instances++; e.instance = n.name; }
      if ("annotations" in n && n.annotations.length) { annotated++; e.notes = n.annotations.length; }
      if (e.text || e.instance || e.notes) bytes += JSON.stringify(e).length;
      if ("children" in n) for (let i = 0; i < n.children.length; i++) stack.push(n.children[i]);
    }
  } finally { figma.skipInvisibleInstanceChildren = previous; }
  return { nodes: nodes, texts: texts, instances: instances, annotated: annotated, bytes: bytes, ms: Date.now() - t, loadMs: got.loadMs };
}

function outlineStats() { return Object.assign({ listening: Object.keys(outline.listening), log: outline.log.length }, outline.stats); }

if (typeof module !== "undefined") module.exports = { outline, outlineScan, outlineDiff, outlineChecks, outlineGet, outlineAudit, outlineOnChange, outlineDeep, outlineStats, outlineChanges };
