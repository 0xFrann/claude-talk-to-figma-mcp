// SPIKE, throwaway: an EXAMPLE of an external consumer. This conversion belongs in the consumer's repo, never in the plugin.
// Outline -> the consumer's own JSON shape, straight to disk (no agent tokens).
//   node example-consumer.mjs <out.json>            asks the probe plugin (port 3999)
//   node example-consumer.mjs --check <boxes.json>  offline: rebuilds a real boxes.json from outline rows and compares
import fs from "fs";
export function toBoxes(answer) {
  const n = new Map(answer.rows.map((r) => [r[0], r])), pageOf = new Map();
  const abs = (r) => { const p = n.get(r[3]); if (!p) { pageOf.set(r[0], r[3]); return [r[4], r[5]]; } const [x, y] = abs(p); pageOf.set(r[0], pageOf.get(p[0])); return [x + r[4], y + r[5]]; };
  return answer.rows.map((r) => { const [absX, absY] = abs(r); return { page: pageOf.get(r[0]), id: r[0], name: r[1], type: r[2], x: r[4], y: r[5], absX, absY, w: r[6], h: r[7], width: r[6], height: r[7], parent: r[3], childrenCount: r[8] }; });
}
const [a, b] = process.argv.slice(2);
if (a === "--check") {
  const real = JSON.parse(fs.readFileSync(b, "utf8")), made = toBoxes({ rows: real.map((x) => [x.id, x.name, x.type, x.parent, x.x, x.y, x.w, x.h, x.childrenCount]) });
  const bad = {}; real.forEach((x, i) => { for (const k of ["page", "id", "name", "type", "x", "y", "absX", "absY", "w", "h", "parent", "childrenCount"]) if (Math.abs(x[k] - made[i][k]) > 0.05 || (typeof x[k] === "string" && x[k] !== made[i][k])) (bad[k] = bad[k] || []).push([x.id, x[k], made[i][k]]); });
  console.log("rows", real.length, "fields that differ", Object.fromEntries(Object.entries(bad).map(([k, v]) => [k, [v.length, v[0]]])));
} else {
  const ws = new WebSocket("ws://localhost:3999"), id = "export-" + Date.now(); let sent = false; const t = performance.now();
  setTimeout(() => { console.error("timeout"); process.exit(1); }, 60000);
  ws.onerror = () => { console.error("no relay on 3999"); process.exit(1); };
  ws.onopen = () => ws.send(JSON.stringify({ type: "join", channel: "devprobe1" }));
  ws.onmessage = (e) => { const d = JSON.parse(e.data), m = d.message; if (d.type === "system" && !sent) { sent = true; ws.send(JSON.stringify({ id, type: "message", channel: "devprobe1", message: { id, command: "get_outline", params: {} } })); }
    if (m && m.id === id && m.error) { console.error(m.error); process.exit(1); }
    if (m && m.id === id && m.result) { const boxes = toBoxes(m.result); fs.writeFileSync(a, JSON.stringify(boxes)); console.log(JSON.stringify({ boxes: boxes.length, ms: Math.round(performance.now() - t), pages: m.result.pages })); process.exit(0); } };
}
