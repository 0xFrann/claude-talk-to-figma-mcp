// SPIKE: measurements in Figma. Only the probe channel on port 3999, only in the throwaway file.
//   node live.mjs <results.json> [seed] [reads] [edits] [bulk] [clean]
import fs from "fs";
const FILE = "mcp-bench (prueba, borrar)", out = process.argv[2], steps = process.argv.slice(3);
const ws = new WebSocket("ws://localhost:3999"), waiting = new Map(); let n = 0, joined; const ready = new Promise((r) => (joined = r));
ws.onopen = () => ws.send(JSON.stringify({ type: "join", channel: "devprobe1" }));
ws.onmessage = (e) => { const d = JSON.parse(e.data); if (d.type === "system") joined(); const m = d.message; if (m && waiting.has(m.id) && (m.result !== undefined || m.error !== undefined)) { waiting.get(m.id)(m); waiting.delete(m.id); } };
ws.onerror = () => { console.error("no relay on 3999"); process.exit(1); };
await ready;
const send = (command, params = {}) => new Promise((ok, no) => { const id = `spike-${process.pid}-${n++}`; const t = setTimeout(() => no(new Error(command + ": local timeout")), 110000); waiting.set(id, (m) => { clearTimeout(t); m.error !== undefined ? no(new Error(command + ": " + m.error)) : ok(m.result); }); ws.send(JSON.stringify({ id, type: "message", channel: "devprobe1", message: { id, command, params: { ...params, commandId: id } } })); });
const probe = (code) => send("probe", { code }), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tok = (x) => Math.round(JSON.stringify(x).length / 4);
const timed = async (command, params) => { const t = performance.now(), r = await send(command, params); return { ms: Math.round((performance.now() - t) * 10) / 10, tokens: tok(r), r }; };
const med = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];
const res = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : {}; const save = () => fs.writeFileSync(out, JSON.stringify(res, null, 1));
const name = await probe("return figma.root.name"); if (name !== FILE) { console.error("Wrong file: " + name); process.exit(1); }
const S = "const page = figma.root.children.find(p => p.name === 'cache-spike'); if (page) await page.loadAsync();";
const pageId = async () => probe(S + "return page ? page.id : null");
if (steps.includes("seed")) {
  console.log("pages before", JSON.stringify(await probe("return figma.root.children.map(p => [p.id, p.name])")));
  if (!(await pageId())) await probe("const p = figma.createPage(); p.name = 'cache-spike'; return p.id");
  const t = performance.now();
  await probe(S + `await figma.loadFontAsync({family:'Inter',style:'Regular'});
    const c = figma.createComponent(); c.name = 'Btn'; c.resize(80, 30); page.appendChild(c); c.x = -400;
    const f = figma.createFrame(); f.name = 'seed'; f.resize(300, 400); page.appendChild(f); f.x = -800;
    for (let i = 0; i < 8; i++) { const t = figma.createText(); t.characters = 'Texto de prueba ' + i; f.appendChild(t); t.y = i * 30; const r = figma.createFrame(); r.resize(50, 20); f.appendChild(r); r.x = 200; r.y = i * 30; const q = figma.createRectangle(); q.resize(5, 5); r.appendChild(q); }
    f.appendChild(c.createInstance()); return f.id`);
  for (let s = 0; s < 20; s++) await probe(S + `const f = page.children.find(n => n.name === 'seed'); const s = figma.createSection(); s.name = 'Seccion ${s}'; page.appendChild(s); s.resizeWithoutConstraints(3400, 2200); s.x = ${(s % 5) * 3600}; s.y = ${Math.floor(s / 5) * 2400};
    for (let i = 0; i < 50; i++) { const c = f.clone(); c.name = '${s}.' + i + ' Pantalla'; s.appendChild(c); c.x = 20 + (i % 10) * 330; c.y = 20 + Math.floor(i / 10) * 430; } return 1`);
  console.log("seeded in", Math.round(performance.now() - t), "ms");
}
const id = await pageId();
if (steps.includes("reads")) {
  const r = (res.reads = { deep: await send("outline_deep", { pageId: id }) });
  const first = await timed("get_outline", { pageId: id }); r.first = { ms: first.ms, tokens: first.tokens, rows: first.r.rows.length, page: first.r.pages[0] };
  const live = [], cache = [], scans = []; for (let i = 0; i < 15; i++) { const a = await timed("get_outline", { pageId: id, live: true }); live.push(a.ms); scans.push(a.r.pages[0].scanMs); cache.push((await timed("get_outline", { pageId: id })).ms); }
  r.liveMs = med(live); r.scanMs = med(scans); r.cacheMs = med(cache);
  const sec = await timed("get_outline", { pageId: id, types: ["SECTION"] }); r.sections = { ms: sec.ms, tokens: sec.tokens }; const q = await timed("get_outline", { pageId: id, nameContains: "7.1" }); r.search = { ms: q.ms, tokens: q.tokens, rows: q.r.rows.length };
  const f = await timed("find_nodes", { rootId: id, nameContains: "7.1 " }); r.searchToday = { ms: f.ms, tokens: f.tokens, scanned: f.r.scanned, more: !!f.r.nextCursor };
  let ms = 0, tokens = 0, calls = 0; const add = async (c, p) => { const a = await timed(c, p); ms += a.ms; tokens += a.tokens; calls++; return a.r; };
  await add("get_pages"); await add("get_node_children", { nodeId: id, limit: 200 }); for (const s of sec.r.rows) await add("get_node_children", { nodeId: s[0], limit: 200 }); r.today = { calls, ms: Math.round(ms), tokens };
  const c = await send("outline_checks", { pageId: id, namePattern: "^\\d+\\.\\d+ |^Seccion" }); r.checks = { ms: c.ms, overlaps: c.overlaps.length, loose: c.loose.length, badNames: c.badNames.length };
  console.log(JSON.stringify(r));
}
if (steps.includes("edits")) {
  const sec = (i) => `const s = page.children.find(n => n.name === 'Seccion ${i}');`, rows = []; await probe(S + "const b = page.children.find(n => n.type === 'COMPONENT'); b.name = 'Btn'; for (const i of [1, 19]) if (!page.children.some(n => n.name === 'Seccion ' + i)) { const c = page.children.find(n => n.name === 'Seccion 8').clone(); page.appendChild(c); c.name = 'Seccion ' + i; } return 1");
  const E = [["rename", sec(1) + "s.children[0].name = 'x' + Date.now()"], ["move", sec(1) + "s.children[1].x += 7"], ["resize", sec(1) + "s.children[2].resize(310, 410)"], ["hide", sec(1) + "s.children[3].visible = !s.children[3].visible"],
    ["delete", sec(1) + "s.children[4].remove()"], ["duplicate", sec(1) + "s.appendChild(s.children[5].clone())"], ["reparent to other section", sec(1) + "page.children.find(n => n.name === 'Seccion 2').appendChild(s.children[6])"],
    ["move out of section to page", sec(1) + "page.appendChild(s.children[7])"], ["move into a frame", sec(1) + "s.children[8].appendChild(s.children[9])"], ["group two frames", sec(1) + "figma.group([s.children[10], s.children[11]], s)"],
    ["create inside a frame", sec(1) + "s.children[12].appendChild(figma.createRectangle())"], ["delete inside a frame", sec(1) + "s.children[13].children[0].remove()"], ["text inside a frame", sec(1) + "await figma.loadFontAsync({family:'Inter',style:'Regular'}); s.children[14].children[0].characters = 'otro ' + Date.now()"],
    ["delete a section", "page.children.find(n => n.name === 'Seccion 19') && page.children.find(n => n.name === 'Seccion 19').remove()"], ["duplicate a section", sec(2) + "const c = s.clone(); page.appendChild(c); c.x = -5000"], ["rename section", sec(3) + "s.name = 'Seccion 3b'; "], ["restore section name", "page.children.find(n => n.name === 'Seccion 3b').name = 'Seccion 3'"],
    ["auto layout grows a frame", sec(4) + "const f = s.children[0]; f.layoutMode = 'VERTICAL'; f.primaryAxisSizingMode = 'AUTO'"], ["child grows hug frame", sec(4) + "s.children[0].children[1].resize(50, 220)"],
    ["prepare top instance", sec(5) + "const m = page.children.find(n => n.name === 'Btn'); const i = m.createInstance(); s.appendChild(i)"], ["resize main component", "const m = page.children.find(n => n.name === 'Btn'); m.resize(m.width + 13, m.height)"], ["rename main component", "const m = page.children.find(n => n.name === 'Btn'); m.name = m.name + 'x'"], ["restore main name", "const m = page.children.find(n => n.name.startsWith('Btnx')); m.name = 'Btn'"],
    ["rename then undo", sec(6) + "figma.commitUndo(); s.children[0].name = 'undo me'; figma.commitUndo(); figma.triggerUndo()"], ["undo a delete", sec(6) + "figma.commitUndo(); s.children[1].remove(); figma.commitUndo(); await new Promise(r => setTimeout(r, 300)); figma.triggerUndo()"], ["reorder", sec(6) + "s.insertChild(0, s.children[5])"], ["ungroup", sec(1) + "const g = s.children.find(n => n.type === 'GROUP'); g && figma.ungroup(g)"], ["20 edits at once", sec(7) + "s.children.slice(0, 20).forEach(n => { n.y += 3 })"], ["edit on another page", "const o = figma.root.children.find(p => p !== page); await o.loadAsync(); const r = figma.createRectangle(); o.appendChild(r); r.name = 'cache-spike-temp'; r.remove()"]];
  for (const [label, code] of E) for (let k = 0; k < (process.env.ROUNDS || 1); k++) {
    await send("get_outline", { pageId: id }); await sleep(300); await send("get_outline", { pageId: id, live: true });
    const row = { label }; try { await probe(S + code + "; return 1"); } catch (e) { row.error = e.message; }
    const at = performance.now(); let a = await send("outline_audit", { pageId: id }); row.changed = a.changedInFigma.length; row.now = { dirtyWrong: a.dirtyWrong, patch: a.patchWrong.length, mcp: a.mcpWrong.length };
    while (a.dirtyWrong && performance.now() - at < 3000) { await sleep(20); a = await send("outline_audit", { pageId: id }); } row.eventLagMs = a.dirtyFlag ? Math.round(performance.now() - at) : null;
    await sleep(700); a = await send("outline_audit", { pageId: id }); row.later = { changed: a.changedInFigma.length, dirtyWrong: a.dirtyWrong, patch: a.patchWrong.length, patchWhat: a.patchWrong.slice(0, 2), mcp: a.mcpWrong.length, patchError: a.patchError };
    await send("outline_sync", { pageId: id }); rows.push(row); console.log(JSON.stringify(row));
  }
  const real = rows.filter((x) => !x.error && x.later.changed); res.edits = { rows, summary: { edits: real.length, mcpWrong: real.filter((x) => x.later.mcp).length, patchWrong: real.filter((x) => x.later.patch).length, dirtyWrongAfter1s: real.filter((x) => x.later.dirtyWrong).length, dirtyWrongAtOnce: real.filter((x) => x.now.dirtyWrong).length } }; console.log(JSON.stringify(res.edits.summary));
}
if (steps.includes("bulk")) {
  await send("get_outline", { pageId: id }); const code = S + "const l = []; page.children.filter(n => n.type === 'SECTION').forEach(s => l.push(...s.children)); const t = Date.now(); l.forEach(n => { n.x += 1 }); return { n: l.length, ms: Date.now() - t }";
  const s0 = await send("outline_stats"), a = await probe(code); await sleep(3000); const s1 = await send("outline_stats");
  res.bulk = { edited: a, events: s1.events - s0.events, changes: s1.changes - s0.changes, handlerMs: s1.handlerMs - s0.handlerMs }; console.log(JSON.stringify(res.bulk));
}
if (steps.includes("clean")) console.log(await probe(S + "if (page) { const o = figma.root.children.find(p => p !== page); await figma.setCurrentPageAsync(o); page.remove(); } return figma.root.children.map(p => p.name)"));
save(); ws.close(); process.exit(0);
