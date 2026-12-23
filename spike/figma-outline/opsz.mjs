// Optical size check for another task. The widths reported on 2026-12-23 were measured with a different text, so this one gives others.
// Probe channel only, throwaway file only, deletes what it creates.
const FILE = "mcp-bench (prueba, borrar)", ws = new WebSocket("ws://localhost:3999"), id = "opsz-" + Date.now(); let sent = false;
const code = `
if (figma.root.name !== ${JSON.stringify(FILE)}) throw new Error("Wrong file: " + figma.root.name);
const F = "Source Serif 4", out = {}, made = [], page = figma.currentPage; await page.loadAsync();
const tryIt = async (name, fn) => { try { out[name] = await fn(); } catch (e) { out[name] = "ERR " + (e && e.message ? e.message : e); } };
const plain = (v) => v === figma.mixed ? "mixed" : v === undefined ? "undefined" : JSON.parse(JSON.stringify(v));
const read = (t) => ({ width: t.width, fontSize: plain(t.fontSize), fontWeight: plain(t.fontWeight), fontName: plain(t.fontName) });
await tryIt("axes", async () => typeof figma.getFontFamilyVariationAxes === "function" ? plain(await figma.getFontFamilyVariationAxes(F)) : "function not available");
const fonts = (await figma.listAvailableFontsAsync()).filter(f => f.fontName.family.startsWith("Source Serif"));
out.fonts = {}; fonts.forEach(f => { (out.fonts[f.fontName.family] = out.fonts[f.fontName.family] || []).push(f.fontName.style); });
out.firstFontEntry = plain(fonts.find(f => f.fontName.family === F) || null);
const semi = fonts.map(f => f.fontName).find(f => f.family === F && /^semi ?bold$/i.test(f.style));
const mk = async () => { const t = figma.createText(); made.push(t); page.appendChild(t); await figma.loadFontAsync(t.fontName); return t; };
const setOpsz = async (target, base) => { const v = { family: base.family, style: base.style, variationSettings: Object.assign({}, base.variationSettings || {}, { wght: 600, opsz: 14 }) }; await figma.loadFontAsync(v); target.fontName = v; };
let style = null;
try {
  if (!semi) throw new Error("No SemiBold style of " + F);
  await figma.loadFontAsync(semi);
  const t = await mk(); t.fontName = semi; t.characters = "Texto de ejemplo"; t.fontSize = 22; t.textAutoResize = "WIDTH_AND_HEIGHT"; out.asIs = read(t);
  await tryIt("opsz14", async () => { await setOpsz(t, semi); return read(t); });
  await tryIt("at30", async () => { await figma.loadFontAsync(t.fontName); t.fontSize = 30; return read(t); });
  await tryIt("backTo22", async () => { t.fontSize = 22; return read(t); });
  style = figma.createTextStyle(); style.name = "spike-opsz";
  await tryIt("style", async () => { await figma.loadFontAsync(style.fontName); await setOpsz(style, semi); style.fontSize = 22; return { fontName: plain(style.fontName), fontSize: style.fontSize }; });
  const u = await mk(); u.fontName = semi; u.characters = "Texto de ejemplo"; u.textAutoResize = "WIDTH_AND_HEIGHT";
  await tryIt("textWithStyle", async () => { await u.setTextStyleIdAsync(style.id); return read(u); });
  await tryIt("styleAt30", async () => { style.fontSize = 30; return { style: plain(style.fontName), text: read(u) }; });
  await tryIt("styleBackTo22", async () => { style.fontSize = 22; return { style: plain(style.fontName), text: read(u) }; });
} catch (e) { out.error = String(e && e.message ? e.message : e); }
finally { made.forEach(n => { try { n.remove(); } catch (e) { out.cleanup = String(e); } }); if (style) style.remove(); }
out.left = { nodes: made.filter(n => !n.removed).length, styles: (await figma.getLocalTextStylesAsync()).filter(s => s.name === "spike-opsz").length };
return out;`;
setTimeout(() => { console.error("timeout"); process.exit(1); }, 90000);
ws.onerror = () => { console.error("no relay on 3999"); process.exit(1); };
ws.onopen = () => ws.send(JSON.stringify({ type: "join", channel: "devprobe1" }));
ws.onmessage = (e) => { const d = JSON.parse(e.data), m = d.message; if (d.type === "system" && !sent) { sent = true; ws.send(JSON.stringify({ id, type: "message", channel: "devprobe1", message: { id, command: "probe", params: { code } } })); } if (m && m.id === id && (m.result || m.error)) { console.log(JSON.stringify(m.result || { error: m.error }, null, 1)); process.exit(m.error ? 1 : 0); } };
