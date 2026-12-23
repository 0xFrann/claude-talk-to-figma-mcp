// SPIKE: commands of the probe plugin. Appended after code.js and outline.js.
const outlineBaseHandle = handleCommand;
handleCommand = async function (command, params) {
  switch (command) {
    case "get_outline": return await outlineGet(params);
    case "get_changes": return await outlineChanges(params);
    case "outline_audit": return await outlineAudit(params);
    case "outline_checks": {
      await outlineGet({ pageId: params.pageId });
      const t = Date.now();
      const r = outlineChecks(outline.pages[params.pageId].nodes, params.namePattern);
      return Object.assign({ ms: Date.now() - t }, r);
    }
    case "outline_deep": return await outlineDeep(params);
    case "outline_sync": { const n = {}; const pg = await figma.getNodeByIdAsync(params.pageId); outline.pages[params.pageId].mcp = outlineScan(pg); return n; }
    case "outline_stats": return outlineStats();
    case "probe": return await eval("(async () => {" + params.code + "})()");
  }
  const result = await outlineBaseHandle(command, params);
  // The middleware: what passes through here refreshes the "mcp" copy. "probe" does not: it plays the person editing by hand.
  if (!/^(get_|find_|scan_|export_|ping)/.test(command)) {
    Object.keys(outline.pages).forEach(function (id) {
      const page = figma.root.children.filter(function (x) { return x.id === id; })[0];
      if (page) outline.pages[id].mcp = outlineScan(page);
    });
  }
  return result;
};
