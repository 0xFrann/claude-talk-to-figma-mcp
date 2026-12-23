// SPIKE: the outline over a real file's boxes (no Figma). node offline.mjs <boxes.json> [name to search]
import fs from "fs"; import { createRequire } from "module"; import { performance } from "perf_hooks";
const load = createRequire(import.meta.url), code = fs.readFileSync(new URL("./outline.js", import.meta.url), "utf8");
const mod = { exports: {} }; new Function("module", "figma", code)(mod, {}); const O = mod.exports;
const boxes = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const tok = (x) => Math.round((typeof x === "string" ? x : JSON.stringify(x)).length / 4);
const nodes = {}; for (const b of boxes) nodes[b.id] = { id: b.id, name: b.name, type: b.type, page: b.page, parent: b.parent, x: b.x, y: b.y, w: b.w, h: b.h, kids: b.childrenCount, visible: true };
const all = Object.values(nodes), pages = [...new Set(all.map((n) => n.page))], kidsOf = (id) => all.filter((n) => n.parent === id);
// today: get_pages + get_node_children for each page and section (200 per answer), in the plugin's shape
const today = (id, type) => { const k = kidsOf(id); let t = 0, calls = 0; for (let o = 0; o === 0 || o < k.length; o += 200) { calls++; t += tok({ nodeId: id, name: (nodes[id] || {}).name || "page", type, total: k.length, offset: o, limit: 200, hasMore: o + 200 < k.length, children: k.slice(o, o + 200).map((n) => ({ id: n.id, name: n.name, type: n.type, x: n.x, y: n.y, width: n.w, height: n.h, visible: true, childCount: n.kids })) }); } return [calls, t]; };
const sections = all.filter((n) => n.type === "SECTION"); let calls = 1, t = 100;
for (const p of pages) { const [c, k] = today(p, "PAGE"); calls += c; t += k; } for (const s of sections) { const [c, k] = today(s.id, "SECTION"); calls += c; t += k; }
const row = (n) => [n.id, n.name, n.type, n.parent, n.x, n.y, n.w, n.h, n.kids];
console.log("nodes", all.length, "pages", pages.length, "sections", sections.length);
console.log("today, whole outline:", calls, "calls", t, "tokens");
console.log("outline, whole, rows:", 1, "call", tok(all.map(row)), "tokens; sections only:", tok(sections.map(row)));
const needle = all.filter((n) => n.name.toLowerCase().includes((process.argv[3] || "section").toLowerCase())); console.log("outline, search by name:", needle.length, "rows", tok(needle.map(row)), "tokens");
const t0 = performance.now(), c = O.outlineChecks(nodes, null); console.log("checks:", c.overlaps.length, "overlaps", c.loose.length, "loose", (performance.now() - t0).toFixed(1), "ms, answer", tok(c), "tokens");
const byType = {}; for (const [a, b] of c.overlaps) { const k = [nodes[a].type, nodes[b].type].sort().join("+"); byType[k] = (byType[k] || 0) + 1; } console.log("overlaps by type", byType);
