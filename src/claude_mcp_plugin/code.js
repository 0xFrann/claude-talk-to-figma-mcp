// This is the main code file for the Claude MCP Figma plugin
// It handles Figma API commands

const PLUGIN_STARTED_AT = new Date().toISOString();

// Safe color channel parser: returns a valid 0-1 number or NaN.
// Unlike `parseFloat(x) || 0`, this does NOT silently fall back to 0 (black).
function safeChannel(value) {
  if (value === undefined || value === null) return NaN;
  var n = typeof value === "number" ? value : parseFloat(value);
  return isNaN(n) ? NaN : Math.max(0, Math.min(1, n));
}

// Build a Figma paint from an {r, g, b, a?} color object.
function safePaint(color) {
  if (!color || typeof color !== "object") return null;
  var r = safeChannel(color.r);
  var g = safeChannel(color.g);
  var b = safeChannel(color.b);
  if (isNaN(r) || isNaN(g) || isNaN(b)) return null;
  var a = safeChannel(color.a);
  return {
    type: "SOLID",
    color: { r: r, g: g, b: b },
    opacity: isNaN(a) ? 1 : a,
  };
}

// Plugin state
const state = {
  serverPort: 3055, // Default port
};

// Helper function for progress updates
function sendProgressUpdate(commandId, commandType, status, progress, totalItems, processedItems, message, payload = null) {
  const update = {
    type: 'command_progress',
    commandId,
    commandType,
    status,
    progress,
    totalItems,
    processedItems,
    message,
    timestamp: Date.now()
  };

  // Add optional chunk information if present
  if (payload) {
    if (payload.currentChunk !== undefined && payload.totalChunks !== undefined) {
      update.currentChunk = payload.currentChunk;
      update.totalChunks = payload.totalChunks;
      update.chunkSize = payload.chunkSize;
    }
    update.payload = payload;
  }

  // Send to UI
  figma.ui.postMessage(update);
  console.log(`Progress update: ${status} - ${progress}% - ${message}`);

  return update;
}

// ─── Pauses ────────────────────────────────────────────────────────────────
// EXTERNAL: in a tab hidden behind another, Chromium holds timers back up to a minute, more so the ones that follow one
// another; with the screen locked, longer. Figma waits on timers of its own inside loadFontAsync, getCSSAsync and
// exportAsync as SVG, so they hang too. Messages are not held back, and one in between starts the count of timers
// again. clientStorage is not a way out: in a hidden tab it stopped answering at times. Live 2026-12-24.
// INVARIANT: every wait goes through giveTurn, pause or failAfter, and those three calls of Figma through
// afterTurn. A timer of its own in a loop can take a minute each lap.
const LATE_TIMER_MS = 100;
const TURN_MAX_MS = 10;
const LATE_TIMERS_LAST_MS = 120000;
const UI_LATE_MS = 1000;
let lateTimerAt = null;
let pendingTimer = null;
let turnsAsked = [];
let turnsWaitSince = 0;
let turnAskedAt = 0;
let uiMute = false; // it left a turn without an answer, and has not answered since
let watchingUi = false;

function timersAreLate() {
  return lateTimerAt !== null && Date.now() - lateTimerAt < LATE_TIMERS_LAST_MS;
}

// A message to the UI of the plugin and back.
// INVARIANT: it always ends, also when the UI does not answer (an answer lost, or a ui.html from before "turn"): then a
// timer ends it, late in a hidden tab. A UI that is mute is asked again every time, and used as soon as it answers.
function turnWithoutTimer() {
  return new Promise(function (resolve) {
    turnsAsked.push(resolve);
    const first = turnsAsked.length === 1;
    if (first) turnsWaitSince = Date.now();
    if (first || Date.now() - turnAskedAt >= UI_LATE_MS) askUiForTurn();
    if (!uiMute) watchUi();
    else if (first) setTimeout(endTurns, 1);
  });
}

function askUiForTurn() {
  turnAskedAt = Date.now();
  figma.ui.postMessage({ type: "turn" });
}

// One timer for all the turns: there can be thousands in a second.
function watchUi() {
  if (watchingUi) return;
  watchingUi = true;
  setTimeout(function () {
    watchingUi = false;
    if (!turnsAsked.length) return;
    if (Date.now() - turnsWaitSince < UI_LATE_MS) return watchUi();
    uiMute = true;
    endTurns();
  }, UI_LATE_MS);
}

function endTurns() {
  const asked = turnsAsked;
  turnsAsked = [];
  asked.forEach(function (resolve) { resolve(); });
}

function turnAnswered() {
  uiMute = false;
  endTurns();
}

// Lets Figma attend the person, the messages of the UI and its own events, and goes on.
async function giveTurn() {
  if (!pendingTimer) {
    const timer = { waited: 0 };
    pendingTimer = timer;
    setTimeout(function () {
      pendingTimer = null;
      if (timer.waited >= LATE_TIMER_MS) lateTimerAt = Date.now();
    }, 1); // not 0: those can come on time in a hidden tab, and nothing would tell that it is hidden
  }
  const mine = pendingTimer;
  do {
    const asked = Date.now();
    await turnWithoutTimer();
    // WHY: a longer turn is work of this plugin or of Figma, which delays the timer too and says nothing about the tab.
    mine.waited += Math.min(Date.now() - asked, TURN_MAX_MS);
    if (pendingTimer === mine && mine.waited >= LATE_TIMER_MS) lateTimerAt = Date.now();
  } while (pendingTimer === mine && !timersAreLate());
}

async function pause(ms) {
  const until = Date.now() + ms;
  do {
    await giveTurn();
  } while (Date.now() < until);
}

async function afterTurn(work) {
  const turn = turnWithoutTimer();
  if (!uiMute) await turn; // a timer would not start the count again, and could take a minute
  return await work();
}

function loadFont(font) {
  return afterTurn(function () { return figma.loadFontAsync(font); });
}

// The answer of the promise, or an error with that message if it takes longer.
async function failAfter(ms, message, promise) {
  const until = Date.now() + ms;
  let settled = false;
  const limit = (async function () {
    while (!settled) {
      if (Date.now() >= until) throw new Error(message);
      await giveTurn();
    }
  })();
  try {
    return await Promise.race([promise, limit]);
  } finally {
    settled = true;
  }
}

function withinTime(promise, ms, what) {
  return failAfter(ms, what + ": time limit reached", promise);
}

// ─── UI window ─────────────────────────────────────────────────────────────
// Sizes for the expanded panel and the minimized floating pill.
const UI_SIZE = {
  expanded: { width: 300, height: 216 },
  minimized: { width: 88, height: 32 },
};

// Channel IDs are persisted per file so closing/reopening the plugin (or
// reloading it) rejoins the same channel and the agent doesn't need a new ID.
const FILE_KEY = figma.fileKey || "default";

async function loadUiPrefs() {
  try {
    const prefs = (await figma.clientStorage.getAsync("ui-prefs")) || {};
    const channels = (await figma.clientStorage.getAsync("channels")) || {};
    return {
      minimized: !!prefs.minimized,
      theme: prefs.theme === "light" ? "light" : "dark",
      channel: typeof channels[FILE_KEY] === "string" ? channels[FILE_KEY] : null,
    };
  } catch (e) {
    return { minimized: false, theme: "dark", channel: null };
  }
}

async function saveUiPref(key, value) {
  try {
    const prefs = (await figma.clientStorage.getAsync("ui-prefs")) || {};
    prefs[key] = value;
    await figma.clientStorage.setAsync("ui-prefs", prefs);
  } catch (e) {
    console.warn("Could not save UI pref", key, e);
  }
}

async function saveChannel(channel) {
  try {
    const channels = (await figma.clientStorage.getAsync("channels")) || {};
    channels[FILE_KEY] = channel;
    await figma.clientStorage.setAsync("channels", channels);
  } catch (e) {
    console.warn("Could not save channel", e);
  }
}

let uiPrefsPromise = loadUiPrefs();


// Show UI (size depends on the last minimized state, resized once prefs load)
figma.showUI(__html__, { width: UI_SIZE.expanded.width, height: UI_SIZE.expanded.height });
uiPrefsPromise.then((prefs) => {
  if (prefs.minimized) figma.ui.resize(UI_SIZE.minimized.width, UI_SIZE.minimized.height);
});

// Plugin commands from UI
figma.ui.onmessage = async (msg) => {
  switch (msg.type) {
    case "ui-ready": {
      // UI finished loading: hand it the persisted channel + prefs; it auto-connects.
      const prefs = await uiPrefsPromise;
      figma.ui.postMessage(Object.assign({ type: "init", fileKey: FILE_KEY }, prefs));
      break;
    }
    case "set-minimized": {
      const size = msg.minimized ? UI_SIZE.minimized : UI_SIZE.expanded;
      figma.ui.resize(size.width, size.height);
      saveUiPref("minimized", !!msg.minimized);
      break;
    }
    case "set-theme":
      saveUiPref("theme", msg.theme === "light" ? "light" : "dark");
      break;
    case "save-channel":
      if (typeof msg.channel === "string") saveChannel(msg.channel);
      break;
    case "update-settings":
      updateSettings(msg);
      break;
    case "notify":
      figma.notify(msg.message, msg.timeout ? { timeout: msg.timeout } : undefined);
      break;
    case "turn":
      turnAnswered();
      break;
    case "connection-lost":
      connectionLost();
      break;
    case "close-plugin":
      figma.closePlugin();
      break;
    case "execute-command":
      // Execute commands received from UI (which gets them from WebSocket)
      try {
        checkExpectedFile(msg.params);
        const result = await handleCommand(msg.command, msg.params);
        // Send result back to UI
        figma.ui.postMessage({
          type: "command-result",
          id: msg.id,
          result,
        });
      } catch (error) {
        figma.ui.postMessage({
          type: "command-error",
          id: msg.id,
          error: explainDisconnected(describeRejection(msg.command, error)),
        });
      }
      break;
  }
};

function describeRejection(command, error) {
  if (typeof error === "string") {
    if (error) return error;
  } else if (error && typeof error === "object") {
    if (typeof error.message === "string" && error.message) return error.message;
    try {
      const text = JSON.stringify(error);
      if (text && text !== "{}") return text;
    } catch (e) {
      // circular: fall through to String()
    }
    const fallback = String(error);
    if (fallback && fallback !== "[object Object]" && fallback !== "Error") return fallback;
  } else if (error !== undefined && error !== null) {
    return String(error);
  }
  return "Command " + command + " failed without a message";
}

// Update plugin settings
function updateSettings(settings) {
  if (settings.serverPort) {
    state.serverPort = settings.serverPort;
  }

  figma.clientStorage.setAsync("settings", {
    serverPort: state.serverPort,
  });
}

// INVARIANT: every handler looks nodes up with getNodeByIdSafe, never figma.getNodeByIdAsync.
// An id this plugin removed itself answers null at once, without asking Figma.
const NODE_LOOKUP_TIMEOUT_MS = 15000;
const REMOVED_IDS_TTL_MS = 2 * 60 * 1000;
const REMOVED_IDS_MAX = 5000;
const removedIds = new Map();

function rememberRemoved(node) {
  const now = Date.now();
  if (removedIds.size > REMOVED_IDS_MAX) removedIds.clear();
  const ids = [];
  const walk = function (n, budget) {
    ids.push(n.id);
    if (n.type === "INSTANCE" || !("children" in n)) return;
    const kids = n.children || [];
    for (let i = 0; i < kids.length && budget.left > 0; i++) {
      budget.left--;
      walk(kids[i], budget);
    }
  };
  try {
    walk(node, { left: 500 });
  } catch (error) {
    if (ids.indexOf(node.id) === -1) ids.push(node.id);
  }
  ids.forEach(function (id) { removedIds.set(id, now); });
  return ids;
}

function forgetRemoved(ids) {
  ids.forEach(function (id) { removedIds.delete(id); });
}

function isRemovedId(nodeId) {
  const at = removedIds.get(nodeId);
  if (at === undefined) return false;
  if (Date.now() - at > REMOVED_IDS_TTL_MS) {
    removedIds.delete(nodeId);
    return false;
  }
  return true;
}

// EXTERNAL: Figma rejects its own promises with a plain string, not an Error, so error.message is undefined.
function errorText(error) {
  return error && typeof error.message === "string" && error.message ? error.message : String(error);
}

// EXTERNAL: Figma raises this when the file's tab is not joined to Figma's servers and a call has to
// ask them. The relay is a different connection.
const DISCONNECTED_TEXT = /Unable to establish connection to Figma after \d+ seconds\.( Please check your internet connection\.)?/g;
// INVARIANT: no quotes, backslashes or line breaks: it is inserted into errors that carry JSON.
const DISCONNECTED_NOTE = " (The tab of this file in Figma is not connected to Figma's servers right now, and this call needs them. " +
  "The plugin and the relay do work: nodes on pages already loaded can still be read and written. " +
  "Someone has to look at the tab in Figma until it reconnects.)";

// WHY: only adds the note after Figma's sentence, once: the rest of the error (a batch report, what failed) stays.
function explainDisconnected(text) {
  return text.split(DISCONNECTED_NOTE).join("").replace(DISCONNECTED_TEXT, function (sentence) {
    return sentence + DISCONNECTED_NOTE;
  });
}

function outerInstanceId(nodeId) {
  const match = /^I([^;]+);/.exec(String(nodeId));
  return match ? match[1] : null;
}

// PERF: a nested instance prefixes the ids of everything inside it, so only the one on the path is entered.
function findSublayer(parent, nodeId) {
  const kids = parent.children || [];
  for (let i = 0; i < kids.length; i++) {
    const kid = kids[i];
    if (kid.id === nodeId) return kid;
    if (!("children" in kid)) continue;
    if (kid.type === "INSTANCE" && nodeId.indexOf(kid.id + ";") !== 0) continue;
    const found = findSublayer(kid, nodeId);
    if (found) return found;
  }
  return null;
}

// EXTERNAL: getNodeByIdAsync on a sublayer id (I<instance>;<layer>) does not load the instance's page
// (null for a layer that exists) and always needs Figma's servers, even with the layer loaded. The
// instance's own id has neither problem, and its children are read without asking anyone.
async function getSublayer(nodeId) {
  const instance = await lookupNode(outerInstanceId(nodeId));
  if (!instance) return null;
  const skipped = figma.skipInvisibleInstanceChildren;
  if (skipped) figma.skipInvisibleInstanceChildren = false;
  try {
    return findSublayer(instance, nodeId);
  } finally {
    if (skipped) figma.skipInvisibleInstanceChildren = skipped;
  }
}

async function lookupNode(nodeId) {
  try {
    return await figma.getNodeByIdAsync(nodeId);
  } catch (error) {
    const text = errorText(error);
    const explained = explainDisconnected(text);
    if (explained === text) throw error;
    throw new Error(`Node ${nodeId} could not be loaded: its page is not loaded yet, or the id does not exist. ${explained}`);
  }
}

// WHY: asks Figma every time, also for an id this plugin removed: a write is checked against this one.
async function findNode(nodeId) {
  if (!nodeId) return null;
  if (!outerInstanceId(nodeId)) return await lookupNode(nodeId);
  return await failAfter(NODE_LOOKUP_TIMEOUT_MS, `Figma did not load the instance of ${nodeId} within ${NODE_LOOKUP_TIMEOUT_MS / 1000} s. It is still loading its page or sending earlier changes; read the instance and then repeat the call.`, getSublayer(nodeId));
}

async function getNodeByIdSafe(nodeId) {
  if (!nodeId || isRemovedId(nodeId) || isRemovedId(outerInstanceId(nodeId))) return null;
  return await findNode(nodeId);
}

const BATCH_MAX_OPERATIONS = 200;
const BATCH_MAX_INPUT_BYTES = 1024 * 1024;
const BATCH_MAX_RESPONSE_BYTES = 48 * 1024;
const BATCH_DEFAULT_TIMEOUT_MS = 90000;

const BATCH_CREATES = [
  "create_rectangle", "create_frame", "create_text", "create_ellipse", "create_polygon", "create_star",
  "create_line", "create_section", "create_component_instance", "clone_node"
];
const BATCH_NODE_WRITES = [
  "set_fill_color", "set_stroke_color", "move_node", "resize_node", "rotate_node", "rename_node",
  "set_node_properties", "set_corner_radius", "set_auto_layout", "set_child_layout", "set_stroke_style",
  "set_text_content", "set_text_properties", "set_font_name", "set_font_size", "set_font_weight",
  "set_letter_spacing", "set_line_height", "set_paragraph_spacing", "set_text_case", "set_text_decoration",
  "set_text_align", "set_effects", "set_gradient", "set_effect_style_id", "set_text_style_id",
  "apply_variable_to_node"
];
const BATCH_STYLE_WRITES = ["create_effect_style", "update_effect_style"];
const BATCH_STRUCTURE_WRITES = ["insert_child", "set_instance_variant", "set_reactions"];
const BATCH_CREATED_ONLY = { insert_child: "childId", set_instance_variant: "nodeId", set_reactions: "nodeId" };
const BATCH_COMMANDS = BATCH_CREATES.concat(BATCH_NODE_WRITES, BATCH_STYLE_WRITES, BATCH_STRUCTURE_WRITES, ["set_variable", "delete_node"]);

const BATCH_GEOMETRY_WRITES = ["resize_node", "set_auto_layout", "set_child_layout"];
const BATCH_GEOMETRY_FIELDS = /^(width|height|min|max|padding|itemSpacing|counterAxisSpacing|horizontalPadding|verticalPadding|grid)/;
const BATCH_MAX_SNAPSHOT_NODES = 500;
const ANCESTOR_PROPS = [
  "size", "primaryAxisSizingMode", "counterAxisSizingMode", "layoutSizingHorizontal", "layoutSizingVertical"
];

const SNAPSHOT_PROPS = [
  "layoutMode", "layoutWrap",
  "paddingTop", "paddingBottom", "paddingLeft", "paddingRight", "itemSpacing", "counterAxisSpacing",
  "primaryAxisAlignItems", "counterAxisAlignItems", "strokesIncludedInLayout",
  "gridRowCount", "gridColumnCount", "gridRowGap", "gridColumnGap", "clipsContent",
  "layoutPositioning", "layoutAlign", "layoutGrow", "textTruncation", "maxLines",
  "textAlignHorizontal", "textAlignVertical", "paragraphSpacing", "size",
  "textAutoResize", "primaryAxisSizingMode", "counterAxisSizingMode",
  "layoutSizingHorizontal", "layoutSizingVertical", "minWidth", "maxWidth", "minHeight", "maxHeight",
  "x", "y", "rotation", "name", "visible", "locked", "opacity",
  "topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius", "cornerRadius",
  "strokes", "strokeWeight", "strokeTopWeight", "strokeBottomWeight", "strokeLeftWeight", "strokeRightWeight",
  "strokeAlign", "strokeCap", "strokeJoin", "dashPattern", "fills", "effects",
  "arcData", "isExposedInstance"
];
const SNAPSHOT_STYLES = [
  ["fillStyleId", "setFillStyleIdAsync"], ["strokeStyleId", "setStrokeStyleIdAsync"],
  ["effectStyleId", "setEffectStyleIdAsync"]
];
const TEXT_SEGMENT_FIELDS = [
  "fontName", "fontSize", "fills", "textDecoration", "textCase", "letterSpacing", "lineHeight",
  "textStyleId", "fillStyleId", "boundVariables"
];

function copyValue(value) {
  return value === null || typeof value !== "object" ? value : JSON.parse(JSON.stringify(value));
}

function readProp(node, key) {
  if (key === "size") {
    return "width" in node ? { width: node.width, height: node.height } : undefined;
  }
  if (!(key in node)) return undefined;
  const value = node[key];
  return typeof value === "symbol" ? undefined : copyValue(value);
}

function differs(node, key, saved) {
  const current = readProp(node, key);
  return JSON.stringify(current) !== JSON.stringify(saved);
}

function writeProp(node, key, value) {
  if (key !== "size") {
    node[key] = value;
  } else if (node.type === "SECTION") {
    node.resizeWithoutConstraints(value.width, value.height);
  } else if ("resize" in node) {
    node.resize(value.width, Math.max(value.height, node.type === "LINE" ? 0 : 0.01));
  }
}

async function loadTextFonts(node) {
  if (node.characters.length === 0) {
    await loadFont(node.fontName);
    return;
  }
  for (const font of node.getRangeAllFontNames(0, node.characters.length)) {
    await loadFont(font);
  }
}

async function snapshotNode(node, budget) {
  const saved = { id: node.id, props: {}, styles: {}, bound: {}, text: null, children: [], ancestors: [], unsaved: 0 };
  SNAPSHOT_PROPS.forEach(function (key) {
    const value = readProp(node, key);
    if (value !== undefined) saved.props[key] = value;
  });
  SNAPSHOT_STYLES.forEach(function (pair) {
    if (pair[0] in node && typeof node[pair[0]] === "string") saved.styles[pair[0]] = node[pair[0]];
  });
  Object.keys(node.boundVariables || {}).forEach(function (field) {
    const alias = node.boundVariables[field];
    if (alias && !Array.isArray(alias)) saved.bound[field] = alias.id;
  });
  if (node.type === "TEXT" && typeof node.getStyledTextSegments === "function") {
    await loadTextFonts(node);
    saved.text = {
      characters: node.characters,
      segments: copyValue(node.getStyledTextSegments(TEXT_SEGMENT_FIELDS)),
      textStyleId: typeof node.textStyleId === "string" ? node.textStyleId : undefined
    };
  }
  if (budget && node.children) {
    for (const child of node.children) {
      if (budget.left <= 0) {
        saved.unsaved++;
        continue;
      }
      budget.left--;
      saved.children.push(await snapshotNode(child, budget));
    }
  }
  return saved;
}

async function snapshotGeometry(node) {
  const saved = await snapshotNode(node, { left: BATCH_MAX_SNAPSHOT_NODES });
  for (let parent = node.parent; parent && parent.type !== "PAGE" && parent.type !== "DOCUMENT"; parent = parent.parent) {
    const props = {};
    ANCESTOR_PROPS.forEach(function (key) {
      const value = readProp(parent, key);
      if (value !== undefined) props[key] = value;
    });
    saved.ancestors.push({ id: parent.id, props: props });
  }
  return saved;
}

async function restoreAncestor(saved, errors) {
  const node = await getNodeByIdSafe(saved.id);
  if (!node) return;
  ANCESTOR_PROPS.forEach(function (key) {
    if (!(key in saved.props) || !differs(node, key, saved.props[key])) return;
    try {
      writeProp(node, key, saved.props[key]);
    } catch (e) {
      errors.push(saved.id + " " + key + ": " + errorText(e));
    }
  });
}

function textChanged(node, text) {
  return node.characters !== text.characters ||
    JSON.stringify(node.getStyledTextSegments(TEXT_SEGMENT_FIELDS)) !== JSON.stringify(text.segments);
}

async function restoreText(node, text) {
  await loadTextFonts(node);
  for (const segment of text.segments) await loadFont(segment.fontName);
  if (node.characters !== text.characters) node.characters = text.characters;
  for (const s of text.segments) {
    node.setRangeFontName(s.start, s.end, s.fontName);
    node.setRangeFontSize(s.start, s.end, s.fontSize);
    node.setRangeFills(s.start, s.end, s.fills);
    node.setRangeTextDecoration(s.start, s.end, s.textDecoration);
    node.setRangeTextCase(s.start, s.end, s.textCase);
    node.setRangeLetterSpacing(s.start, s.end, s.letterSpacing);
    node.setRangeLineHeight(s.start, s.end, s.lineHeight);
    if (s.textStyleId) await node.setRangeTextStyleIdAsync(s.start, s.end, s.textStyleId);
    if (s.fillStyleId) await node.setRangeFillStyleIdAsync(s.start, s.end, s.fillStyleId);
    for (const field of Object.keys(s.boundVariables || {})) {
      const alias = s.boundVariables[field];
      if (!alias || !alias.id) continue;
      node.setRangeBoundVariable(s.start, s.end, field, await figma.variables.getVariableByIdAsync(alias.id));
    }
  }
}

async function restoreBindings(node, saved, attempt) {
  const current = node.boundVariables || {};
  const fields = Object.keys(saved.bound).concat(Object.keys(current).filter(function (f) { return !(f in saved.bound); }));
  for (const field of fields) {
    const now = current[field];
    if (Array.isArray(now) || (now && now.id) === saved.bound[field]) continue;
    await attempt(field, async function () {
      const previous = saved.bound[field] ? await figma.variables.getVariableByIdAsync(saved.bound[field]) : null;
      if (saved.bound[field] && !previous) throw new Error("variable no longer exists: " + saved.bound[field]);
      node.setBoundVariable(field, previous);
    });
  }
}

async function restoreNode(saved, errors) {
  const node = await getNodeByIdSafe(saved.id);
  if (!node) {
    errors.push(saved.id + ": node no longer exists");
    return;
  }
  const attempt = async function (label, fn) {
    try {
      await fn();
    } catch (e) {
      errors.push(saved.id + " " + label + ": " + errorText(e));
    }
  };
  if (saved.text) {
    await attempt("text", async function () {
      if (textChanged(node, saved.text)) await restoreText(node, saved.text);
    });
  }
  for (const key of SNAPSHOT_PROPS) {
    if (!(key in saved.props) || !differs(node, key, saved.props[key])) continue;
    if (saved.text && key === "fills") continue;
    await attempt(key, function () { writeProp(node, key, saved.props[key]); });
  }
  for (const pair of SNAPSHOT_STYLES) {
    const id = saved.styles[pair[0]];
    if (id !== undefined && node[pair[0]] !== id && typeof node[pair[1]] === "function") {
      await attempt(pair[0], function () { return node[pair[1]](id); });
    }
  }
  if (saved.text && saved.text.textStyleId && node.textStyleId !== saved.text.textStyleId) {
    await attempt("textStyleId", function () { return node.setTextStyleIdAsync(saved.text.textStyleId); });
  }
  await restoreBindings(node, saved, attempt);
  for (const child of saved.children) await restoreNode(child, errors);
  if (saved.unsaved) errors.push(saved.id + ": " + saved.unsaved + " children were too many to save and may stay changed");
  for (const ancestor of saved.ancestors) await restoreAncestor(ancestor, errors);
}

function variableState(v) {
  const state = {
    name: v.name,
    description: v.description,
    hiddenFromPublishing: v.hiddenFromPublishing,
    scopes: copyValue(v.scopes)
  };
  ["WEB", "ANDROID", "iOS"].forEach(function (platform) {
    state["codeSyntax." + platform] = (v.codeSyntax || {})[platform];
  });
  Object.keys(v.valuesByMode).forEach(function (modeId) {
    state["mode." + modeId] = copyValue(v.valuesByMode[modeId]);
  });
  return state;
}

function writeVariableField(v, field, value) {
  if (field.indexOf("mode.") === 0) {
    v.setValueForMode(field.slice(5), value);
  } else if (field.indexOf("codeSyntax.") === 0) {
    if (value === undefined) v.removeVariableCodeSyntax(field.slice(11));
    else v.setVariableCodeSyntax(field.slice(11), value);
  } else {
    v[field] = value;
  }
}

async function findCollection(params) {
  if (params.collectionId) return figma.variables.getVariableCollectionByIdAsync(params.collectionId);
  const collections = await figma.variables.getLocalVariableCollectionsAsync();
  return collections.find(function (c) { return c.name === params.collectionName; }) || null;
}

async function findTargetVariable(params) {
  if (params.variableId) return figma.variables.getVariableByIdAsync(params.variableId);
  const collection = await findCollection(params);
  if (!collection) return null;
  for (const id of collection.variableIds) {
    const v = await figma.variables.getVariableByIdAsync(id);
    if (v && v.name === params.name) return v;
  }
  return null;
}

async function setVariableWithJournal(params, journal) {
  assertVariablesApi();
  const hadCollection = Boolean(params.variableId || (await findCollection(params)));
  const existing = await findTargetVariable(params);
  const before = existing ? variableState(existing) : null;
  try {
    return await handleCommand("set_variable", params);
  } finally {
    const target = existing || (await findTargetVariable(params));
    const collection = hadCollection ? null : await findCollection(params);
    if (target) journal.push(variableUndo(target.id, before, variableState(target)));
    if (collection) journal.splice(journal.length - (target ? 1 : 0), 0, collectionUndo(collection.id));
  }
}

function variableUndo(id, before, after) {
  return async function (errors) {
    const v = await figma.variables.getVariableByIdAsync(id);
    if (!v) {
      if (before) errors.push(id + ": variable no longer exists");
      return;
    }
    if (!before) {
      v.remove();
      return;
    }
    const current = variableState(v);
    Object.keys(after).forEach(function (field) {
      if (JSON.stringify(after[field]) === JSON.stringify(before[field])) return;
      if (JSON.stringify(current[field]) !== JSON.stringify(after[field])) {
        errors.push(id + " " + field + ": edited by someone else during the batch, left as it is");
        return;
      }
      try {
        writeVariableField(v, field, before[field]);
      } catch (e) {
        errors.push(id + " " + field + ": " + errorText(e));
      }
    });
  };
}

function collectionUndo(id) {
  return async function (errors) {
    const collection = await figma.variables.getVariableCollectionByIdAsync(id);
    if (!collection) return;
    if (collection.variableIds.length) {
      errors.push(id + ": new collection kept, it holds variables the batch did not create");
      return;
    }
    collection.remove();
  };
}

function isReference(value, key) {
  return typeof value === "string" && value.charAt(0) === "$" && /(^id|Id|Ids)$/.test(key || "");
}

function refKey(parent, key) {
  return parent === "variables" ? "variableId" : key;
}

function resolveRefs(value, refs, key) {
  if (isReference(value, key)) {
    const parts = value.slice(1).split(".");
    const found = refs[parts[0]] ? refs[parts[0]][parts[1] || "id"] : undefined;
    if (found === undefined) throw new Error("Unresolved reference: " + value);
    return found;
  }
  if (Array.isArray(value)) return value.map(function (v) { return resolveRefs(v, refs, key); });
  if (value && typeof value === "object") {
    const out = {};
    Object.keys(value).forEach(function (k) { out[k] = resolveRefs(value[k], refs, refKey(key, k)); });
    return out;
  }
  return value;
}

function collectRefs(value, found, key) {
  if (isReference(value, key)) found.push(value.slice(1).split(".")[0]);
  else if (value && typeof value === "object") {
    Object.keys(value).forEach(function (k) { collectRefs(value[k], found, Array.isArray(value) ? key : refKey(key, k)); });
  }
  return found;
}

function isWithin(node, id) {
  for (let current = node; current; current = current.parent) {
    if (current.id === id) return true;
  }
  return false;
}

async function validateOperations(operations, allowDestructive) {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new Error("Missing operations parameter");
  }
  if (operations.length > BATCH_MAX_OPERATIONS) {
    throw new Error("Too many operations: " + operations.length + " (max " + BATCH_MAX_OPERATIONS + ")");
  }
  if (JSON.stringify(operations).length > BATCH_MAX_INPUT_BYTES) {
    throw new Error("Operations are larger than " + BATCH_MAX_INPUT_BYTES + " bytes; split the batch");
  }
  const declared = [];
  const creations = [];
  const doomed = [];
  for (let i = 0; i < operations.length; i++) {
    const op = operations[i] || {};
    const at = "operation " + i + " (" + op.command + "): ";
    const params = op.params || {};
    if (BATCH_COMMANDS.indexOf(op.command) === -1) {
      throw new Error(at + "not allowed in a batch. Allowed: " + BATCH_COMMANDS.join(", "));
    }
    if (BATCH_CREATES.indexOf(op.command) !== -1 && !params.parentId) {
      throw new Error(at + "parentId is required");
    }
    collectRefs(params, []).forEach(function (ref) {
      if (declared.indexOf(ref) === -1) throw new Error(at + "reference $" + ref + " is not declared by an earlier operation");
    });
    if (BATCH_CREATED_ONLY[op.command]) {
      const field = BATCH_CREATED_ONLY[op.command];
      const value = params[field];
      const match = typeof value === "string" ? value.match(/^\$([A-Za-z0-9_-]+)(\.id)?$/) : null;
      if (!match || creations.indexOf(match[1]) === -1) {
        throw new Error(at + field + " must be $ref or $ref.id of a node created earlier in the same batch (a create or clone operation). For a node that already exists, use the single command " + op.command + " outside the batch");
      }
    }
    if (op.command === "set_reactions" && JSON.stringify(params.reactions || []).indexOf('"OVERLAY"') !== -1) {
      throw new Error(at + "OVERLAY navigation changes the destination, which the batch cannot undo; use the single command set_reactions outside the batch");
    }
    if (op.command === "delete_node") {
      if (!allowDestructive) throw new Error(at + "delete_node needs allowDestructive: true");
      if (typeof params.nodeId !== "string" || params.nodeId.charAt(0) === "$" || params.nodeId.charAt(0) === "I") {
        throw new Error(at + "nodeId must be an existing node that is not inside an instance");
      }
      const node = await getNodeByIdSafe(params.nodeId);
      if (!node || node.type === "PAGE" || node.type === "DOCUMENT") {
        throw new Error(at + "node cannot be deleted: " + params.nodeId);
      }
      if (doomed.some(function (other) { return isWithin(node, other.id) || isWithin(other, node.id); })) {
        throw new Error(at + "node is already deleted by an earlier operation, or contains one that is: " + params.nodeId);
      }
      doomed.push(node);
    }
    if (op.ref) {
      if (declared.indexOf(op.ref) !== -1) throw new Error(at + "duplicate ref " + op.ref);
      declared.push(op.ref);
      if (BATCH_CREATES.indexOf(op.command) !== -1) creations.push(op.ref);
    }
  }
}

function childIds(node) {
  return node && node.children ? node.children.map(function (c) { return c.id; }) : [];
}

async function removeNodes(ids, errors, allowed) {
  for (const id of ids) {
    if (allowed && !allowed.has(id)) {
      errors.push(id + ": not created by this batch, left alone");
      continue;
    }
    try {
      const node = await getNodeByIdSafe(id);
      if (node && !node.removed) node.remove();
    } catch (e) {
      errors.push(id + ": " + errorText(e));
    }
  }
}

function structureState(node) {
  const state = { children: node.children ? childIds(node) : null };
  if (node.type !== "PAGE" && node.type !== "DOCUMENT") {
    ["x", "y", "width", "height"].forEach(function (key) {
      if (typeof node[key] === "number") state[key] = node[key];
    });
  }
  return state;
}

async function structureAround(parent) {
  const found = [];
  const add = function (node) {
    if (node && node.type !== "DOCUMENT" && found.indexOf(node) === -1) found.push(node);
  };
  await loadIfPage(parent);
  add(parent);
  for (let node = parent.parent; node; node = node.parent) add(node);
  (parent.children || []).forEach(add);
  const above = parent.parent;
  if (above && above.type !== "DOCUMENT") {
    await loadIfPage(above);
    (above.children || []).forEach(add);
  }
  for (const node of found) await loadIfPage(node);
  return found;
}

async function captureStructure(parent, structure) {
  if (!parent || structure.parents[parent.id]) return;
  structure.parents[parent.id] = true;
  for (const node of await structureAround(parent)) {
    if (structure.nodes[node.id]) continue;
    if (Object.keys(structure.nodes).length >= BATCH_MAX_SNAPSHOT_NODES) {
      structure.unchecked++;
      continue;
    }
    structure.nodes[node.id] = structureState(node);
  }
}

async function verifyStructure(structure, errors) {
  for (const id of Object.keys(structure.nodes)) {
    const before = structure.nodes[id];
    const node = await getNodeByIdSafe(id);
    if (!node) {
      errors.push(id + ": no longer exists");
      continue;
    }
    await loadIfPage(node);
    const after = structureState(node);
    if (JSON.stringify(after.children) !== JSON.stringify(before.children)) {
      errors.push(id + " children: expected [" + (before.children || []).join(", ") + "], found [" + (after.children || []).join(", ") + "]");
    }
    ["x", "y", "width", "height"].forEach(function (key) {
      if (before[key] !== after[key]) errors.push(id + " " + key + ": expected " + before[key] + ", found " + after[key]);
    });
  }
  if (structure.unchecked > 0) {
    errors.push(structure.unchecked + " nodes around the parents were too many to check and may have changed");
  }
}

async function executeOperation(command, params, journal, batch) {
  const field = BATCH_CREATED_ONLY[command];
  if (field && !batch.created.has(params[field])) {
    throw new Error(field + " " + params[field] + " was not created by this batch; use the single command " + command + " outside the batch");
  }
  if (command === "insert_child") {
    const destination = await getNodeByIdSafe(params.parentId);
    if (destination && !batch.created.has(destination.id)) await captureStructure(destination, batch.structure);
    return await handleCommand(command, params);
  }
  if (command === "set_instance_variant" || command === "set_reactions") return await handleCommand(command, params);
  if (BATCH_CREATES.indexOf(command) !== -1) {
    const parent = await getNodeByIdSafe(params.parentId);
    if (!parent || !("appendChild" in parent)) throw new Error("Parent cannot hold children: " + params.parentId);
    if (!batch.created.has(parent.id)) await captureStructure(parent, batch.structure);
    const containers = [parent, figma.currentPage];
    const before = containers.map(childIds);
    try {
      const result = await handleCommand(command, params);
      batch.created.add(result.id);
      journal.push(function (errors) { return removeNodes([result.id], errors, batch.created); });
      return result;
    } catch (error) {
      const orphans = [];
      containers.forEach(function (c, i) {
        childIds(c).forEach(function (id) {
          if (before[i].indexOf(id) === -1) orphans.push(id);
        });
      });
      orphans.forEach(function (id) { batch.created.add(id); });
      journal.push(function (errors) { return removeNodes(orphans, errors, batch.created); });
      throw error;
    }
  }
  if (command === "set_variable") return await setVariableWithJournal(params, journal);
  if (command === "create_effect_style") {
    const undo = function (id) {
      journal.push(async function () {
        const style = await figma.getStyleByIdAsync(id);
        if (style) style.remove();
      });
    };
    try {
      const created = await handleCommand(command, params);
      undo(created.id);
      return created;
    } catch (error) {
      if (error.leftoverStyleId) undo(error.leftoverStyleId);
      throw error;
    }
  }
  if (command === "update_effect_style") {
    const style = await findEffectStyle(params.styleId);
    const previous = copyValue(style.effects);
    journal.push(async function () {
      style.effects = previous;
    });
    return await handleCommand(command, params);
  }
  const node = await getNodeByIdSafe(params.nodeId);
  if (!node) throw new Error("Node not found with ID: " + params.nodeId);
  const resizes = BATCH_GEOMETRY_WRITES.indexOf(command) !== -1 ||
    command === "apply_variable_to_node" && BATCH_GEOMETRY_FIELDS.test(params.field || "");
  const saved = resizes ? await snapshotGeometry(node) : await snapshotNode(node);
  journal.push(function (errors) { return restoreNode(saved, errors); });
  return await handleCommand(command, params);
}

function reportProgress(commandId, commandType, status, done, total) {
  if (!commandId) return;
  const percent = total ? Math.round((done / total) * 100) : 100;
  sendProgressUpdate(commandId, commandType, status, percent, total, done, status + " " + done + "/" + total);
}

async function rollback(journal, commandId, commandType) {
  const errors = [];
  for (let i = journal.length - 1; i >= 0; i--) {
    reportProgress(commandId, commandType, "rolling_back", journal.length - 1 - i, journal.length);
    try {
      await journal[i](errors);
    } catch (e) {
      errors.push(errorText(e));
    }
  }
  return errors;
}

function summarizeOperation(op, result) {
  return {
    ref: op.ref,
    command: op.command,
    id: result.id || result.nodeId || result.variableId || result.childId,
    applied: result.applied,
    notApplied: result.notApplied,
    detachedStyleId: result.detachedStyleId,
    unbound: result.unbound
  };
}

async function revalidateDeletions(deletions, touched) {
  const nodes = [];
  for (const deletion of deletions) {
    const id = deletion.params.nodeId;
    const refuse = function (message) {
      const error = new Error(message);
      error.operationIndex = deletion.index;
      return error;
    };
    const node = await getNodeByIdSafe(id);
    if (!node || node.removed || node.type === "PAGE" || node.type === "DOCUMENT") throw refuse("node cannot be deleted: " + id);
    if (nodes.some(function (other) { return isWithin(node, other.id) || isWithin(other, node.id); })) {
      throw refuse("node is deleted twice, or contains one that is: " + id);
    }
    for (const touchedId of touched) {
      const other = await getNodeByIdSafe(touchedId);
      if (other && isWithin(other, node.id)) {
        throw refuse("deleting " + id + " would also delete " + touchedId + ", which this batch created or moved; delete it in a separate batch");
      }
    }
    nodes.push(node);
  }
}

async function applyOperations(params) {
  const operations = params.operations;
  const timeoutMs = Math.min(Number(params.timeoutMs) || BATCH_DEFAULT_TIMEOUT_MS, BATCH_DEFAULT_TIMEOUT_MS);
  await validateOperations(operations, params.allowDestructive === true);
  const journal = [];
  const refs = {};
  const results = [];
  const deletions = [];
  const deleted = [];
  const touched = [];
  const batch = { created: new Set(), structure: { parents: {}, nodes: {}, unchecked: 0 } };
  const started = Date.now();
  let index = 0;
  const existing = {};
  const existingId = function (value) {
    if (typeof value !== "string") return null;
    if (value.charAt(0) !== "$") return value;
    const parts = value.slice(1).split(".");
    const field = parts[1] || "id";
    return (field === "id" || field === "nodeId") && existing[parts[0]] ? existing[parts[0]] : null;
  };
  for (const op of operations) {
    const opParams = op.params || {};
    if (BATCH_CREATES.indexOf(op.command) !== -1 || op.command === "insert_child") {
      const parentId = existingId(opParams.parentId);
      if (parentId) await captureStructure(await getNodeByIdSafe(parentId), batch.structure);
    } else if (op.ref) {
      const nodeId = existingId(opParams.nodeId);
      if (nodeId) existing[op.ref] = nodeId;
    }
  }
  try {
    for (index = 0; index < operations.length; index++) {
      if (Date.now() - started > timeoutMs) throw new Error("Batch exceeded " + timeoutMs + " ms; split it");
      reportProgress(params.commandId, "apply_operations", "in_progress", index, operations.length);
      const op = operations[index];
      const opParams = resolveRefs(op.params || {}, refs);
      if (op.command === "delete_node") {
        deletions.push({ op: op, params: opParams, index: index });
        continue;
      }
      const result = await executeOperation(op.command, opParams, journal, batch);
      if (BATCH_CREATES.indexOf(op.command) !== -1) touched.push(result.id);
      if (op.command === "insert_child") touched.push(opParams.childId);
      if (op.ref) refs[op.ref] = Object.assign({ id: result.id || result.nodeId || result.variableId || result.childId }, result);
      results.push(summarizeOperation(op, result));
    }
    await revalidateDeletions(deletions, touched);
    for (const deletion of deletions) {
      index = deletion.index;
      const result = await handleCommand("delete_node", deletion.params);
      deleted.push(deletion.params.nodeId);
      results.push(summarizeOperation(deletion.op, Object.assign({ id: deletion.params.nodeId }, result)));
    }
  } catch (error) {
    if (error.operationIndex !== undefined) index = error.operationIndex;
    const rollbackErrors = await rollback(journal, params.commandId, "apply_operations");
    try {
      await verifyStructure(batch.structure, rollbackErrors);
    } catch (e) {
      rollbackErrors.push("structure check: " + errorText(e));
    }
    throw new Error("OPERATIONS_FAILED: " + JSON.stringify({
      failedAt: index,
      command: operations[index].command,
      error: errorText(error),
      rolledBack: rollbackErrors.length === 0 && deleted.length === 0,
      rollbackErrors: rollbackErrors,
      deletedNotRestorable: deleted
    }));
  }
  if (JSON.stringify(results).length > BATCH_MAX_RESPONSE_BYTES) {
    return {
      ok: true,
      truncated: true,
      results: results.map(function (r) {
        return { ref: r.ref, command: r.command, id: r.id, detachedStyleId: r.detachedStyleId, unbound: r.unbound };
      })
    };
  }
  return { ok: true, results: results };
}

const FIND_DEFAULT_LIMIT = 200;
const FIND_MAX_LIMIT = 1000;
const FIND_SCAN_BUDGET = 20000;
const FIND_BYTE_BUDGET = 48 * 1024;
const FIND_YIELD_EVERY = 500;
const FIND_FIELDS = [
  "x", "y", "width", "height", "visible", "parentId", "characters", "fills", "strokes", "effects",
  "boundVariables", "cornerRadius", "layoutMode", "itemSpacing", "paddingTop", "paddingBottom",
  "paddingLeft", "paddingRight", "fontSize", "fontName", "fillStyleId", "strokeStyleId", "textStyleId", "key"
];
const RAW_SPACING = ["itemSpacing", "paddingTop", "paddingBottom", "paddingLeft", "paddingRight"];
const RAW_CORNERS = ["topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius"];

function hasRawPaint(paints) {
  return Array.isArray(paints) && paints.some(function (paint) {
    return paint.type === "SOLID" && paint.visible !== false && !(paint.boundVariables && paint.boundVariables.color);
  });
}

function addMixedTextRaw(node, raw) {
  const mixed = ["fills", "textStyleId", "fontSize"].some(function (key) { return typeof node[key] === "symbol"; });
  if (!mixed) return;
  if (typeof node.getStyledTextSegments !== "function") {
    raw.push("mixed");
    return;
  }
  const segments = node.getStyledTextSegments(["fills", "fillStyleId", "textStyleId", "fontSize", "boundVariables"]);
  if (raw.indexOf("fills") === -1 && segments.some(function (s) { return !s.fillStyleId && hasRawPaint(s.fills); })) {
    raw.push("fills");
  }
  if (raw.indexOf("textStyle") === -1 && segments.some(function (s) {
    return !s.textStyleId && !(s.boundVariables && s.boundVariables.fontSize);
  })) {
    raw.push("textStyle");
  }
}

function rawValuesOf(node) {
  const raw = [];
  const bound = node.boundVariables || {};
  [["fills", "fillStyleId"], ["strokes", "strokeStyleId"]].forEach(function (pair) {
    if (node[pair[1]] || !Array.isArray(node[pair[0]])) return;
    if (hasRawPaint(node[pair[0]])) raw.push(pair[0]);
  });
  if (node.layoutMode && node.layoutMode !== "NONE") {
    RAW_SPACING.forEach(function (key) {
      if (node[key] > 0 && !bound[key]) raw.push(key);
    });
  }
  if (RAW_CORNERS.some(function (key) { return node[key] > 0 && !bound[key]; })) raw.push("cornerRadius");
  if (node.type === "TEXT") {
    if (!node.textStyleId && !bound.fontSize) raw.push("textStyle");
    addMixedTextRaw(node, raw);
  }
  return raw;
}

function describeNode(node, fields) {
  const item = { id: node.id, name: node.name, type: node.type };
  fields.forEach(function (field) {
    if (field === "parentId") {
      if (node.parent) item.parentId = node.parent.id;
      return;
    }
    if (!(field in node)) return;
    const value = node[field];
    item[field] = typeof value === "symbol" ? "mixed" : value;
  });
  return item;
}

function parseCursor(cursor) {
  try {
    const parsed = JSON.parse(cursor);
    if (Array.isArray(parsed.path) && typeof parsed.id === "string") return parsed;
  } catch (e) {
    throw new Error("Invalid cursor");
  }
  throw new Error("Invalid cursor");
}

async function loadIfPage(node) {
  if (node.type === "PAGE" && typeof node.loadAsync === "function") await node.loadAsync();
}

async function findNodes(params) {
  const p = params || {};
  if (!p.rootId) throw new Error("Missing rootId parameter");
  const root = p.rootId === "0:0" ? figma.root : await getNodeByIdSafe(p.rootId);
  if (!root) throw new Error(`Node not found with ID: ${p.rootId}`);
  const fields = p.fields || [];
  fields.forEach(function (field) {
    if (FIND_FIELDS.indexOf(field) === -1) {
      throw new Error("Unknown field: " + field + ". Available: " + FIND_FIELDS.join(", "));
    }
  });
  const limit = Math.min(Math.max(Math.floor(Number(p.limit)) || FIND_DEFAULT_LIMIT, 1), FIND_MAX_LIMIT);
  const types = p.types && p.types.length ? p.types : null;
  const needle = p.nameContains ? String(p.nameContains).toLowerCase() : null;

  const wantSkip = p.includeHidden !== true;
  let previousSkip = figma.skipInvisibleInstanceChildren;
  let engaged = false;
  const engage = function () {
    if (engaged) return;
    previousSkip = figma.skipInvisibleInstanceChildren;
    figma.skipInvisibleInstanceChildren = wantSkip;
    engaged = true;
  };
  const release = function () {
    if (!engaged) return;
    figma.skipInvisibleInstanceChildren = previousSkip;
    engaged = false;
  };
  const whileReleased = async function (work) {
    release();
    try {
      return await work();
    } finally {
      engage();
    }
  };
  let pageToLoad = null;
  const wantLoad = function (node) {
    if (node.type === "PAGE" && typeof node.loadAsync === "function") pageToLoad = node;
  };
  const loadWanted = async function () {
    if (!pageToLoad) return;
    const node = pageToLoad;
    pageToLoad = null;
    await whileReleased(function () { return loadIfPage(node); });
  };
  try {
    const chain = [root];
    const path = [];
    await loadIfPage(root);
    engage();

    const advance = function () {
      const children = chain[chain.length - 1].children;
      if (children && children.length) {
        chain.push(children[0]);
        path.push(0);
      } else {
        let moved = false;
        while (path.length && !moved) {
          chain.pop();
          const next = path.pop() + 1;
          const siblings = chain[chain.length - 1].children;
          if (next < siblings.length) {
            chain.push(siblings[next]);
            path.push(next);
            moved = true;
          }
        }
        if (!moved) return false;
      }
      wantLoad(chain[chain.length - 1]);
      return true;
    };

    let more = true;
    if (p.cursor) {
      const cursor = parseCursor(p.cursor);
      for (const index of cursor.path) {
        const children = chain[chain.length - 1].children;
        if (!children || !children[index]) throw new Error("CURSOR_STALE: the tree changed, start again without cursor");
        chain.push(children[index]);
        path.push(index);
        wantLoad(children[index]);
        if (pageToLoad) await loadWanted();
      }
      if (chain[chain.length - 1].id !== cursor.id) {
        throw new Error("CURSOR_STALE: the tree changed, start again without cursor");
      }
      more = advance();
      if (pageToLoad) await loadWanted();
    } else if (root === figma.root) {
      more = advance();
      if (pageToLoad) await loadWanted();
    }

    const nodes = [];
    let scanned = 0;
    let bytes = 0;
    let nextCursor = null;
    while (more) {
      const node = chain[chain.length - 1];
      scanned++;
      const matches = (!types || types.indexOf(node.type) !== -1) &&
        (!needle || String(node.name).toLowerCase().indexOf(needle) !== -1);
      const raw = matches && p.rawValues ? rawValuesOf(node) : null;
      if (matches && (!raw || raw.length)) {
        const item = describeNode(node, fields);
        if (raw) item.raw = raw;
        bytes += JSON.stringify(item).length;
        nodes.push(item);
      }
      const resumeAt = { path: path.slice(), id: node.id };
      const full = nodes.length >= limit || scanned >= FIND_SCAN_BUDGET || bytes >= FIND_BYTE_BUDGET;
      more = advance();
      if (pageToLoad) await loadWanted();
      if (full && more) {
        nextCursor = JSON.stringify(resumeAt);
        break;
      }
      if (scanned % FIND_YIELD_EVERY === 0) {
        // INVARIANT: nothing is awaited between engage() and the walk. Others that waited for the same turn run in
        // between, and would find the flag set.
        release();
        await giveTurn();
        engage();
      }
    }
    return { nodes: nodes, scanned: scanned, nextCursor: nextCursor };
  } finally {
    release();
  }
}

const OUTLINE_COLUMNS = ["id", "name", "type", "parent", "x", "y", "width", "height", "children", "hidden"];
// EXTERNAL: Claude Code moves an MCP answer above 50,000 characters to a file and the agent only sees a reference.
// The rows get 47,000, so the whole answer stays under 48,000.
const OUTLINE_CHAR_BUDGET = 47000;
const OUTLINE_NAME_MAX = 500;
// WHY: the relay runs one command at a time per file, so a cold read of many pages must not hold the queue.
const OUTLINE_TIME_BUDGET_MS = 10000;
const OUTLINE_STALE = "CURSOR_STALE: the file changed while it was being read, or the filters are not the ones of the previous answer. Call get_outline again without cursor";

function outlineHash(seen, id) {
  let h = seen;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return (h * 31 + 7) | 0;
}

function parseOutlineCursor(cursor) {
  let parsed = null;
  try { parsed = JSON.parse(cursor); } catch (e) { /* reported below */ }
  if (!parsed || typeof parsed.page !== "string" || typeof parsed.node !== "string" || typeof parsed.seen !== "number") {
    throw new Error("Invalid cursor: pass nextCursor of the previous get_outline as it came");
  }
  return parsed;
}

function outlineChildCount(node) {
  // EXTERNAL: Figma throws when reading the children of a page that is not loaded; null means unknown, not empty.
  try { return "children" in node && node.children ? node.children.length : 0; } catch (e) { return null; }
}

function outlineRow(node, parentId) {
  const box = [node.x, node.y, node.width, node.height].map(function (v) {
    const rounded = round2(v);
    return rounded === undefined ? null : rounded;
  });
  const name = String(node.name);
  const shown = name.length > OUTLINE_NAME_MAX ? name.slice(0, OUTLINE_NAME_MAX) + "…" : name;
  const row = [node.id, shown, node.type, parentId].concat(box, [outlineChildCount(node)]);
  if (node.visible === false) row.push(true);
  return row;
}

function outlineCollect(container, recurse, into) {
  const kids = container.children;
  for (let i = 0; i < kids.length; i++) {
    into.push([kids[i], container.id]);
    if (recurse && kids[i].type === "SECTION") outlineCollect(kids[i], recurse, into);
  }
  return into;
}

async function outlineScope(pageId, parentId) {
  let pages = figma.root.children;
  if (pageId) {
    pages = pages.filter(function (page) { return page.id === pageId; });
    if (!pages.length) throw new Error(`Page not found with ID: ${pageId}`);
  }
  if (!parentId || parentId === "0:0") return { pages: pages, parent: null };
  const parent = await getNodeByIdSafe(parentId);
  if (!parent) throw new Error(`Node not found with ID: ${parentId}`);
  if (parent.type !== "PAGE" && parent.type !== "SECTION") {
    throw new Error(`parentId ${parentId} is a ${parent.type}: the outline only opens pages and sections. Use get_node_children to list what is inside it`);
  }
  let page = parent;
  while (page && page.type !== "PAGE") page = page.parent;
  if (!page) throw new Error(`Node ${parentId} is not on a page`);
  if (pageId && page.id !== pageId) throw new Error(`parentId ${parentId} is on page ${page.id}, not on ${pageId}`);
  return { pages: [page], parent: parent };
}

// Pages, sections and what sits directly inside them, read from Figma on every call. Nothing is kept between calls.
async function getOutline(params) {
  const p = params || {};
  const startedAt = Date.now();
  const types = p.types && p.types.length ? [].concat(p.types).map(function (t) { return String(t).toUpperCase(); }) : null;
  const needle = p.nameContains ? String(p.nameContains).toLowerCase() : null;
  const limit = Math.max(Math.floor(Number(p.limit)) || 0, 0) || Infinity;
  const cursor = p.cursor ? parseOutlineCursor(p.cursor) : null;
  const scope = await outlineScope(p.pageId, p.parentId);
  const pages = scope.pages;
  const pagesOnly = !scope.parent && (p.parentId === "0:0" || (types !== null && types.every(function (t) { return t === "PAGE"; })));

  const matches = function (node) {
    return (!types || types.indexOf(node.type) !== -1) && (!needle || String(node.name).toLowerCase().indexOf(needle) !== -1);
  };
  const entriesOf = function (page) {
    const entries = scope.parent ? [] : [[page, "0:0"]];
    return pagesOnly ? entries : outlineCollect(scope.parent || page, !scope.parent, entries);
  };
  // INVARIANT: `seen` sums up every node walked so far and whether it matched, also on pages of earlier answers.
  // If a node moves into or out of what was already read, the sum changes and the read fails instead of losing it.
  const mark = function (sum, node) { return outlineHash(sum, node.id + (matches(node) ? "+" : "-")); };

  let first = 0;
  if (cursor) {
    first = pages.findIndex(function (page) { return page.id === cursor.page; });
    if (first === -1) throw new Error(OUTLINE_STALE);
  }
  const rows = [];
  const typesFound = {};
  let seen = 0;
  let chars = 0;
  let walked = 0;
  let rowsLeft = 0;
  let next = null;
  let resume = cursor;
  for (let i = 0; i < pages.length && !next; i++) {
    const page = pages[i];
    if (i > first && (rows.length >= limit || Date.now() - startedAt >= OUTLINE_TIME_BUDGET_MS)) {
      next = { page: page.id, node: page.id, seen: seen };
      break;
    }
    if (!pagesOnly) await loadIfPage(page);
    entriesOf(page).forEach(function (entry) {
      const node = entry[0];
      if (resume && node.id === resume.node) {
        if (seen !== resume.seen) throw new Error(OUTLINE_STALE);
        resume = null;
      }
      const before = seen;
      seen = mark(seen, node);
      typesFound[node.type] = true;
      if (resume || !matches(node)) return;
      if (next) {
        rowsLeft++;
        return;
      }
      const row = outlineRow(node, entry[1]);
      const size = JSON.stringify(row).length + 1;
      if (rows.length && (rows.length >= limit || chars + size > OUTLINE_CHAR_BUDGET)) {
        next = { page: page.id, node: node.id, seen: before };
        rowsLeft = 1;
        return;
      }
      chars += size;
      rows.push(row);
    });
    if (resume && i === first) throw new Error(OUTLINE_STALE);
    walked++;
  }

  // WHY: pages load one after the other, and a node can change page meanwhile. This second walk has no await,
  // so it sees all of them at one moment.
  if (walked > 1 && !pagesOnly) {
    let sum = 0;
    let reached = false;
    pages.slice(0, walked).forEach(function (page) {
      entriesOf(page).forEach(function (entry) {
        if (next && entry[0].id === next.node) reached = true;
        if (!reached) sum = mark(sum, entry[0]);
      });
    });
    if (sum !== (next ? next.seen : seen)) throw new Error(OUTLINE_STALE);
  }

  const result = {
    scannedAt: new Date(startedAt).toISOString(),
    scanMs: Date.now() - startedAt,
    complete: !next,
    columns: OUTLINE_COLUMNS,
    rows: rows,
    nextCursor: next ? JSON.stringify(next) : null
  };
  if (types && !rows.length) result.typesFound = Object.keys(typesFound).sort();
  if (next) {
    result.missing = {
      rowsInPage: rowsLeft,
      page: next.page,
      pagesNotRead: pages.length - walked,
      how: "Call get_outline again with the same filters and cursor = nextCursor until it is null, or ask for less with pageId, parentId, types or nameContains"
    };
  }
  return result;
}

const DESIGN_DEFAULT_DEPTH = 8;
const DESIGN_NODE_BUDGET = 500;
const DESIGN_BYTE_BUDGET = 48 * 1024;
const DESIGN_MAX_ASSET_BYTES = 8 * 1024;
const DESIGN_MAX_TEXT = 2000;
const DESIGN_MAX_WARNINGS = 20;
const DESIGN_MAX_ASSETS = 30;
const DESIGN_VECTOR_TYPES = ["VECTOR", "BOOLEAN_OPERATION", "STAR", "LINE", "ELLIPSE", "POLYGON"];
const DESIGN_FIELD_CSS = {
  itemSpacing: "gap",
  counterAxisSpacing: "row-gap",
  paddingTop: "padding-top",
  paddingBottom: "padding-bottom",
  paddingLeft: "padding-left",
  paddingRight: "padding-right",
  topLeftRadius: "border-top-left-radius",
  topRightRadius: "border-top-right-radius",
  bottomLeftRadius: "border-bottom-left-radius",
  bottomRightRadius: "border-bottom-right-radius",
  cornerRadius: "border-radius",
  width: "width",
  height: "height",
  minWidth: "min-width",
  maxWidth: "max-width",
  minHeight: "min-height",
  maxHeight: "max-height",
  strokeWeight: "border-width",
  strokeTopWeight: "border-top-width",
  strokeBottomWeight: "border-bottom-width",
  strokeLeftWeight: "border-left-width",
  strokeRightWeight: "border-right-width",
  gridRowGap: "row-gap",
  gridColumnGap: "column-gap",
  paragraphSpacing: "paragraph-spacing",
  fontStyle: "font-style",
  opacity: "opacity",
  fontSize: "font-size",
  fontFamily: "font-family",
  fontWeight: "font-weight",
  lineHeight: "line-height",
  letterSpacing: "letter-spacing"
};

function hexByte(channel) {
  const hex = Math.round(channel * 255).toString(16);
  return hex.length === 1 ? "0" + hex : hex;
}

function cssLiteral(value, field) {
  if (value && typeof value === "object" && "r" in value) {
    const alpha = value.a !== undefined && value.a < 1 ? hexByte(value.a) : "";
    return "#" + hexByte(value.r) + hexByte(value.g) + hexByte(value.b) + alpha;
  }
  if (typeof value === "number") {
    if (field === "opacity") return String(value / 100);
    if (field === "fontWeight") return String(value);
    return Math.round(value * 100) / 100 + "px";
  }
  return String(value);
}

async function resolveLiteral(variable, seen) {
  const collection = await figma.variables.getVariableCollectionByIdAsync(variable.variableCollectionId);
  const value = variable.valuesByMode[collection.defaultModeId];
  if (value && value.type === "VARIABLE_ALIAS") {
    if (seen.indexOf(value.id) !== -1) return undefined;
    const target = await figma.variables.getVariableByIdAsync(value.id);
    return target ? resolveLiteral(target, seen.concat(value.id)) : undefined;
  }
  return value;
}

async function tokenFor(id, field, node, context) {
  const variable = await figma.variables.getVariableByIdAsync(id);
  if (!variable) return null;
  const literal = typeof variable.resolveForConsumer === "function"
    ? variable.resolveForConsumer(node).value
    : await resolveLiteral(variable, [id]);
  const fallback = literal === undefined ? "" : cssLiteral(literal, field);
  let syntax = variable.codeSyntax ? variable.codeSyntax.WEB : undefined;
  if (!syntax) {
    if (context.unmapped.indexOf(variable.name) === -1) {
      context.unmapped.push(variable.name);
      context.bytes += variable.name.length + 3;
    }
    return fallback || null;
  }
  if (syntax.indexOf("--") === 0) syntax = "var(" + syntax + ")";
  if (!(syntax in context.variables)) {
    context.variables[syntax] = fallback;
    context.bytes += syntax.length + fallback.length + 6;
  }
  const match = syntax.match(/^var\((--[^,)]+)\)$/);
  return match && fallback ? "var(" + match[1] + ", " + fallback + ")" : syntax;
}

function addToken(tokens, key, value) {
  if (value === null) return;
  if (!(key in tokens)) {
    tokens[key] = value;
    return;
  }
  const list = [].concat(tokens[key]);
  if (list.indexOf(value) === -1) tokens[key] = list.concat(value);
}

async function paintToken(alias, paint, node, context) {
  const token = await tokenFor(alias.id, "color", node, context);
  if (token === null || paint.opacity === undefined || paint.opacity >= 1) return token;
  return "color-mix(in srgb, " + token + " " + Math.round(paint.opacity * 100) + "%, transparent)";
}

async function tokensOf(node, context) {
  const tokens = {};
  const bound = node.boundVariables || {};
  for (const field of Object.keys(bound)) {
    if (field === "fills" || field === "strokes" || field === "effects") continue;
    if (field === "textRangeFills" && Array.isArray(node.fills)) continue;
    const key = field === "textRangeFills" ? "color" : DESIGN_FIELD_CSS[field] || field;
    for (const alias of [].concat(bound[field])) {
      if (alias && alias.id) addToken(tokens, key, await tokenFor(alias.id, field, node, context));
    }
  }
  const paintProps = [["fills", node.type === "TEXT" ? "color" : "background"], ["strokes", "border-color"]];
  for (const pair of paintProps) {
    if (!Array.isArray(node[pair[0]])) continue;
    for (const paint of node[pair[0]]) {
      if (paint.visible === false) continue;
      if (paint.boundVariables && paint.boundVariables.color) {
        addToken(tokens, pair[1], await paintToken(paint.boundVariables.color, paint, node, context));
      }
      for (const stop of paint.gradientStops || []) {
        if (stop.boundVariables && stop.boundVariables.color) {
          addToken(tokens, pair[1] + "-gradient-stops", await paintToken(stop.boundVariables.color, paint, node, context));
        }
      }
    }
  }
  for (const effect of Array.isArray(node.effects) ? node.effects : []) {
    if (effect.visible === false) continue;
    for (const field of Object.keys(effect.boundVariables || {})) {
      addToken(tokens, "effect-" + field, await tokenFor(effect.boundVariables[field].id, field, node, context));
    }
  }
  return tokens;
}

async function iconTokensOf(node, context, found) {
  const tokens = await tokensOf(node, context);
  [["background", "fill"], ["color", "fill"], ["border-color", "stroke"]].forEach(function (pair) {
    if (pair[0] in tokens) [].concat(tokens[pair[0]]).forEach(function (value) { addToken(found, pair[1], value); });
  });
  for (const child of node.children || []) {
    if (child.visible !== false) await iconTokensOf(child, context, found);
  }
  return found;
}

async function styleName(id, context) {
  if (typeof id !== "string" || !id) return undefined;
  const style = await figma.getStyleByIdAsync(id);
  if (!style) return undefined;
  if (context.styles.indexOf(style.name) === -1) context.styles.push(style.name);
  return style.name;
}

function isIcon(node) {
  if (node.isAsset) return true;
  if (DESIGN_VECTOR_TYPES.indexOf(node.type) !== -1) return node.type !== "ELLIPSE";
  return Boolean(node.children && node.children.length) && node.children.every(function (child) {
    return DESIGN_VECTOR_TYPES.indexOf(child.type) !== -1;
  });
}

async function componentInfo(node) {
  if (node.type !== "INSTANCE" || typeof node.getMainComponentAsync !== "function") return undefined;
  const main = await node.getMainComponentAsync();
  if (!main) return undefined;
  const set = main.parent && main.parent.type === "COMPONENT_SET" ? main.parent : null;
  const props = {};
  Object.keys(node.componentProperties || {}).forEach(function (key) {
    props[key.split("#")[0]] = node.componentProperties[key].value;
  });
  return { name: set ? set.name : main.name, key: (set || main).key, props: props };
}

function warn(item, context, message) {
  item.warning = message;
  if (context.warnings.length < DESIGN_MAX_WARNINGS) context.warnings.push(item.id + ": " + message);
}

async function exportIcon(node, item, context) {
  if (Object.keys(context.assets).length >= DESIGN_MAX_ASSETS) {
    context.truncated = true;
    return false;
  }
  let svg;
  try {
    svg = await afterTurn(function () { return node.exportAsync({ format: "SVG_STRING" }); });
  } catch (error) {
    warn(item, context, "SVG export failed: " + error.message);
    return false;
  }
  const size = JSON.stringify(svg).length;
  if (size > DESIGN_MAX_ASSET_BYTES || context.bytes + size > DESIGN_BYTE_BUDGET) {
    context.truncated = true;
    item.assetOmitted = size;
    return false;
  }
  context.assets[node.id] = svg;
  context.bytes += size;
  item.asset = node.id;
  const iconTokens = await iconTokensOf(node, context, {});
  if (Object.keys(iconTokens).length) item.iconTokens = iconTokens;
  return true;
}

function wrapCssVariables(css) {
  const out = {};
  Object.keys(css).forEach(function (property) {
    out[property] = String(css[property]).replace(/--[A-Za-z0-9_-]+/g, function (name, at, value) {
      const before = value.slice(0, at);
      const bare = (at === 0 || /[\s,(]$/.test(before)) && !/var\(\s*$/.test(before);
      return bare ? "var(" + name + ")" : name;
    });
  });
  return out;
}

async function describeDesign(node, depth, context) {
  const item = { id: node.id, name: node.name, type: node.type };
  context.nodes++;
  if (typeof node.getCSSAsync === "function") {
    try {
      item.css = wrapCssVariables(await afterTurn(function () { return node.getCSSAsync(); }));
    } catch (error) {
      warn(item, context, "CSS unavailable: " + error.message);
    }
  }
  const tokens = await tokensOf(node, context);
  if (Object.keys(tokens).length) item.tokens = tokens;
  if (node.type === "TEXT") {
    item.text = node.characters.slice(0, DESIGN_MAX_TEXT);
    if (node.characters.length > DESIGN_MAX_TEXT) {
      item.textLength = node.characters.length;
      context.truncated = true;
    }
    const textStyle = await styleName(node.textStyleId, context);
    if (textStyle) item.textStyle = textStyle;
  }
  const effectStyle = await styleName(node.effectStyleId, context);
  if (effectStyle) item.effectStyle = effectStyle;
  const component = await componentInfo(node);
  if (component) item.component = component;
  const exported = context.includeSvg && node.id !== context.rootId && isIcon(node) &&
    typeof node.exportAsync === "function" && await exportIcon(node, item, context);
  context.bytes += JSON.stringify(item).length;
  if (exported) return item;
  const children = (node.children || []).filter(function (child) { return child.visible !== false; });
  if (!children.length) return item;
  if (depth <= 0) {
    context.truncated = true;
    item.childCount = children.length;
    return item;
  }
  item.children = [];
  for (const child of children) {
    if (context.nodes >= DESIGN_NODE_BUDGET || context.bytes >= DESIGN_BYTE_BUDGET) {
      context.truncated = true;
      item.childCount = children.length;
      break;
    }
    item.children.push(await describeDesign(child, depth - 1, context));
  }
  return item;
}

async function getDesignContext(params) {
  const p = params || {};
  if (!p.nodeId) throw new Error("Missing nodeId parameter");
  const node = await getNodeByIdSafe(p.nodeId);
  if (!node) throw new Error(`Node not found with ID: ${p.nodeId}`);
  if (node.type === "PAGE" || node.type === "DOCUMENT") {
    throw new Error("get_design_context needs a frame, component or layer, not a page");
  }
  const context = {
    rootId: node.id, includeSvg: p.includeSvg !== false, variables: {}, unmapped: [], styles: [],
    assets: {}, warnings: [], nodes: 0, bytes: 0, truncated: false
  };
  const depth = p.depth === undefined ? DESIGN_DEFAULT_DEPTH : Number(p.depth);
  const tree = await describeDesign(node, depth, context);
  return {
    tree: tree,
    variables: context.variables,
    unmapped: context.unmapped,
    styles: context.styles,
    assets: context.assets,
    warnings: context.warnings,
    truncated: context.truncated
  };
}

// The agent says which file it means: nothing runs, not even a read, if the plugin is in another one.
function checkExpectedFile(params) {
  const expected = params && params.expectedFileKey;
  if (!expected || expected === figma.fileKey) return;
  throw new Error("WRONG_FILE: this command is for file " + expected + ", but the plugin on this channel is in " +
    (figma.fileKey || "a file without a key") + " (" + figma.root.name + "). Nothing was done. Connect again with connect_file.");
}

async function handleCommand(command, params) {
  const result = await runCommand(command, params);
  return await verifyWrite(command, params || {}, result);
}

const COLOR_KEYS = ["r", "g", "b", "a", "opacity"];
const COLOR_TOLERANCE = 1 / 255;
const NUMBER_TOLERANCE = 0.01;

function sameValue(requested, actual, key) {
  if (typeof requested === "number") {
    const isColor = COLOR_KEYS.indexOf(String(key || "").split(".").pop()) !== -1;
    return typeof actual === "number" && Math.abs(requested - actual) <= (isColor ? COLOR_TOLERANCE : NUMBER_TOLERANCE);
  }
  if (requested === null || typeof requested !== "object") return requested === actual;
  if (actual === null || typeof actual !== "object") return false;
  if (Array.isArray(requested) && requested.length !== actual.length) return false;
  return Object.keys(requested).every(function (k) {
    return sameValue(requested[k], actual[k], Array.isArray(requested) ? key : k);
  });
}

function sameAngle(a, b) {
  const difference = Math.abs(a - b) % 360;
  return Math.min(difference, 360 - difference) <= NUMBER_TOLERANCE;
}

function requestedProps(node, params, keys) {
  return keys
    .filter(function (k) { return params[k] !== undefined; })
    .map(function (k) { return [k, params[k], node[k]]; });
}

function sharedKeys(field, requested, actual) {
  const found = actual || {};
  return Object.keys(requested)
    .filter(function (k) { return requested[k] !== undefined && k in found; })
    .map(function (k) { return [field + "." + k, requested[k], found[k]]; });
}

function paintChecks(field, paint, color) {
  const actual = paint && paint.color ? paint.color : {};
  const checks = ["r", "g", "b"].map(function (c) {
    return [field + ".color." + c, safeChannel(color[c]), actual[c]];
  });
  const alpha = safeChannel(color.a);
  const opacity = paint && paint.opacity !== undefined ? paint.opacity : 1;
  checks.push([field + ".opacity", isNaN(alpha) ? 1 : alpha, opacity]);
  return checks;
}

function firstFill(node, type) {
  const fills = Array.isArray(node.fills) ? node.fills : [];
  return fills.filter(function (f) { return f.type === type; })[0] || {};
}

function boundIds(entry) {
  if (!entry) return [];
  return (Array.isArray(entry) ? entry : [entry]).map(function (a) { return a.id; });
}

function childIdList(node) {
  return node && node.children ? node.children.map(function (c) { return c.id; }) : [];
}

function mismatchedSolidPaints(root, params) {
  const color = { r: parseFloat(params.r), g: parseFloat(params.g), b: parseFloat(params.b) };
  const opacity = params.a !== undefined ? parseFloat(params.a) : 1;
  const nodes = "findAll" in root ? [root].concat(root.findAll(function () { return true; })) : [root];
  let count = 0;
  nodes.forEach(function (n) {
    ["fills", "strokes"].forEach(function (prop) {
      if (!(prop in n) || !Array.isArray(n[prop])) return;
      n[prop].forEach(function (paint) {
        if (paint.type !== "SOLID" || (prop === "fills" && paint.visible === false)) return;
        const current = paint.opacity !== undefined ? paint.opacity : 1;
        if (!sameValue(color, paint.color, "color") || !sameValue(opacity, current, "opacity")) count++;
      });
    });
  });
  return count;
}

const AUTO_LAYOUT_PROPS = [
  "layoutMode", "paddingTop", "paddingBottom", "paddingLeft", "paddingRight", "itemSpacing",
  "counterAxisSpacing", "primaryAxisAlignItems", "counterAxisAlignItems", "layoutSizingHorizontal",
  "layoutSizingVertical", "layoutWrap", "strokesIncludedInLayout", "clipsContent",
  "minWidth", "maxWidth", "minHeight", "maxHeight",
  "gridRowCount", "gridColumnCount", "gridRowGap", "gridColumnGap"
];
const CHILD_LAYOUT_PROPS = [
  "layoutSizingHorizontal", "layoutSizingVertical", "layoutGrow", "layoutAlign",
  "layoutPositioning", "minWidth", "maxWidth", "minHeight", "maxHeight"
];
const CORNERS = ["topLeftRadius", "topRightRadius", "bottomRightRadius", "bottomLeftRadius"];
const SIDE_WEIGHTS = ["strokeTopWeight", "strokeBottomWeight", "strokeLeftWeight", "strokeRightWeight"];
const FONT_WEIGHT_STYLES = {
  100: "Thin", 200: "Extra Light", 300: "Light", 400: "Regular", 500: "Medium",
  600: "Semi Bold", 700: "Bold", 800: "Extra Bold", 900: "Black"
};

const WRITE_CHECKS = {
  set_fill_color: function (node, p) {
    return paintChecks("fills.0", node.fills[0], p.color);
  },
  set_stroke_color: function (node, p) {
    const checks = paintChecks("strokes.0", node.strokes[0], p.color);
    if (p.strokeWeight !== undefined) checks.push(["strokeWeight", parseFloat(p.strokeWeight), node.strokeWeight]);
    return checks;
  },
  move_node: function (node, p) {
    return requestedProps(node, p, ["x", "y"]);
  },
  resize_node: function (node, p) {
    return requestedProps(node, p, ["width", "height"]);
  },
  rotate_node: function (node, p, result) {
    const target = result.requestedRotation;
    return [["rotation", target, sameAngle(target, node.rotation) ? target : node.rotation]];
  },
  rename_node: function (node, p) {
    return [["name", p.name, node.name]];
  },
  set_node_properties: function (node, p) {
    return requestedProps(node, p, ["visible", "locked", "opacity", "clipsContent", "arcData", "isExposedInstance"]);
  },
  set_corner_radius: function (node, p) {
    const corners = Array.isArray(p.corners) && p.corners.length === 4 && "topLeftRadius" in node ? p.corners : null;
    if (!corners) return [["cornerRadius", p.radius, node.cornerRadius]];
    return CORNERS.filter(function (k, i) { return corners[i]; })
      .map(function (k) { return [k, p.radius, node[k]]; });
  },
  set_auto_layout: function (node, p) {
    if (p.layoutMode === "NONE") return requestedProps(node, p, ["layoutMode", "clipsContent"]);
    const keys = AUTO_LAYOUT_PROPS.slice();
    if (p.layoutSizingHorizontal === undefined && p.layoutSizingVertical === undefined) {
      keys.push("primaryAxisSizingMode", "counterAxisSizingMode");
    }
    return requestedProps(node, p, keys);
  },
  set_child_layout: function (node, p) {
    return requestedProps(node, p, CHILD_LAYOUT_PROPS);
  },
  set_stroke_style: function (node, p) {
    const perSide = SIDE_WEIGHTS.some(function (k) { return p[k] !== undefined; });
    const keys = ["dashPattern", "strokeAlign", "strokeCap", "strokeJoin"].concat(SIDE_WEIGHTS);
    if (!perSide) keys.push("strokeWeight");
    return requestedProps(node, p, keys);
  },
  set_text_content: function (node, p) {
    return [["characters", p.text, node.characters]];
  },
  set_text_properties: function (node, p, result) {
    const checks = requestedProps(node, p, ["textAutoResize", "textTruncation", "maxLines"]);
    (p.ranges || []).forEach(function (range, i) {
      const fills = node.getRangeFills(range.start, range.end);
      const paint = Array.isArray(fills) ? fills[0] : null;
      if (range.color && !range.variableId) {
        checks.push.apply(checks, paintChecks("ranges." + i, paint, range.color));
      }
      if (range.variableId) {
        const bound = paint && paint.boundVariables ? paint.boundVariables.color : null;
        checks.push(["ranges." + i + ".variableId", result.rangeVariableIds[i], boundIds(bound)[0]]);
      }
    });
    return checks;
  },
  set_font_name: function (node, p) {
    return [["fontName", { family: p.family, style: p.style || "Regular" }, node.fontName]];
  },
  set_font_weight: function (node, p) {
    return [["fontName.style", FONT_WEIGHT_STYLES[p.weight] || "Regular", node.fontName.style]];
  },
  set_font_size: function (node, p) {
    return [["fontSize", p.fontSize, node.fontSize]];
  },
  set_letter_spacing: function (node, p) {
    return [["letterSpacing", { value: p.letterSpacing, unit: p.unit || "PIXELS" }, node.letterSpacing]];
  },
  set_line_height: function (node, p) {
    const unit = p.unit || "PIXELS";
    const wanted = unit === "AUTO" ? { unit: unit } : { value: p.lineHeight, unit: unit };
    return [["lineHeight", wanted, node.lineHeight]];
  },
  set_paragraph_spacing: function (node, p) {
    return requestedProps(node, p, ["paragraphSpacing"]);
  },
  set_text_case: function (node, p) {
    return requestedProps(node, p, ["textCase"]);
  },
  set_text_decoration: function (node, p) {
    return requestedProps(node, p, ["textDecoration"]);
  },
  set_text_align: function (node, p) {
    return requestedProps(node, p, ["textAlignHorizontal", "textAlignVertical"]);
  },
  set_effects: function (node, p, result) {
    return effectChecks(p.effects, node.effects, result.bindings);
  },
  set_effect_style_id: function (node, p) {
    return [["effectStyleId", true, String(node.effectStyleId).indexOf(p.effectStyleId) !== -1]];
  },
  set_text_style_id: function (node, p) {
    return [["textStyleId", true, String(node.textStyleId).indexOf(p.textStyleId) !== -1]];
  },
  set_gradient: function (node, p) {
    const fill = firstFill(node, p.type);
    const stops = fill.gradientStops || [];
    const checks = [
      ["fills.0.type", p.type, fill.type],
      ["fills.0.gradientStops.length", p.stops.length, stops.length]
    ];
    p.stops.forEach(function (stop, i) {
      const actual = stops[i] || {};
      checks.push(["stops." + i + ".position", stop.position, actual.position]);
      checks.push(["stops." + i + ".color", stop.color, actual.color]);
    });
    return checks;
  },
  set_image_fill: function (node, p) {
    return [["fills.scaleMode", p.scaleMode || "FILL", firstFill(node, "IMAGE").scaleMode]];
  },
  set_image: function (node, p) {
    return [["fills.scaleMode", p.scaleMode || "FILL", firstFill(node, "IMAGE").scaleMode]];
  },
  set_sticky_text: function (node, p) {
    return [["text", p.text, node.text.characters]];
  },
  set_image_filters: function (node, p) {
    const actual = firstFill(node, "IMAGE").filters || {};
    return Object.keys(p.filters)
      .filter(function (k) { return p.filters[k] !== undefined; })
      .map(function (k) { return ["filters." + k, p.filters[k], actual[k]]; });
  },
  set_grid: function (node, p) {
    const checks = [["layoutGrids.length", p.grids.length, node.layoutGrids.length]];
    p.grids.forEach(function (grid, i) {
      checks.push.apply(checks, sharedKeys("layoutGrids." + i, grid, node.layoutGrids[i]));
    });
    return checks;
  },
  set_guide: function (node, p) {
    const checks = [["guides.length", p.guides.length, node.guides.length]];
    p.guides.forEach(function (guide, i) {
      checks.push.apply(checks, sharedKeys("guides." + i, { axis: guide.axis, offset: guide.offset }, node.guides[i]));
    });
    return checks;
  },
  rename_page: function (node, p) {
    return [["name", p.name, node.name]];
  },
  set_instance_variant: function (node, p) {
    const existing = node.componentProperties || {};
    return Object.keys(p.properties).map(function (key) {
      const resolved = resolvePropertyAfterSwap(existing, key);
      const actual = existing[resolved] ? existing[resolved].value : undefined;
      return [key, String(p.properties[key]), String(actual)];
    });
  },
  switch_variable_mode: function (node, p) {
    return [["explicitVariableModes", p.modeId, (node.explicitVariableModes || {})[p.collectionId]]];
  },
  apply_variable_to_node: function (node, p, result) {
    const paint = p.field.match(/^(fills|strokes)\/(\d+)\/color$/);
    if (paint) {
      const entry = node[paint[1]][Number(paint[2])];
      const bound = entry && entry.boundVariables ? entry.boundVariables.color : null;
      return [[p.field, result.variableId, boundIds(bound)[0]]];
    }
    const bound = node.boundVariables || {};
    return result.boundFields.map(function (field) {
      let ids = boundIds(bound[field]);
      if (ids.length === 0 && field === "cornerRadius") ids = boundIds(bound.topLeftRadius);
      if (ids.length === 0 && field === "strokeWeight") ids = boundIds(bound.strokeTopWeight);
      return [field, true, ids.indexOf(result.variableId) !== -1];
    });
  },
  set_variable: function (variable, p, result) {
    const checks = [["name", variable.name, result.variableName]];
    if (result.value !== undefined) checks.push(["value", result.value, variable.valuesByMode[result.modeId]]);
    if (p.name !== undefined && p.variableId) checks.push(["requestedName", p.name, variable.name]);
    checks.push.apply(checks, requestedProps(variable, p, ["description", "hiddenFromPublishing", "scopes"]));
    Object.keys(p.codeSyntax || {}).forEach(function (platform) {
      const wanted = p.codeSyntax[platform] === null ? undefined : p.codeSyntax[platform];
      checks.push(["codeSyntax." + platform, wanted, (variable.codeSyntax || {})[platform]]);
    });
    return checks;
  },
  rename_style: function (style, p) {
    return [["name", p.name, style.name]];
  },
  set_selection_colors: function (node, p) {
    return [["paintsWithAnotherColor", 0, mismatchedSolidPaints(node, p)]];
  },
  set_multiple_text_contents: async function (node, p, result) {
    const checks = [];
    for (const item of result.results || []) {
      if (!item.success) continue;
      const text = await getNodeByIdSafe(item.nodeId);
      checks.push([item.nodeId + ".characters", item.translatedText, text ? text.characters : undefined]);
    }
    return checks;
  },
  set_annotation: function (node, p, result) {
    const actual = node.annotations || [];
    const checks = [["annotations.length", result.annotationCount, actual.length]];
    result.labels.forEach(function (label, i) {
      // compare by the field that was written: Figma may add the other one when reading
      const field = result.fields[i];
      checks.push(["annotations." + i + "." + field, label, actual[i] ? actual[i][field] : undefined]);
    });
    return checks;
  },
  set_reactions: function (node, p) {
    const actual = node.reactions || [];
    const checks = [["reactions.length", p.reactions.length, actual.length]];
    p.reactions.forEach(function (reaction, i) {
      const wanted = reaction && Array.isArray(reaction.actions) ? reaction.actions : [];
      const found = actual[i] ? (actual[i].actions || (actual[i].action ? [actual[i].action] : [])) : [];
      checks.push(["reactions." + i + ".actions.length", wanted.length, found.length]);
      wanted.forEach(function (action, j) {
        if (!action || action.type !== "NODE") return;
        const got = found[j] ? found[j].destinationId : undefined;
        checks.push(["reactions." + i + ".actions." + j + ".destinationId", action.destinationId || null, got === undefined ? null : got]);
      });
    });
    return checks;
  },
  bind_component_property: function (node, p) {
    const reference = (node.componentPropertyReferences || {})[p.field];
    const wanted = p.propertyName ? String(p.propertyName).split("#")[0] : undefined;
    return [[p.field, wanted, reference === undefined ? undefined : String(reference).split("#")[0]]];
  },
  add_component_property: function (node, p, result) {
    const definition = (node.componentPropertyDefinitions || {})[result.propertyName];
    const checks = [["property", true, Boolean(definition)]];
    if (definition && (p.type === "BOOLEAN" || p.type === "TEXT")) {
      checks.push(["defaultValue", String(p.defaultValue), String(definition.defaultValue)]);
    }
    return checks;
  },
  edit_component_property: function (node, p, result) {
    const definition = (node.componentPropertyDefinitions || {})[result.propertyName];
    const checks = [["property", true, Boolean(definition)]];
    if (definition && p.defaultValue !== undefined) {
      checks.push(["defaultValue", String(p.defaultValue), String(definition.defaultValue)]);
    }
    return checks;
  },
  delete_component_property: function (node, p, result) {
    return [["deleted", true, !(result.deleted in (node.componentPropertyDefinitions || {}))]];
  },
  set_variable_mode: function (collection, p, result) {
    const mode = collection.modes.filter(function (m) { return m.modeId === result.modeId; })[0];
    if (p.action === "remove") return [["removed", true, !mode]];
    const wanted = p.action === "rename" ? p.newName : p.newName || p.modeName;
    return [["modeName", wanted, mode ? mode.name : undefined]];
  },
  bind_text_style_variables: async function (style, p) {
    const checks = [];
    for (const field of Object.keys(p.bindings || {})) {
      const ref = p.bindings[field];
      const ids = boundIds((style.boundVariables || {})[field]);
      if (ref === null) {
        checks.push([field, 0, ids.length]);
      } else {
        const variable = await resolveVariableRef(ref, p.collectionName);
        checks.push([field, variable.id, ids[0]]);
      }
    }
    return checks;
  },
  apply_image_transform: function (node, p) {
    const fill = firstFill(node, "IMAGE");
    const transform = fill.imageTransform || [[], []];
    const checks = requestedProps(fill, p, ["scaleMode", "rotation"]);
    if (p.scale !== undefined) checks.push(["scale", p.scale, transform[0][0]]);
    if (p.translateX !== undefined) checks.push(["translateX", p.translateX, transform[0][2]]);
    if (p.translateY !== undefined) checks.push(["translateY", p.translateY, transform[1][2]]);
    return checks;
  },
  replace_image_fill: function (node) {
    return [["imageFill", true, Boolean(firstFill(node, "IMAGE").imageHash)]];
  },
  delete_node: function (node) {
    return [["deleted", true, isGone(node)]];
  },
  delete_page: function (page) {
    return [["deleted", true, !page]];
  },
  ungroup_nodes: function (node) {
    return [["removed", true, isGone(node)]];
  },
  group_nodes: function (group, p) {
    const inside = childIdList(group);
    return p.nodeIds.map(function (id) { return ["contains " + id, true, inside.indexOf(id) !== -1]; });
  },
  insert_child: function (child, p, result) {
    const siblings = childIdList(child.parent);
    return [
      ["parentId", p.parentId, child.parent ? child.parent.id : undefined],
      ["index", result.requestedIndex !== undefined ? result.requestedIndex : result.index, siblings.indexOf(child.id)]
    ];
  },
  reorder_node: function (node, p, result) {
    return [["index", result.newIndex, childIdList(node.parent).indexOf(node.id)]];
  },
  flatten_node: function (node) {
    return [["exists", true, Boolean(node)]];
  },
  convert_to_frame: function (node) {
    return [["type", "FRAME", node.type]];
  },
  detach_instance: function (node) {
    return [["type", "FRAME", node.type]];
  },
  boolean_operation: function (node) {
    return [["type", "BOOLEAN_OPERATION", node.type]];
  },
  duplicate_page: function (page) {
    return [["type", "PAGE", page.type]];
  },
  create_page: function (page, p) {
    return requestedProps(page, p, ["name"]);
  },
  create_variable_collection: function (collection, p) {
    const checks = requestedProps(collection, p, ["name"]);
    if (p.modes) checks.push(["modes", p.modes, collection.modes.map(function (m) { return m.name; })]);
    return checks;
  },
  create_text_style: function (style, p) {
    return requestedProps(style, p, ["name"]);
  },
  create_paint_style: function (style, p) {
    return requestedProps(style, p, ["name"]);
  },
  create_effect_style: function (style, p, result) {
    return requestedProps(style, p, ["name"]).concat(effectChecks(p.effects || [], style.effects, result.bindings));
  },
  update_effect_style: function (style, p, result) {
    return effectChecks(p.effects, style.effects, result.bindings);
  }
};

const BOX = ["x", "y", "width", "height", "name"];
const CREATE_CHECKS = {
  create_rectangle: BOX,
  create_frame: BOX,
  create_ellipse: BOX,
  create_polygon: BOX,
  create_star: BOX,
  create_section: BOX,
  create_sticky: ["x", "y", "name"],
  create_shape_with_text: BOX,
  create_text: ["x", "y", "name"],
  create_line: ["name"],
  create_vector: ["name"],
  create_connector: ["name"],
  set_svg: ["x", "y", "name"],
  create_component_instance: ["x", "y"],
  clone_node: ["x", "y"],
  create_component_from_node: ["name"],
  create_component_set: ["name"]
};

const WRITE_TARGETS = {
  set_variable: function (p, result) { return figma.variables.getVariableByIdAsync(result.variableId); },
  set_variable_mode: function (p, result) { return figma.variables.getVariableCollectionByIdAsync(result.collectionId); },
  create_variable_collection: function (p, result) { return figma.variables.getVariableCollectionByIdAsync(result.id); },
  bind_text_style_variables: function (p, result) { return figma.getStyleByIdAsync(result.styleId); },
  rename_style: function (p) { return figma.getStyleByIdAsync(p.styleId); },
  create_text_style: function (p, result) { return figma.getStyleByIdAsync(result.id); },
  create_paint_style: function (p, result) { return figma.getStyleByIdAsync(result.id); },
  create_effect_style: function (p, result) { return figma.getStyleByIdAsync(result.id); },
  update_effect_style: function (p) { return figma.getStyleByIdAsync(p.styleId); },
  set_guide: function (p) { return pageById(p.pageId); },
  rename_page: function (p) { return pageById(p.pageId); },
  delete_page: function (p) { return pageById(p.pageId); },
  create_page: function (p, result) { return pageById(result.id); },
  duplicate_page: function (p, result) { return pageById(result.id); },
  group_nodes: function (p, result) { return findNode(result.id); },
  flatten_node: function (p, result) { return findNode(result.id); },
  convert_to_frame: function (p, result) { return findNode(result.id); },
  boolean_operation: function (p, result) { return findNode(result.id); },
  detach_instance: function (p, result) { return findNode(result.frameId); },
  insert_child: function (p) { return findNode(p.childId); }
};
const TARGET_MAY_BE_GONE = ["delete_node", "delete_page", "ungroup_nodes"];

// A removed node may throw on any read, or still be returned with removed = true.
function isGone(node) {
  if (!node) return true;
  try {
    return Boolean(node.removed);
  } catch (error) {
    return true;
  }
}

function pageById(id) {
  return figma.root.children.filter(function (page) { return page.id === id; })[0];
}

function printable(value) {
  if (typeof value === "symbol") return "mixed";
  return value === undefined ? null : value;
}

function notAppliedError(command, id, failed, hint) {
  return new Error("NOT_APPLIED: " + JSON.stringify({
    command: command,
    nodeId: id,
    fields: failed.map(function (c) {
      return { field: c[0], requested: printable(c[1]), actual: printable(c[2]) };
    }),
    hint: hint || "Figma ignored or changed the value (auto layout, hug sizing or an instance sublayer can cause this). Other fields of the same call may have been written."
  }));
}

function splitChecks(checks) {
  const applied = {};
  checks.forEach(function (c) { applied[c[0]] = printable(c[2]); });
  return {
    applied: applied,
    failed: checks.filter(function (c) { return !sameValue(c[1], c[2], c[0]); })
  };
}

async function verifyCreation(command, params, result) {
  const node = await findNode(result.id);
  if (!node) throw new Error("NOT_APPLIED: " + command + ": the new node " + result.id + " does not exist");
  if (params.parentId && node.parent && node.parent.id !== params.parentId) {
    throw notAppliedError(command, node.id, [["parentId", params.parentId, node.parent.id]]);
  }
  const outcome = splitChecks(requestedProps(node, params, CREATE_CHECKS[command]));
  const extra = { applied: outcome.applied };
  if (outcome.failed.length > 0) {
    extra.notApplied = outcome.failed.map(function (c) {
      return { field: c[0], requested: c[1], actual: printable(c[2]) };
    });
  }
  return Object.assign({}, result, extra);
}

async function verifyWrite(command, params, result) {
  const has = Object.prototype.hasOwnProperty;
  if (has.call(CREATE_CHECKS, command)) return await verifyCreation(command, params, result);
  if (!has.call(WRITE_CHECKS, command)) return result;
  const mayBeGone = TARGET_MAY_BE_GONE.indexOf(command) !== -1;
  let target;
  try {
    target = has.call(WRITE_TARGETS, command)
      ? await WRITE_TARGETS[command](params, result)
      : await findNode(params.nodeId);
  } catch (error) {
    // Looking up a node that was just removed may throw instead of returning null: for a
    // delete that is the proof it is gone. For any other write it is a real failure.
    if (!mayBeGone) throw error;
    target = null;
  }
  if (!target && !mayBeGone) {
    throw new Error("NOT_APPLIED: " + command + ": the target no longer exists after writing");
  }
  const outcome = splitChecks(await WRITE_CHECKS[command](target, params, result));
  if (outcome.failed.length > 0) {
    throw notAppliedError(command, target ? target.id : params.nodeId, outcome.failed);
  }
  return Object.assign({}, result, { applied: outcome.applied });
}

async function runCommand(command, params) {
  switch (command) {
    case "apply_operations":
      return await applyOperations(params || {});
    case "ping":
      // fileKey/fileName let the MCP server reopen the plugin in the right tab
      // after Figma restarts (see plugin-autolaunch.ts).
      return { status: "ok", fileKey: figma.fileKey || null, fileName: figma.root.name, startedAt: PLUGIN_STARTED_AT };
    case "get_document_info":
      return await getDocumentInfo();
    case "get_selection":
      return await getSelection();
    case "get_node_info":
      if (!params || !params.nodeId) {
        throw new Error("Missing nodeId parameter");
      }
      return await getNodeInfo(params.nodeId, params.depth);
    case "get_nodes_info":
      if (!params || !params.nodeIds || !Array.isArray(params.nodeIds)) {
        throw new Error("Missing or invalid nodeIds parameter");
      }
      return await getNodesInfo(params.nodeIds, params.depth);
    case "get_design_context":
      return await getDesignContext(params);
    case "find_nodes":
      return await findNodes(params);
    case "get_node_children":
      return await getNodeChildren(params);
    case "get_outline":
      return await getOutline(params);
    case "create_rectangle":
      return await createRectangle(params);
    case "create_frame":
      return await createFrame(params);
    case "create_text":
      return await createText(params);
    case "set_fill_color":
      return await setFillColor(params);
    case "set_stroke_color":
      return await setStrokeColor(params);
    case "set_selection_colors":
      return await setSelectionColors(params);
    case "move_node":
      return await moveNode(params);
    case "resize_node":
      return await resizeNode(params);
    case "delete_node":
      return await deleteNode(params);
    case "get_styles":
      return await getStyles(params);
    case "get_local_components":
      return await getLocalComponents();
    // case "get_team_components":
    //   return await getTeamComponents();
    case "create_component_instance":
      return await createComponentInstance(params);
    case "export_node_as_image":
      return await exportNodeAsImage(params);
    case "set_corner_radius":
      return await setCornerRadius(params);
    case "set_text_content":
      return await setTextContent(params);
    case "clone_node":
      return await cloneNode(params);
    case "scan_text_nodes":
      return await scanTextNodes(params);
    case "set_multiple_text_contents":
      return await setMultipleTextContents(params);
    case "set_auto_layout":
      return await setAutoLayout(params);
    case "set_child_layout":
      return await setChildLayout(params);
    case "set_stroke_style":
      return await setStrokeStyle(params);
    case "get_component_properties":
      return await getComponentProperties(params);
    case "add_component_property":
      return await addComponentProperty(params);
    case "edit_component_property":
      return await editComponentProperty(params);
    case "delete_component_property":
      return await deleteComponentProperty(params);
    case "bind_component_property":
      return await bindComponentProperty(params);
    // Nuevos comandos para propiedades de texto
    case "set_text_properties":
      return await setTextProperties(params);
    case "set_font_name":
      return await setFontName(params);
    case "set_font_size":
      return await setFontSize(params);
    case "set_font_weight":
      return await setFontWeight(params);
    case "set_letter_spacing":
      return await setLetterSpacing(params);
    case "set_line_height":
      return await setLineHeight(params);
    case "set_paragraph_spacing":
      return await setParagraphSpacing(params);
    case "set_text_case":
      return await setTextCase(params);
    case "set_text_decoration":
      return await setTextDecoration(params);
    case "set_text_align":
      return await setTextAlign(params);
    case "get_styled_text_segments":
      return await getStyledTextSegments(params);
    case "load_font_async":
      return await loadFontAsyncWrapper(params);
    case "get_remote_components":
      return await getRemoteComponents(params);
    case "set_effects":
      return await setEffects(params);
    case "set_effect_style_id":
      return await setEffectStyleId(params);
    case "set_text_style_id":
      return await setTextStyleId(params);
    case "group_nodes":
      return await groupNodes(params);
    case "ungroup_nodes":
      return await ungroupNodes(params);
    case "flatten_node":
      return await flattenNode(params);
    case "insert_child":
      return await insertChild(params);
    case "create_ellipse":
      return await createEllipse(params);
    case "create_polygon":
      return await createPolygon(params);
    case "create_star":
      return await createStar(params);
    case "create_vector":
      return await createVector(params);
    case "create_line":
      return await createLine(params);
    case "create_component_from_node":
      return await createComponentFromNode(params);
    case "create_component_set":
      return await createComponentSet(params);
    case "set_instance_variant":
      return await setInstanceVariant(params);
    case "create_page":
      return await createPage(params);
    case "delete_page":
      return await deletePage(params);
    case "rename_page":
      return await renamePage(params);
    case "get_pages":
      return await getPages();
    case "set_current_page":
      return await setCurrentPage(params);
    case "rename_node":
      return await renameNode(params);
    case "set_image_fill":
      return await setImageFill(params);
    case "get_image_from_node":
      return await getImageFromNode(params);
    case "replace_image_fill":
      return await replaceImageFill(params);
    // COMMENTED OUT: get_image_bytes - Issues pending investigation
    // case "get_image_bytes":
    //   return await getImageBytes(params);
    case "apply_image_transform":
      return await applyImageTransform(params);
    case "set_image_filters":
      return await setImageFilters(params);
    case "rotate_node":
      return await rotateNode(params);
    case "set_node_properties":
      return await setNodeProperties(params);
    case "reorder_node":
      return await reorderNode(params);
    case "duplicate_page":
      return await duplicatePage(params);
    case "convert_to_frame":
      return await convertToFrame(params);
    case "set_gradient":
      return await setGradient(params);
    case "boolean_operation":
      return await booleanOperation(params);
    case "set_svg":
      return await setSvg(params);
    case "get_svg":
      return await getSvg(params);
    case "set_image":
      return await setImage(params);
    case "set_grid":
      return await setGrid(params);
    case "get_grid":
      return await getGrid(params);
    case "set_guide":
      return await setGuide(params);
    case "get_guide":
      return await getGuide(params);
    case "set_annotation":
      return await setAnnotation(params);
    case "get_annotation":
      return await getAnnotation(params);
    case "get_variables":
      return await getVariables(params);
    case "set_variable":
      return await setVariable(params);
    case "apply_variable_to_node":
      return await applyVariableToNode(params);
    case "switch_variable_mode":
      return await switchVariableMode(params);
    case "create_variable_collection":
      return await createVariableCollection(params);
    case "delete_variables":
      return await deleteVariables(params);
    case "set_variable_mode":
      return await setVariableMode(params);
    case "bind_text_style_variables":
      return await bindTextStyleVariables(params);
    // ── FigJam commands ──────────────────────────────────────────────────
    case "get_figjam_elements":
      return await getFigJamElements();
    case "create_sticky":
      return await createSticky(params);
    case "set_sticky_text":
      return await setStickyText(params);
    case "create_shape_with_text":
      return await createShapeWithText(params);
    case "create_connector":
      return await createConnector(params);
    case "create_section":
      return await createSection(params);
    case "set_reactions":
      return await setReactions(params);
    case "get_reactions":
      return await getReactions(params);
    case "detach_instance":
      return await detachInstance(params);
    case "rename_style":
      return await renameStyle(params);
    case "get_style_consumers":
      return await getStyleConsumers(params);
    case "create_text_style":
      return await createTextStyle(params);
    case "create_paint_style":
      return await createPaintStyle(params);
    case "create_effect_style":
      return await createEffectStyle(params);
    case "update_effect_style":
      return await updateEffectStyle(params);
    default:
      throw new Error(`Unknown command: ${command}`);
  }
};

// Command implementations

async function getDocumentInfo() {
  await figma.currentPage.loadAsync();
  const page = figma.currentPage;
  return {
    name: page.name,
    id: page.id,
    type: page.type,
    children: page.children.map((node) => ({
      id: node.id,
      name: node.name,
      type: node.type,
    })),
    currentPage: {
      id: page.id,
      name: page.name,
      childCount: page.children.length,
    },
    pages: [
      {
        id: page.id,
        name: page.name,
        childCount: page.children.length,
      },
    ],
  };
}

async function getSelection() {
  return {
    selectionCount: figma.currentPage.selection.length,
    selection: figma.currentPage.selection.map((node) => ({
      id: node.id,
      name: node.name,
      type: node.type,
      visible: node.visible,
    })),
  };
}

// figma.mixed is a symbol and cannot be serialised ("Cannot unwrap symbol"):
// report it as the string "mixed" in every result that reads a possibly-mixed value.
function unmix(v) {
  return typeof v === "symbol" ? "mixed" : v;
}

// Read-only snapshot of layout / stroke / effect / component-property data
// that JSON_REST_V1 export omits or names differently.
function readNodeExtras(node) {
  const extras = {};
  const pick = (target, keys) => {
    for (const k of keys) {
      if (k in node) {
        let v;
        try { v = node[k]; } catch (e) { continue; }
        if (v !== undefined) target[k] = unmix(v);
      }
    }
  };
  const layout = {};
  pick(layout, [
    "layoutMode", "paddingTop", "paddingBottom", "paddingLeft", "paddingRight",
    "itemSpacing", "counterAxisSpacing", "primaryAxisAlignItems", "counterAxisAlignItems",
    "primaryAxisSizingMode", "counterAxisSizingMode", "layoutWrap", "strokesIncludedInLayout",
    "layoutSizingHorizontal", "layoutSizingVertical", "layoutGrow", "layoutAlign",
    "layoutPositioning", "minWidth", "maxWidth", "minHeight", "maxHeight"
  ]);
  if (Object.keys(layout).length > 0) extras.layout = layout;
  const strokeInfo = {};
  pick(strokeInfo, [
    "strokeWeight", "strokeTopWeight", "strokeBottomWeight", "strokeLeftWeight",
    "strokeRightWeight", "strokeAlign", "dashPattern", "strokeCap", "strokeJoin"
  ]);
  if (Object.keys(strokeInfo).length > 0) extras.strokeInfo = strokeInfo;
  if ("clipsContent" in node) extras.clipsContent = node.clipsContent;
  if ("cornerRadius" in node) extras.cornerRadius = unmix(node.cornerRadius);
  if (node.type === "TEXT") {
    extras.fontSize = unmix(node.fontSize);
  }
  if ("effects" in node && Array.isArray(node.effects)) extras.effects = node.effects;
  const component = {};
  if (node.type === "COMPONENT" || node.type === "COMPONENT_SET") {
    try { component.componentPropertyDefinitions = node.componentPropertyDefinitions; } catch (e) { /* variant child */ }
  }
  if (node.type === "INSTANCE") component.componentProperties = node.componentProperties;
  if ("componentPropertyReferences" in node && node.componentPropertyReferences) {
    component.componentPropertyReferences = node.componentPropertyReferences;
  }
  if (node.type === "COMPONENT" || node.type === "COMPONENT_SET") component.key = node.key;
  if (Object.keys(component).length > 0) extras.component = component;
  return extras;
}

// Add variable binding info to an exported node: live boundVariables / explicit modes of
// the top node, and alias names everywhere in the tree ({type, id} → {type, id, name, collectionName}).
async function addVariableInfoToExport(node, doc) {
  if (!figma.variables) return doc;
  if (node.boundVariables && Object.keys(node.boundVariables).length > 0) {
    doc.boundVariables = node.boundVariables;
  }
  if (node.explicitVariableModes && Object.keys(node.explicitVariableModes).length > 0) {
    doc.explicitVariableModes = node.explicitVariableModes;
  }
  try {
    return await annotateVariableAliases(doc);
  } catch (e) {
    return doc;
  }
}

// ── Large-node read protection ──────────────────────────────────────────────
// exportAsync(JSON_REST_V1) serialises the WHOLE subtree, so depth must be applied
// here (before serialising), and huge subtrees must not be exported at all.
const READ_DESCENDANT_LIMIT = 1500; // above this many descendants use the lite serializer
const READ_NODE_BUDGET = 2000; // max serialized nodes per read call, enforced DURING the walk
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024; // 8 MB: larger replies would drop the websocket

function normalizeDepth(depth) {
  return typeof depth === "number" && depth >= 0 ? depth : Infinity;
}

// Count descendants, stopping as soon as the count exceeds `cap` (returns cap + 1).
function countDescendantsCapped(node, cap) {
  const previousSkip = figma.skipInvisibleInstanceChildren;
  figma.skipInvisibleInstanceChildren = false;
  try {
    return countDescendantsRaw(node, cap);
  } finally {
    figma.skipInvisibleInstanceChildren = previousSkip;
  }
}

function countDescendantsRaw(node, cap) {
  let count = 0;
  const stack = [node];
  while (stack.length > 0) {
    const n = stack.pop();
    let kids = null;
    try { kids = "children" in n ? n.children : null; } catch (e) { kids = null; }
    if (!kids) continue;
    for (let i = 0; i < kids.length; i++) {
      count++;
      if (count > cap) return cap + 1;
      stack.push(kids[i]);
    }
  }
  return count;
}

function childStub(child) {
  return { id: child.id, name: child.name, type: child.type };
}

// Prune an exported REST doc to `depth` levels (same shape filterFigmaNode gives deeper levels).
// `ctx` = { budget: {left}, truncated }: once the shared budget is spent, remaining children become stubs.
function exportedStub(child) {
  const stub = childStub(child);
  if (Array.isArray(child.interactions) && child.interactions.length > 0) stub.interactions = child.interactions;
  return stub;
}

function exportedSkipsVector(child) {
  return child.type === "VECTOR" && !(Array.isArray(child.interactions) && child.interactions.length > 0);
}

function pruneExportedDoc(doc, depth, level, ctx) {
  if (!doc) return doc;
  if (level === 0) ctx.budget.left--;
  if (!doc.children) return doc;
  if (level >= depth) {
    doc.children = doc.children.filter(function (c) {
      if (!exportedSkipsVector(c)) return true;
      liteSkip(ctx, c);
      return false;
    }).map(exportedStub);
  } else {
    const kept = [];
    for (let i = 0; i < doc.children.length; i++) {
      const c = doc.children[i];
      if (ctx.budget.left <= 0) {
        kept.push(exportedStub(c));
        ctx.truncated = true;
        continue;
      }
      ctx.budget.left--;
      kept.push(pruneExportedDoc(c, depth, level + 1, ctx));
    }
    doc.children = kept;
  }
  return doc;
}

function newReadCtx(budget) {
  return { budget: budget || { left: READ_NODE_BUDGET }, truncated: false };
}

function markTruncated(doc, ctx) {
  if (ctx.truncated) {
    doc.truncated = true;
    doc.truncatedReason = `node budget ${READ_NODE_BUDGET} reached; use get_node_children or read child frames by id`;
  }
  return doc;
}

function liteColor(c, a) {
  return { r: c.r, g: c.g, b: c.b, a: a };
}

function litePaint(paint) {
  const out = { type: paint.type };
  if (paint.visible === false) out.visible = false;
  if (paint.opacity !== undefined && paint.opacity !== 1) out.opacity = paint.opacity;
  if (paint.blendMode) out.blendMode = paint.blendMode;
  if (paint.type === "SOLID" && paint.color) {
    out.color = liteColor(paint.color, paint.opacity !== undefined ? paint.opacity : 1);
  } else if (paint.gradientStops) {
    out.gradientStops = paint.gradientStops.map((st) => ({
      color: liteColor(st.color, st.color.a !== undefined ? st.color.a : 1),
      position: st.position,
    }));
  } else if (paint.type === "IMAGE") {
    if (paint.scaleMode) out.scaleMode = paint.scaleMode;
  }
  if (paint.boundVariables && Object.keys(paint.boundVariables).length > 0) {
    out.boundVariables = paint.boundVariables;
  }
  return out;
}

function liteBox(node) {
  const b = node.absoluteBoundingBox;
  if (b) return { x: b.x, y: b.y, width: b.width, height: b.height };
  const t = node.absoluteTransform;
  if (t && typeof node.width === "number" && typeof node.height === "number") {
    return { x: t[0][2], y: t[1][2], width: node.width, height: node.height };
  }
  return null;
}

function liteTextStyle(node) {
  const fontSize = node.fontSize;
  const style = {};
  const fn = node.fontName;
  if (fn && typeof fn === "object") {
    style.fontFamily = fn.family;
    style.fontStyle = fn.style;
  }
  style.fontWeight = unmix(node.fontWeight);
  style.fontSize = unmix(fontSize);
  style.textAlignHorizontal = unmix(node.textAlignHorizontal);
  const ls = node.letterSpacing;
  if (ls && typeof ls === "object") {
    style.letterSpacing = ls.unit === "PERCENT" && typeof fontSize === "number" ? ls.value * fontSize / 100 : ls.value;
  }
  const lh = node.lineHeight;
  if (lh && typeof lh === "object" && lh.unit !== "AUTO") {
    style.lineHeightPx = lh.unit === "PERCENT" && typeof fontSize === "number" ? lh.value * fontSize / 100 : lh.value;
  }
  return style;
}

function liteInteractions(node) {
  let reactions = null;
  try {
    reactions = "reactions" in node ? node.reactions : null;
  } catch (e) {
    return { error: e && e.message ? e.message : String(e) };
  }
  if (!Array.isArray(reactions) || reactions.length === 0) return {};
  return {
    list: reactions.map(function (r) {
      const actions = Array.isArray(r.actions) ? r.actions : r.action ? [r.action] : [];
      return { trigger: r.trigger, actions: actions };
    })
  };
}

function withInteractions(target, node) {
  const found = liteInteractions(node);
  if (found.list) target.interactions = found.list;
  if (found.error) target.interactionsError = found.error;
  return target;
}

function liteStub(child) {
  return withInteractions(childStub(child), child);
}

function liteSkipsVector(child) {
  if (child.type !== "VECTOR") return false;
  const found = liteInteractions(child);
  return !found.list && !found.error;
}

function liteSkip(ctx, child) {
  ctx.skipped = ctx.skipped || {};
  ctx.skipped[child.type] = (ctx.skipped[child.type] || 0) + 1;
}

// REST-like document built by hand, walking only `depth` levels. No exportAsync.
async function liteSerialize(node, depth, level, ctx) {
  const doc = { id: node.id, name: node.name, type: node.type };
  withInteractions(doc, node);
  if (node.visible === false) doc.visible = false;
  const fills = node.fills;
  if (Array.isArray(fills) && fills.length > 0) doc.fills = fills.map(litePaint);
  const strokes = node.strokes;
  if (Array.isArray(strokes) && strokes.length > 0) doc.strokes = strokes.map(litePaint);
  if (node.boundVariables && Object.keys(node.boundVariables).length > 0) {
    doc.boundVariables = node.boundVariables;
  }
  if (typeof node.opacity === "number") doc.opacity = node.opacity;
  if (node.cornerRadius !== undefined && node.cornerRadius !== 0) doc.cornerRadius = unmix(node.cornerRadius);
  const box = liteBox(node);
  if (box) doc.absoluteBoundingBox = box;
  if ("x" in node && "y" in node) doc.localPosition = { x: node.x, y: node.y };
  if (node.type === "TEXT") {
    doc.characters = node.characters;
    doc.style = liteTextStyle(node);
  }
  try { Object.assign(doc, readNodeExtras(node)); } catch (e) { /* PAGE/DOCUMENT have no extras */ }

  let kids = null;
  if (node.type === "PAGE" && typeof node.loadAsync === "function") {
    try { await node.loadAsync(); } catch (e) { /* ignore */ }
  }
  try { kids = "children" in node ? node.children : null; } catch (e) { kids = null; }
  if (kids) {
    doc.childCount = kids.length;
    if (level >= depth) {
      doc.children = [];
      for (let i = 0; i < kids.length; i++) {
        if (liteSkipsVector(kids[i])) {
          liteSkip(ctx, kids[i]);
          continue;
        }
        doc.children.push(liteStub(kids[i]));
      }
    } else {
      doc.children = [];
      for (let i = 0; i < kids.length; i++) {
        if (liteSkipsVector(kids[i])) {
          liteSkip(ctx, kids[i]);
          continue;
        }
        if (ctx.budget.left <= 0) {
          const stub = liteStub(kids[i]);
          try {
            if ("children" in kids[i] && kids[i].children) stub.childCount = kids[i].children.length;
          } catch (e) { /* unloaded page */ }
          doc.children.push(stub);
          ctx.truncated = true;
          continue;
        }
        ctx.budget.left--;
        doc.children.push(await liteSerialize(kids[i], depth, level + 1, ctx));
      }
    }
  }
  return doc;
}

// Read one node as a REST-like doc, depth-limited before serialising.
async function readNodeDoc(node, depth, budget) {
  const ctx = newReadCtx(budget);
  const d = normalizeDepth(depth);
  const alwaysLite = node.type === "PAGE" || node.type === "DOCUMENT";
  if (node.type === "PAGE" && typeof node.loadAsync === "function") {
    try { await node.loadAsync(); } catch (e) { /* ignore */ }
  }
  const count = node.type === "DOCUMENT" ? 0 : countDescendantsCapped(node, READ_DESCENDANT_LIMIT);
  const exceeds = count > READ_DESCENDANT_LIMIT;
  let doc;
  if (alwaysLite || exceeds) {
    ctx.budget.left--; // the root itself
    doc = await liteSerialize(node, d, 0, ctx);
    doc.serializedBy = "lite";
    doc.interactionsSource = "reactions";
    if (ctx.skipped) doc.skipped = ctx.skipped;
    if (exceeds) doc.descendantCountExceeds = READ_DESCENDANT_LIMIT;
    return markTruncated(doc, ctx); // liteSerialize already added localPosition and extras
  }
  const response = await node.exportAsync({
    format: "JSON_REST_V1",
  });
  doc = pruneExportedDoc(response.document, d, 0, ctx);
  if (ctx.skipped) doc.skipped = ctx.skipped;
  // Add local coordinates if node supports positioning
  if ("x" in node && "y" in node) {
    doc.localPosition = {
      x: node.x,
      y: node.y
    };
  }
  Object.assign(doc, readNodeExtras(node));
  return markTruncated(doc, ctx);
}

// Throw a clear error instead of sending a message the relay would reject (and drop the socket on).
function guardResponseSize(result, command, target) {
  const size = JSON.stringify(result).length;
  if (size > MAX_RESPONSE_BYTES) {
    const mb = (size / (1024 * 1024)).toFixed(1);
    throw new Error(
      `Response too large (${mb} MB) for ${command} on ${target}. Use a lower depth, get_node_children (paged), or read child frames by id.`
    );
  }
  return result;
}

async function getNodeInfo(nodeId, depth) {
  const node = await getNodeByIdSafe(nodeId);

  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  const doc = await readNodeDoc(node, depth);
  const result = await addVariableInfoToExport(node, doc);
  return guardResponseSize(result, "get_node_info", nodeId);
}

async function getNodesInfo(nodeIds, depth) {
  let responses;
  try {
    // Load all nodes in parallel
    const nodes = await Promise.all(
      nodeIds.map((id) => getNodeByIdSafe(id))
    );

    // Filter out any null values (nodes that weren't found)
    const validNodes = nodes.filter((node) => node !== null);

    // Read all valid nodes in parallel, sharing one node budget
    const budget = { left: READ_NODE_BUDGET };
    responses = await Promise.all(
      validNodes.map(async (node) => {
        const doc = await readNodeDoc(node, depth, budget);
        return {
          nodeId: node.id,
          document: await addVariableInfoToExport(node, doc),
        };
      })
    );
  } catch (error) {
    throw new Error(`Error getting nodes info: ${error.message}`);
  }
  return guardResponseSize(responses, "get_nodes_info", nodeIds.join(","));
}

const CHILDREN_DEFAULT_LIMIT = 200;
const CHILDREN_MAX_LIMIT = 1000;

function round2(v) {
  return typeof v === "number" ? Math.round(v * 100) / 100 : undefined;
}

// Lightweight, paged list of a node's direct children (no export, no recursion).
async function getNodeChildren(params) {
  const p = params || {};
  let node;
  if (!p.nodeId) {
    node = figma.currentPage;
  } else if (p.nodeId === "0:0") {
    node = figma.root;
  } else {
    node = await getNodeByIdSafe(p.nodeId);
  }
  if (!node) throw new Error(`Node not found with ID: ${p.nodeId}`);
  if (node.type === "PAGE" && typeof node.loadAsync === "function") {
    await node.loadAsync();
  }
  const offset = Math.max(0, Math.floor(Number(p.offset)) || 0);
  let limit = Math.floor(Number(p.limit)) || CHILDREN_DEFAULT_LIMIT;
  limit = Math.min(Math.max(limit, 1), CHILDREN_MAX_LIMIT);
  const all = "children" in node && node.children ? node.children : [];
  const slice = all.slice(offset, offset + limit).map((c) => {
    const item = { id: c.id, name: c.name, type: c.type };
    const x = round2(c.x), y = round2(c.y), w = round2(c.width), h = round2(c.height);
    if (x !== undefined) item.x = x;
    if (y !== undefined) item.y = y;
    if (w !== undefined) item.width = w;
    if (h !== undefined) item.height = h;
    item.visible = c.visible !== false;
    let n = 0;
    try { n = "children" in c && c.children ? c.children.length : 0; } catch (e) { n = 0; }
    if (n > 0) item.childCount = n;
    return item;
  });
  return {
    nodeId: node.id,
    name: node.name,
    type: node.type,
    total: all.length,
    offset: offset,
    limit: limit,
    hasMore: offset + slice.length < all.length,
    children: slice,
  };
}

async function createRectangle(params) {
  const {
    x = 0,
    y = 0,
    width = 100,
    height = 100,
    name = "Rectangle",
    parentId,
    fillColor,
    strokeColor,
    strokeWeight,
  } = params || {};

  const rect = figma.createRectangle();
  rect.x = x;
  rect.y = y;
  rect.resize(width, height);
  rect.name = name;

  // Set fill color if provided
  if (fillColor) {
    var fillPaint = safePaint(fillColor);
    if (fillPaint) rect.fills = [fillPaint];
  }

  // Set stroke color and weight if provided
  if (strokeColor) {
    var strokePaint = safePaint(strokeColor);
    if (strokePaint) rect.strokes = [strokePaint];
  }

  // Set stroke weight if provided
  if (strokeWeight !== undefined) {
    rect.strokeWeight = strokeWeight;
  }

  // If parentId is provided, append to that node, otherwise append to current page
  if (parentId) {
    const parentNode = await getNodeByIdSafe(parentId);
    if (!parentNode) {
      throw new Error(`Parent node not found with ID: ${parentId}`);
    }
    if (!("appendChild" in parentNode)) {
      throw new Error(`Parent node does not support children: ${parentId}`);
    }
    parentNode.appendChild(rect);
  } else {
    figma.currentPage.appendChild(rect);
  }

  return {
    id: rect.id,
    name: rect.name,
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
    parentId: rect.parent ? rect.parent.id : undefined,
  };
}

async function createFrame(params) {
  const {
    x = 0,
    y = 0,
    width = 100,
    height = 100,
    name = "Frame",
    parentId,
    fillColor,
    strokeColor,
    strokeWeight,
    clipsContent,
  } = params || {};

  const frame = figma.createFrame();
  frame.x = x;
  frame.y = y;
  frame.resize(width, height);
  frame.name = name;

  // Set fill color if provided (invalid color → skip, keeping Figma default)
  if (fillColor) {
    var fillPaint = safePaint(fillColor);
    if (fillPaint) frame.fills = [fillPaint];
  }

  // Set stroke color and weight if provided (invalid color → skip)
  if (strokeColor) {
    var strokePaint = safePaint(strokeColor);
    if (strokePaint) frame.strokes = [strokePaint];
  }

  // Set stroke weight if provided
  if (strokeWeight !== undefined) {
    frame.strokeWeight = strokeWeight;
  }

  if (clipsContent !== undefined) frame.clipsContent = clipsContent;

  // If parentId is provided, append to that node, otherwise append to current page
  var targetParent = figma.currentPage;
  if (parentId) {
    const parentNode = await getNodeByIdSafe(parentId);
    if (!parentNode) {
      throw new Error(`Parent node not found with ID: ${parentId}`);
    }
    if (!("appendChild" in parentNode)) {
      throw new Error(`Parent node does not support children: ${parentId}`);
    }
    targetParent = parentNode;
  }
  targetParent.appendChild(frame);

  // Auto-Grid logic: if parent is a PAGE, add a standard column grid (hidden by default)
  if (targetParent.type === "PAGE") {
    var colCount = 4; // Mobile
    if (width >= 1024) colCount = 12; // Desktop
    else if (width >= 768) colCount = 8; // Tablet

    frame.layoutGrids = [
      {
        pattern: "COLUMNS",
        alignment: "STRETCH",
        count: colCount,
        gutterSize: 20,
        offset: 20,
        visible: false,
        color: { r: 1, g: 0, b: 0, a: 0.1 },
      },
    ];
  }

  return {
    id: frame.id,
    name: frame.name,
    x: frame.x,
    y: frame.y,
    width: frame.width,
    height: frame.height,
    fills: frame.fills,
    strokes: frame.strokes,
    strokeWeight: unmix(frame.strokeWeight),
    clipsContent: frame.clipsContent,
    parentId: frame.parent ? frame.parent.id : undefined,
  };
}

async function createText(params) {
  const {
    x = 0,
    y = 0,
    text = "Text",
    fontSize = 14,
    fontWeight = 400,
    fontColor = { r: 0, g: 0, b: 0, a: 1 }, // Default to black
    name = "Text",
    parentId,
    textAlignHorizontal,
    textAutoResize,
    width,
  } = params || {};

  // Map common font weights to Figma font styles
  const getFontStyle = (weight) => {
    switch (weight) {
      case 100:
        return "Thin";
      case 200:
        return "Extra Light";
      case 300:
        return "Light";
      case 400:
        return "Regular";
      case 500:
        return "Medium";
      case 600:
        return "Semi Bold";
      case 700:
        return "Bold";
      case 800:
        return "Extra Bold";
      case 900:
        return "Black";
      default:
        return "Regular";
    }
  };

  const textNode = figma.createText();
  textNode.x = x;
  textNode.y = y;
  textNode.name = name;
  try {
    await loadFont({
      family: "Inter",
      style: getFontStyle(fontWeight),
    });
    textNode.fontName = { family: "Inter", style: getFontStyle(fontWeight) };
    textNode.fontSize = parseInt(fontSize);
  } catch (error) {
    console.error("Error setting font size", error);
  }
  await setCharacters(textNode, text);

  // Set text color
  const paintStyle = {
    type: "SOLID",
    color: {
      r: parseFloat(fontColor.r) || 0,
      g: parseFloat(fontColor.g) || 0,
      b: parseFloat(fontColor.b) || 0,
    },
    opacity: parseFloat(fontColor.a) || 1,
  };
  textNode.fills = [paintStyle];

  // Set text alignment if provided
  if (textAlignHorizontal && ["LEFT", "CENTER", "RIGHT", "JUSTIFIED"].includes(textAlignHorizontal)) {
    textNode.textAlignHorizontal = textAlignHorizontal;
  }

  // Set text auto resize if provided (WIDTH_AND_HEIGHT, HEIGHT, NONE, TRUNCATE)
  if (textAutoResize && ["WIDTH_AND_HEIGHT", "HEIGHT", "NONE", "TRUNCATE"].includes(textAutoResize)) {
    textNode.textAutoResize = textAutoResize;
  }

  // Set width if provided (useful with textAutoResize "HEIGHT" for fixed-width wrapping text)
  if (width && typeof width === "number" && width > 0) {
    textNode.resize(width, textNode.height);
  }

  // If parentId is provided, append to that node, otherwise append to current page
  if (parentId) {
    const parentNode = await getNodeByIdSafe(parentId);
    if (!parentNode) {
      throw new Error(`Parent node not found with ID: ${parentId}`);
    }
    if (!("appendChild" in parentNode)) {
      throw new Error(`Parent node does not support children: ${parentId}`);
    }
    parentNode.appendChild(textNode);
  } else {
    figma.currentPage.appendChild(textNode);
  }

  return {
    id: textNode.id,
    name: textNode.name,
    x: textNode.x,
    y: textNode.y,
    width: textNode.width,
    height: textNode.height,
    characters: textNode.characters,
    fontSize: textNode.fontSize,
    fontWeight: fontWeight,
    fontColor: fontColor,
    fontName: textNode.fontName,
    fills: textNode.fills,
    parentId: textNode.parent ? textNode.parent.id : undefined,
  };
}

async function setFillColor(params) {
  const {
    nodeId,
    color,
  } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (!("fills" in node)) {
    throw new Error(`Node does not support fills: ${nodeId}`);
  }

  const fillPaint = safePaint(color);
  if (!fillPaint) {
    throw new Error("Invalid color data received from MCP layer.");
  }

  node.fills = [fillPaint];

  return {
    id: node.id,
    name: node.name,
    fills: [fillPaint],
  };
}

async function setStrokeColor(params) {
  const {
    nodeId,
    color,
    strokeWeight,
  } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (!("strokes" in node)) {
    throw new Error(`Node does not support strokes: ${nodeId}`);
  }

  const strokePaint = safePaint(color);
  if (!strokePaint) {
    throw new Error("Invalid color data received from MCP layer.");
  }

  node.strokes = [strokePaint];

  if (strokeWeight !== undefined) {
    node.strokeWeight = parseFloat(strokeWeight);
  }

  return {
    id: node.id,
    name: node.name,
    strokes: node.strokes,
    strokeWeight: "strokeWeight" in node ? unmix(node.strokeWeight) : undefined,
  };
}

async function setSelectionColors(params) {
  const { nodeId, r, g, b, a, commandId } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (r === undefined || g === undefined || b === undefined) {
    throw new Error("RGB components (r, g, b) are required");
  }

  const newColor = {
    r: parseFloat(r),
    g: parseFloat(g),
    b: parseFloat(b),
  };
  const opacity = a !== undefined ? parseFloat(a) : 1;

  // Get all descendant nodes + the target node itself
  let targets = [];
  if ("findAll" in node) {
    targets = [node].concat(node.findAll(() => true));
  } else {
    targets = [node];
  }

  let changedCount = 0;
  const totalNodes = targets.length;
  const chunkSize = 200; // Process 200 nodes at a time

  sendProgressUpdate(commandId, "set_selection_colors", "started", 0, totalNodes, 0, `Starting color update for ${totalNodes} nodes...`);

  for (let i = 0; i < totalNodes; i += chunkSize) {
    const chunk = targets.slice(i, i + chunkSize);
    
    for (const n of chunk) {
      let nodeModified = false;

      // Update strokes
      if ("strokes" in n && Array.isArray(n.strokes) && n.strokes.length > 0) {
        let strokesChanged = false;
        const newStrokes = n.strokes.map(s => {
          if (s.type === "SOLID") {
            // Only update if color or opacity is different
            if (s.color.r !== newColor.r || s.color.g !== newColor.g || s.color.b !== newColor.b || s.opacity !== opacity) {
              strokesChanged = true;
              return Object.assign({}, s, { color: newColor, opacity: opacity });
            }
          }
          return s;
        });
        
        if (strokesChanged) {
          n.strokes = newStrokes;
          nodeModified = true;
        }
      }

      // Update fills
      if ("fills" in n && Array.isArray(n.fills) && n.fills.length > 0) {
        let fillsChanged = false;
        const newFills = n.fills.map(f => {
          if (f.type === "SOLID" && f.visible !== false) {
            // Only update if color or opacity is different
            if (f.color.r !== newColor.r || f.color.g !== newColor.g || f.color.b !== newColor.b || f.opacity !== opacity) {
              fillsChanged = true;
              return Object.assign({}, f, { color: newColor, opacity: opacity, visible: true });
            }
          }
          return f;
        });

        if (fillsChanged) {
          n.fills = newFills;
          nodeModified = true;
        }
      }

      if (nodeModified) {
        changedCount++;
      }
    }

    // After each chunk, yield to main thread and send progress
    const processedCount = Math.min(i + chunkSize, totalNodes);
    const progress = Math.round((processedCount / totalNodes) * 100);
    
    sendProgressUpdate(commandId, "set_selection_colors", "in_progress", progress, totalNodes, processedCount, `Processed ${processedCount}/${totalNodes} nodes...`);
    
    // Tiny delay to breathe
    await giveTurn();
  }

  return {
    id: node.id,
    name: node.name,
    nodesChanged: changedCount,
    totalProcessed: totalNodes
  };
}

async function moveNode(params) {
  const { nodeId, x, y } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  if (x === undefined || y === undefined) {
    throw new Error("Missing x or y parameters");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (!("x" in node) || !("y" in node)) {
    throw new Error(`Node does not support position: ${nodeId}`);
  }

  node.x = x;
  node.y = y;

  return {
    id: node.id,
    name: node.name,
    x: node.x,
    y: node.y,
  };
}

async function resizeNode(params) {
  const { nodeId, width, height } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  if (width === undefined || height === undefined) {
    throw new Error("Missing width or height parameters");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  const isSection = node.type === "SECTION";
  if (!((isSection ? "resizeWithoutConstraints" : "resize") in node)) {
    throw new Error(`Node does not support resizing: ${nodeId}`);
  }

  if (isSection) node.resizeWithoutConstraints(width, height);
  else node.resize(width, height);

  return {
    id: node.id,
    name: node.name,
    width: node.width,
    height: node.height,
  };
}

async function deleteNode(params) {
  const { nodeId } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  // Save node info before deleting
  const nodeInfo = {
    id: node.id,
    name: node.name,
    type: node.type,
  };

  // Remember the ids first (the children cannot be read once removed); forget them if the removal fails.
  const removedNow = rememberRemoved(node);
  try {
    node.remove();
  } catch (error) {
    forgetRemoved(removedNow);
    throw error;
  }

  return nodeInfo;
}

const STYLE_EFFECTS_LIMIT = 100;

async function getStyles(params) {
  const wanted = params && params.effectStyleIds;
  const styles = {
    colors: await figma.getLocalPaintStylesAsync(),
    texts: await figma.getLocalTextStylesAsync(),
    effects: await figma.getLocalEffectStylesAsync(),
    grids: await figma.getLocalGridStylesAsync(),
  };
  const cache = { variables: {}, collections: {} };
  const annotate = async (value) =>
    figma.variables ? await annotateVariableAliases(value, cache) : value;

  const colors = [];
  for (const style of styles.colors) {
    colors.push({
      id: style.id,
      name: style.name,
      key: style.key,
      paint: await annotate(style.paints[0]),
    });
  }

  const texts = [];
  for (const style of styles.texts) {
    const bound = style.boundVariables || {};
    texts.push({
      id: style.id,
      name: style.name,
      key: style.key,
      description: style.description || "",
      fontSize: style.fontSize,
      fontName: style.fontName,
      lineHeight: style.lineHeight,
      letterSpacing: style.letterSpacing,
      paragraphSpacing: style.paragraphSpacing,
      paragraphIndent: style.paragraphIndent,
      textCase: style.textCase,
      textDecoration: style.textDecoration,
      boundVariables: Object.keys(bound).length > 0 ? await annotate(bound) : {},
    });
  }

  const effects = [];
  let detailed = 0;
  let omitted = 0;
  for (const style of styles.effects) {
    const item = { id: style.id, name: style.name, key: style.key };
    if (!wanted || wanted.indexOf(style.id) !== -1) {
      if (detailed < STYLE_EFFECTS_LIMIT) {
        item.effects = await annotate(style.effects);
        detailed++;
      } else {
        omitted++;
      }
    }
    effects.push(item);
  }

  const result = {
    colors: colors,
    texts: texts,
    effects: effects,
    grids: styles.grids.map((style) => ({
      id: style.id,
      name: style.name,
      key: style.key,
    })),
  };
  const notFound = (wanted || []).filter(function (id) {
    return !styles.effects.some(function (style) { return style.id === id; });
  });
  if (notFound.length > 0) result.effectStyleIdsNotFound = notFound;
  if (omitted > 0) {
    result.truncated = true;
    result.truncatedReason = `effects of ${omitted} effect styles omitted (limit ${STYLE_EFFECTS_LIMIT}); pass their ids in effectStyleIds`;
  }
  return result;
}

async function getLocalComponents() {
  await figma.loadAllPagesAsync();

  const components = figma.root.findAllWithCriteria({
    types: ["COMPONENT"],
  });

  return {
    count: components.length,
    components: components.map((component) => ({
      id: component.id,
      name: component.name,
      key: "key" in component ? component.key : null,
    })),
  };
}

// async function getTeamComponents() {
//   try {
//     const teamComponents =
//       await figma.teamLibrary.getAvailableComponentsAsync();

//     return {
//       count: teamComponents.length,
//       components: teamComponents.map((component) => ({
//         key: component.key,
//         name: component.name,
//         description: component.description,
//         libraryName: component.libraryName,
//       })),
//     };
//   } catch (error) {
//     throw new Error(`Error getting team components: ${error.message}`);
//   }
// }

async function createComponentInstance(params) {
  const { componentKey, x = 0, y = 0, parentId } = params || {};

  if (!componentKey) {
    throw new Error("Missing componentKey parameter");
  }

  try {
    console.log(`Looking for component with key: ${componentKey}...`);

    let component = null;

    // Try to find the component locally first (faster than import)
    try {
      // First check current page (fastest)
      const currentPageComponents = figma.currentPage.findAllWithCriteria({
        types: ["COMPONENT"]
      });
      component = currentPageComponents.find(c => c.key === componentKey);

      if (!component) {
        // Load all pages and search entire document
        console.log(`Not on current page, searching all pages...`);
        await figma.loadAllPagesAsync();
        const allComponents = figma.root.findAllWithCriteria({
          types: ["COMPONENT"]
        });
        component = allComponents.find(c => c.key === componentKey);
      }

      if (component) {
        console.log(`Found component locally: ${component.name}`);
      }
    } catch (findError) {
      console.log(`Error searching locally: ${findError.message}`);
    }

    // If not found locally, try importing (for remote/team library components)
    if (!component) {
      console.log(`Component not found locally, trying import...`);

      const importPromise = figma.importComponentByKeyAsync(componentKey);

      component = await failAfter(10000, "Timeout while importing component (10s). The component may be in a team library you don't have access to.", importPromise);
    }

    console.log(`Component ready, creating instance...`);

    // Create instance and set properties in a separate try block to handle errors specifically from this step
    try {
      const instance = component.createInstance();
      instance.x = x;
      instance.y = y;

      // Add to parent (explicit parentId or currentPage fallback)
      if (parentId) {
        const parentNode = await getNodeByIdSafe(parentId);
        if (!parentNode) {
          throw new Error(`Parent node not found with ID: ${parentId}`);
        }
        if (!("appendChild" in parentNode)) {
          throw new Error(`Parent node does not support children: ${parentId}`);
        }
        parentNode.appendChild(instance);
      } else {
        figma.currentPage.appendChild(instance);
      }

      console.log(`Component instance created and added to ${parentId ? 'parent ' + parentId : 'page'} successfully`);

      return {
        id: instance.id,
        name: instance.name,
        x: instance.x,
        y: instance.y,
        width: instance.width,
        height: instance.height,
        componentId: instance.componentId,
      };
    } catch (instanceError) {
      console.error(`Error creating component instance: ${instanceError.message}`);
      throw new Error(`Error creating component instance: ${instanceError.message}`);
    }
  } catch (error) {
    console.error(`Detailed error creating component instance: ${error.message || "Unknown error"}`);
    console.error(`Stack trace: ${error.stack || "Not available"}`);

    // Provide more helpful error messages for common failure scenarios
    if (error.message.includes("timeout") || error.message.includes("Timeout")) {
      throw new Error(`The component import timed out after 10 seconds. This usually happens with complex remote components or network issues. Try again later or use a simpler component.`);
    } else if (error.message.includes("not found") || error.message.includes("Not found")) {
      throw new Error(`Component with key "${componentKey}" not found. Make sure the component exists and is accessible in your document or team libraries.`);
    } else if (error.message.includes("permission") || error.message.includes("Permission")) {
      throw new Error(`You don't have permission to use this component. Make sure you have access to the team library containing this component.`);
    } else {
      throw new Error(`Error creating component instance: ${error.message}`);
    }
  }
}

async function exportNodeAsImage(params) {
  const { nodeId, scale = 1, format = "PNG" } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  console.log(`[exportNodeAsImage] Starting export for node ${nodeId}, scale: ${scale}, format: ${format}`);
  const startTime = Date.now();

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  console.log(`[exportNodeAsImage] Node found: ${node.name}, type: ${node.type}, size: ${node.width}x${node.height}`);

  if (!("exportAsync" in node)) {
    throw new Error(`Node does not support exporting: ${nodeId}`);
  }

  try {
    const settings = {
      format: format,
      constraint: { type: "SCALE", value: scale },
    };



    const exportPromise = node.exportAsync(settings);

    const bytes = await failAfter(60000, `Export timed out after 60s for node ${nodeId} (${node.name}, ${node.width}x${node.height})`, exportPromise);

    console.log(`[exportNodeAsImage] Export completed in ${Date.now() - startTime}ms, bytes: ${bytes.length}`);

    let mimeType;
    switch (format) {
      case "PNG":
        mimeType = "image/png";
        break;
      case "JPG":
        mimeType = "image/jpeg";
        break;
      case "SVG":
        mimeType = "image/svg+xml";
        break;
      case "PDF":
        mimeType = "application/pdf";
        break;
      default:
        mimeType = "application/octet-stream";
    }

    // Proper way to convert Uint8Array to base64
    const base64 = customBase64Encode(bytes);
    // const imageData = `data:${mimeType};base64,${base64}`;

    return {
      nodeId,
      format,
      scale,
      mimeType,
      imageData: base64,
    };
  } catch (error) {
    throw new Error(`Error exporting node as image: ${error.message}`);
  }
}
function customBase64Encode(bytes) {
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let base64 = "";

  const byteLength = bytes.byteLength;
  const byteRemainder = byteLength % 3;
  const mainLength = byteLength - byteRemainder;

  let a, b, c, d;
  let chunk;

  // Main loop deals with bytes in chunks of 3
  for (let i = 0; i < mainLength; i = i + 3) {
    // Combine the three bytes into a single integer
    chunk = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];

    // Use bitmasks to extract 6-bit segments from the triplet
    a = (chunk & 16515072) >> 18; // 16515072 = (2^6 - 1) << 18
    b = (chunk & 258048) >> 12; // 258048 = (2^6 - 1) << 12
    c = (chunk & 4032) >> 6; // 4032 = (2^6 - 1) << 6
    d = chunk & 63; // 63 = 2^6 - 1

    // Convert the raw binary segments to the appropriate ASCII encoding
    base64 += chars[a] + chars[b] + chars[c] + chars[d];
  }

  // Deal with the remaining bytes and padding
  if (byteRemainder === 1) {
    chunk = bytes[mainLength];

    a = (chunk & 252) >> 2; // 252 = (2^6 - 1) << 2

    // Set the 4 least significant bits to zero
    b = (chunk & 3) << 4; // 3 = 2^2 - 1

    base64 += chars[a] + chars[b] + "==";
  } else if (byteRemainder === 2) {
    chunk = (bytes[mainLength] << 8) | bytes[mainLength + 1];

    a = (chunk & 64512) >> 10; // 64512 = (2^6 - 1) << 10
    b = (chunk & 1008) >> 4; // 1008 = (2^6 - 1) << 4

    // Set the 2 least significant bits to zero
    c = (chunk & 15) << 2; // 15 = 2^4 - 1

    base64 += chars[a] + chars[b] + chars[c] + "=";
  }

  return base64;
}

// Decode base64 string to Uint8Array (mirror of customBase64Encode)
function customBase64Decode(base64) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const lookup = new Uint8Array(256);
  for (let i = 0; i < chars.length; i++) {
    lookup[chars.charCodeAt(i)] = i;
  }

  // Remove padding and calculate output length
  let padding = 0;
  if (base64.length > 0 && base64[base64.length - 1] === "=") padding++;
  if (base64.length > 1 && base64[base64.length - 2] === "=") padding++;
  const byteLength = (base64.length * 3) / 4 - padding;
  const bytes = new Uint8Array(byteLength);

  let p = 0;
  for (let i = 0; i < base64.length; i += 4) {
    const a = lookup[base64.charCodeAt(i)];
    const b = lookup[base64.charCodeAt(i + 1)];
    const c = lookup[base64.charCodeAt(i + 2)];
    const d = lookup[base64.charCodeAt(i + 3)];

    bytes[p++] = (a << 2) | (b >> 4);
    if (p < byteLength) bytes[p++] = ((b & 15) << 4) | (c >> 2);
    if (p < byteLength) bytes[p++] = ((c & 3) << 6) | d;
  }

  return bytes;
}

async function setCornerRadius(params) {
  const { nodeId, radius, corners } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  if (radius === undefined) {
    throw new Error("Missing radius parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  // Check if node supports corner radius
  if (!("cornerRadius" in node)) {
    throw new Error(`Node does not support corner radius: ${nodeId}`);
  }

  // If corners array is provided, set individual corner radii
  if (corners && Array.isArray(corners) && corners.length === 4) {
    if ("topLeftRadius" in node) {
      // Node supports individual corner radii
      if (corners[0]) node.topLeftRadius = radius;
      if (corners[1]) node.topRightRadius = radius;
      if (corners[2]) node.bottomRightRadius = radius;
      if (corners[3]) node.bottomLeftRadius = radius;
    } else {
      // Node only supports uniform corner radius
      node.cornerRadius = radius;
    }
  } else {
    // Set uniform corner radius
    node.cornerRadius = radius;
  }

  return {
    id: node.id,
    name: node.name,
    cornerRadius: "cornerRadius" in node ? unmix(node.cornerRadius) : undefined,
    topLeftRadius: "topLeftRadius" in node ? node.topLeftRadius : undefined,
    topRightRadius: "topRightRadius" in node ? node.topRightRadius : undefined,
    bottomRightRadius:
      "bottomRightRadius" in node ? node.bottomRightRadius : undefined,
    bottomLeftRadius:
      "bottomLeftRadius" in node ? node.bottomLeftRadius : undefined,
  };
}

async function setTextContent(params) {
  const { nodeId, text } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  if (text === undefined) {
    throw new Error("Missing text parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (node.type !== "TEXT") {
    throw new Error(`Node is not a text node: ${nodeId}`);
  }

  try {
    await loadFont(node.fontName);

    if ((await setCharacters(node, text)) === false) {
      throw new Error("NOT_APPLIED: Figma rejected the new characters");
    }

    return {
      id: node.id,
      name: node.name,
      characters: node.characters,
      fontName: node.fontName,
    };
  } catch (error) {
    throw new Error(`Error setting text content: ${errorText(error)}`);
  }
}

// Initialize settings on load
(async function initializePlugin() {
  try {
    const savedSettings = await figma.clientStorage.getAsync("settings");
    if (savedSettings) {
      if (savedSettings.serverPort) {
        state.serverPort = savedSettings.serverPort;
      }
    }

    // Send initial settings to UI
    figma.ui.postMessage({
      type: "init-settings",
      settings: {
        serverPort: state.serverPort,
      },
    });
  } catch (error) {
    console.error("Error loading settings:", error);
  }
})();

function uniqBy(arr, predicate) {
  const cb = typeof predicate === "function" ? predicate : (o) => o[predicate];
  return [
    ...arr
      .reduce((map, item) => {
        const key = item === null || item === undefined ? item : cb(item);

        map.has(key) || map.set(key, item);

        return map;
      }, new Map())
      .values(),
  ];
}
const setCharacters = async (node, characters, options) => {
  const fallbackFont = (options && options.fallbackFont) || {
    family: "Inter",
    style: "Regular",
  };
  try {
    if (node.fontName === figma.mixed) {
      if (options && options.smartStrategy === "prevail") {
        const fontHashTree = {};
        for (let i = 1; i < node.characters.length; i++) {
          const charFont = node.getRangeFontName(i - 1, i);
          const key = `${charFont.family}::${charFont.style}`;
          fontHashTree[key] = fontHashTree[key] ? fontHashTree[key] + 1 : 1;
        }
        const prevailedTreeItem = Object.entries(fontHashTree).sort(
          (a, b) => b[1] - a[1]
        )[0];
        const [family, style] = prevailedTreeItem[0].split("::");
        const prevailedFont = {
          family,
          style,
        };
        await loadFont(prevailedFont);
        node.fontName = prevailedFont;
      } else if (options && options.smartStrategy === "strict") {
        return setCharactersWithStrictMatchFont(node, characters, fallbackFont);
      } else if (options && options.smartStrategy === "experimental") {
        return setCharactersWithSmartMatchFont(node, characters, fallbackFont);
      } else {
        const firstCharFont = node.getRangeFontName(0, 1);
        await loadFont(firstCharFont);
        node.fontName = firstCharFont;
      }
    } else {
      await loadFont({
        family: node.fontName.family,
        style: node.fontName.style,
      });
    }
  } catch (err) {
    console.warn(
      `Failed to load "${node.fontName["family"]} ${node.fontName["style"]}" font and replaced with fallback "${fallbackFont.family} ${fallbackFont.style}"`,
      err
    );
    await loadFont(fallbackFont);
    node.fontName = fallbackFont;
  }
  try {
    node.characters = characters;
    return true;
  } catch (err) {
    console.warn(`Failed to set characters. Skipped.`, err);
    return false;
  }
};

const setCharactersWithStrictMatchFont = async (
  node,
  characters,
  fallbackFont
) => {
  const fontHashTree = {};
  for (let i = 1; i < node.characters.length; i++) {
    const startIdx = i - 1;
    const startCharFont = node.getRangeFontName(startIdx, i);
    const startCharFontVal = `${startCharFont.family}::${startCharFont.style}`;
    while (i < node.characters.length) {
      i++;
      const charFont = node.getRangeFontName(i - 1, i);
      if (startCharFontVal !== `${charFont.family}::${charFont.style}`) {
        break;
      }
    }
    fontHashTree[`${startIdx}_${i}`] = startCharFontVal;
  }
  await loadFont(fallbackFont);
  node.fontName = fallbackFont;
  node.characters = characters;
  console.log(fontHashTree);
  await Promise.all(
    Object.keys(fontHashTree).map(async (range) => {
      console.log(range, fontHashTree[range]);
      const [start, end] = range.split("_");
      const [family, style] = fontHashTree[range].split("::");
      const matchedFont = {
        family,
        style,
      };
      await loadFont(matchedFont);
      return node.setRangeFontName(Number(start), Number(end), matchedFont);
    })
  );
  return true;
};

const getDelimiterPos = (str, delimiter, startIdx = 0, endIdx = str.length) => {
  const indices = [];
  let temp = startIdx;
  for (let i = 0; i < endIdx; i++) {
    if (
      str[i] === delimiter &&
      i + startIdx !== endIdx &&
      temp !== i + startIdx
    ) {
      indices.push([temp, i + startIdx]);
      temp = i + startIdx + 1;
    }
  }
  temp !== endIdx && indices.push([temp, endIdx]);
  return indices.filter(Boolean);
};

const buildLinearOrder = (node) => {
  const fontTree = [];
  const newLinesPos = getDelimiterPos(node.characters, "\n");
  newLinesPos.forEach(([newLinesRangeStart, newLinesRangeEnd], n) => {
    const newLinesRangeFont = node.getRangeFontName(
      newLinesRangeStart,
      newLinesRangeEnd
    );
    if (newLinesRangeFont === figma.mixed) {
      const spacesPos = getDelimiterPos(
        node.characters,
        " ",
        newLinesRangeStart,
        newLinesRangeEnd
      );
      spacesPos.forEach(([spacesRangeStart, spacesRangeEnd], s) => {
        const spacesRangeFont = node.getRangeFontName(
          spacesRangeStart,
          spacesRangeEnd
        );
        if (spacesRangeFont === figma.mixed) {
          const spacesRangeFont = node.getRangeFontName(
            spacesRangeStart,
            spacesRangeStart[0]
          );
          fontTree.push({
            start: spacesRangeStart,
            delimiter: " ",
            family: spacesRangeFont.family,
            style: spacesRangeFont.style,
          });
        } else {
          fontTree.push({
            start: spacesRangeStart,
            delimiter: " ",
            family: spacesRangeFont.family,
            style: spacesRangeFont.style,
          });
        }
      });
    } else {
      fontTree.push({
        start: newLinesRangeStart,
        delimiter: "\n",
        family: newLinesRangeFont.family,
        style: newLinesRangeFont.style,
      });
    }
  });
  return fontTree
    .sort((a, b) => +a.start - +b.start)
    .map(({ family, style, delimiter }) => ({ family, style, delimiter }));
};

const setCharactersWithSmartMatchFont = async (
  node,
  characters,
  fallbackFont
) => {
  const rangeTree = buildLinearOrder(node);
  const fontsToLoad = uniqBy(
    rangeTree,
    ({ family, style }) => `${family}::${style}`
  ).map(({ family, style }) => ({
    family,
    style,
  }));

  await Promise.all([...fontsToLoad, fallbackFont].map(loadFont));

  node.fontName = fallbackFont;
  node.characters = characters;

  let prevPos = 0;
  rangeTree.forEach(({ family, style, delimiter }) => {
    if (prevPos < node.characters.length) {
      const delimeterPos = node.characters.indexOf(delimiter, prevPos);
      const endPos =
        delimeterPos > prevPos ? delimeterPos : node.characters.length;
      const matchedFont = {
        family,
        style,
      };
      node.setRangeFontName(prevPos, endPos, matchedFont);
      prevPos = endPos + 1;
    }
  });
  return true;
};

// Add the cloneNode function implementation
async function cloneNode(params) {
  const { nodeId, x, y, parentId } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  // Clone the node
  const clone = node.clone();

  // If x and y are provided, move the clone to that position
  if (x !== undefined && y !== undefined) {
    if (!("x" in clone) || !("y" in clone)) {
      throw new Error(`Cloned node does not support position: ${nodeId}`);
    }
    clone.x = x;
    clone.y = y;
  }

  // Add the clone to the target parent, or fall back to the original node's parent
  if (parentId) {
    const parentNode = await getNodeByIdSafe(parentId);
    if (!parentNode) {
      throw new Error(`Parent node not found with ID: ${parentId}`);
    }
    if (!("appendChild" in parentNode)) {
      throw new Error(`Parent node does not support children: ${parentId}`);
    }
    parentNode.appendChild(clone);
  } else if (node.parent) {
    node.parent.appendChild(clone);
  } else {
    figma.currentPage.appendChild(clone);
  }

  return {
    id: clone.id,
    name: clone.name,
    x: "x" in clone ? clone.x : undefined,
    y: "y" in clone ? clone.y : undefined,
    width: "width" in clone ? clone.width : undefined,
    height: "height" in clone ? clone.height : undefined,
  };
}

const SCAN_DEFAULT_MAX_RESULTS = 2000;

// Opt-in visual feedback (scan_text_nodes highlight:true). Temporarily edits fills and
// always restores them, even if the wait or something else throws.
async function highlightTextNode(node, ms) {
  let originalFills;
  try {
    originalFills = JSON.parse(JSON.stringify(node.fills));
  } catch (err) {
    return;
  }
  try {
    node.fills = [{ type: "SOLID", color: { r: 1, g: 0.5, b: 0 }, opacity: 0.3 }];
    await pause(ms);
  } catch (err) {
    console.error("Error highlighting text node:", err);
  } finally {
    try {
      node.fills = originalFills;
    } catch (err) {
      console.error("Error resetting fills:", err);
    }
  }
}

async function scanTextNodes(params) {
  console.log(`Starting to scan text nodes from node ID: ${params.nodeId}`);
  const { nodeId, useChunking = true, chunkSize = 10, commandId = generateCommandId() } = params || {};
  const highlight = !!(params && params.highlight);
  const maxResults = typeof (params && params.maxResults) === "number" && params.maxResults > 0 ? Math.floor(params.maxResults) : SCAN_DEFAULT_MAX_RESULTS;

  const node = await getNodeByIdSafe(nodeId);

  if (!node) {
    console.error(`Node with ID ${nodeId} not found`);
    // Send error progress update
    sendProgressUpdate(
      commandId,
      'scan_text_nodes',
      'error',
      0,
      0,
      0,
      `Node with ID ${nodeId} not found`,
      { error: `Node not found: ${nodeId}` }
    );
    throw new Error(`Node with ID ${nodeId} not found`);
  }

  // If chunking is not enabled, use the original implementation
  if (!useChunking) {
    const textNodes = [];
    try {
      // Send started progress update
      sendProgressUpdate(
        commandId,
        'scan_text_nodes',
        'started',
        0,
        1, // Not known yet how many nodes there are
        0,
        `Starting scan of node "${node.name || nodeId}" without chunking`,
        null
      );

      await findTextNodes(node, [], 0, textNodes, maxResults, highlight);
      const truncatedScan = textNodes.length >= maxResults;

      // Send completed progress update
      sendProgressUpdate(
        commandId,
        'scan_text_nodes',
        'completed',
        100,
        textNodes.length,
        textNodes.length,
        `Scan complete. Found ${textNodes.length} text nodes.`,
        { textNodes }
      );

      return guardResponseSize({
        success: true,
        message: `Scanned ${textNodes.length} text nodes.`,
        count: textNodes.length,
        truncated: truncatedScan,
        maxResults: maxResults,
        textNodes: textNodes,
        commandId
      }, "scan_text_nodes", nodeId);
    } catch (error) {
      console.error("Error scanning text nodes:", error);

      // Send error progress update
      sendProgressUpdate(
        commandId,
        'scan_text_nodes',
        'error',
        0,
        0,
        0,
        `Error scanning text nodes: ${error.message}`,
        { error: error.message }
      );

      throw new Error(`Error scanning text nodes: ${error.message}`);
    }
  }

  // Chunked implementation
  console.log(`Using chunked scanning with chunk size: ${chunkSize}`);

  // First, collect all nodes to process (without processing them yet)
  const nodesToProcess = [];

  // Send started progress update
  sendProgressUpdate(
    commandId,
    'scan_text_nodes',
    'started',
    0,
    0, // Not known yet how many nodes there are
    0,
    `Starting chunked scan of node "${node.name || nodeId}"`,
    { chunkSize }
  );

  await collectNodesToProcess(node, [], 0, nodesToProcess);

  const totalNodes = nodesToProcess.length;
  console.log(`Found ${totalNodes} total nodes to process`);

  // Calculate number of chunks needed
  const totalChunks = Math.ceil(totalNodes / chunkSize);
  console.log(`Will process in ${totalChunks} chunks`);

  // Send update after node collection
  sendProgressUpdate(
    commandId,
    'scan_text_nodes',
    'in_progress',
    5, // 5% progress for collection phase
    totalNodes,
    0,
    `Found ${totalNodes} nodes to scan. Will process in ${totalChunks} chunks.`,
    {
      totalNodes,
      totalChunks,
      chunkSize
    }
  );

  // Process nodes in chunks
  const allTextNodes = [];
  let processedNodes = 0;
  let chunksProcessed = 0;
  let scanTruncated = false;

  for (let i = 0; i < totalNodes && !scanTruncated; i += chunkSize) {
    const chunkEnd = Math.min(i + chunkSize, totalNodes);
    console.log(`Processing chunk ${chunksProcessed + 1}/${totalChunks} (nodes ${i} to ${chunkEnd - 1})`);

    // Send update before processing chunk
    sendProgressUpdate(
      commandId,
      'scan_text_nodes',
      'in_progress',
      Math.round(5 + ((chunksProcessed / totalChunks) * 90)), // 5-95% for processing
      totalNodes,
      processedNodes,
      `Processing chunk ${chunksProcessed + 1}/${totalChunks}`,
      {
        currentChunk: chunksProcessed + 1,
        totalChunks,
        textNodesFound: allTextNodes.length
      }
    );

    const chunkNodes = nodesToProcess.slice(i, chunkEnd);
    const chunkTextNodes = [];

    // Process each node in this chunk
    for (const nodeInfo of chunkNodes) {
      if (allTextNodes.length + chunkTextNodes.length >= maxResults) {
        scanTruncated = true;
        break;
      }
      if (nodeInfo.node.type === "TEXT") {
        try {
          const textNodeInfo = await processTextNode(nodeInfo.node, nodeInfo.parentPath, nodeInfo.depth, highlight);
          if (textNodeInfo) {
            chunkTextNodes.push(textNodeInfo);
          }
        } catch (error) {
          console.error(`Error processing text node: ${error.message}`);
          // Continue with other nodes
        }
      }

      // Brief delay to allow UI updates and prevent freezing
      if (highlight) await pause(5);
    }

    // Add results from this chunk
    allTextNodes.push(...chunkTextNodes);
    processedNodes += chunkNodes.length;
    chunksProcessed++;

    // Send update after processing chunk
    sendProgressUpdate(
      commandId,
      'scan_text_nodes',
      'in_progress',
      Math.round(5 + ((chunksProcessed / totalChunks) * 90)), // 5-95% for processing
      totalNodes,
      processedNodes,
      `Processed chunk ${chunksProcessed}/${totalChunks}. Found ${allTextNodes.length} text nodes so far.`,
      {
        currentChunk: chunksProcessed,
        totalChunks,
        processedNodes,
        textNodesFound: allTextNodes.length,
        chunkResult: chunkTextNodes
      }
    );

    // Small delay between chunks to prevent UI freezing
    if (i + chunkSize < totalNodes) {
      if (highlight) await pause(50);
    }
  }

  // Send completed progress update
  sendProgressUpdate(
    commandId,
    'scan_text_nodes',
    'completed',
    100,
    totalNodes,
    processedNodes,
    `Scan complete. Found ${allTextNodes.length} text nodes.`,
    {
      textNodes: allTextNodes,
      processedNodes,
      chunks: chunksProcessed
    }
  );

  return guardResponseSize({
    success: true,
    message: `Chunked scan complete. Found ${allTextNodes.length} text nodes.`,
    count: allTextNodes.length,
    truncated: scanTruncated,
    maxResults: maxResults,
    totalNodes: allTextNodes.length,
    processedNodes: processedNodes,
    chunks: chunksProcessed,
    textNodes: allTextNodes,
    commandId
  }, "scan_text_nodes", nodeId);
}

// Helper function to collect all nodes that need to be processed
async function collectNodesToProcess(node, parentPath = [], depth = 0, nodesToProcess = []) {
  // Skip invisible nodes
  if (node.visible === false) return;

  // Get the path to this node
  const nodePath = [...parentPath, node.name || `Unnamed ${node.type}`];

  // Add this node to the processing list
  nodesToProcess.push({
    node: node,
    parentPath: nodePath,
    depth: depth
  });

  // Recursively add children
  if ("children" in node) {
    for (const child of node.children) {
      await collectNodesToProcess(child, nodePath, depth + 1, nodesToProcess);
    }
  }
}

// Process a single text node
async function processTextNode(node, parentPath, depth, highlight) {
  if (node.type !== "TEXT") return null;

  try {
    // Safely extract font information
    let fontFamily = "";
    let fontStyle = "";

    if (node.fontName) {
      if (typeof node.fontName === "object") {
        if ("family" in node.fontName) fontFamily = node.fontName.family;
        if ("style" in node.fontName) fontStyle = node.fontName.style;
      }
    }

    // Create a safe representation of the text node
    const safeTextNode = {
      id: node.id,
      name: node.name || "Text",
      type: node.type,
      characters: node.characters,
      fontSize: typeof node.fontSize === "number" ? node.fontSize : 0,
      fontFamily: fontFamily,
      fontStyle: fontStyle,
      x: typeof node.x === "number" ? node.x : 0,
      y: typeof node.y === "number" ? node.y : 0,
      width: typeof node.width === "number" ? node.width : 0,
      height: typeof node.height === "number" ? node.height : 0,
      path: parentPath.join(" > "),
      depth: depth,
    };

    if (highlight) await highlightTextNode(node, 100);

    return safeTextNode;
  } catch (nodeErr) {
    console.error("Error processing text node:", nodeErr);
    return null;
  }
}

// Keep the original findTextNodes for backward compatibility
async function findTextNodes(node, parentPath = [], depth = 0, textNodes = [], maxResults = Infinity, highlight = false) {
  // Skip invisible nodes; stop once enough results are collected
  if (node.visible === false) return;
  if (textNodes.length >= maxResults) return;

  // Get the path to this node including its name
  const nodePath = [...parentPath, node.name || `Unnamed ${node.type}`];

  if (node.type === "TEXT") {
    try {
      // Safely extract font information to avoid Symbol serialization issues
      let fontFamily = "";
      let fontStyle = "";

      if (node.fontName) {
        if (typeof node.fontName === "object") {
          if ("family" in node.fontName) fontFamily = node.fontName.family;
          if ("style" in node.fontName) fontStyle = node.fontName.style;
        }
      }

      // Create a safe representation of the text node with only serializable properties
      const safeTextNode = {
        id: node.id,
        name: node.name || "Text",
        type: node.type,
        characters: node.characters,
        fontSize: typeof node.fontSize === "number" ? node.fontSize : 0,
        fontFamily: fontFamily,
        fontStyle: fontStyle,
        x: typeof node.x === "number" ? node.x : 0,
        y: typeof node.y === "number" ? node.y : 0,
        width: typeof node.width === "number" ? node.width : 0,
        height: typeof node.height === "number" ? node.height : 0,
        path: nodePath.join(" > "),
        depth: depth,
      };

      if (highlight) await highlightTextNode(node, 500);

      textNodes.push(safeTextNode);
    } catch (nodeErr) {
      console.error("Error processing text node:", nodeErr);
      // Skip this node but continue with others
    }
  }

  // Recursively process children of container nodes
  if ("children" in node) {
    for (const child of node.children) {
      if (textNodes.length >= maxResults) break;
      await findTextNodes(child, nodePath, depth + 1, textNodes, maxResults, highlight);
    }
  }
}

// Replace text in a specific node
async function setMultipleTextContents(params) {
  const { nodeId, text } = params || {};
  const commandId = params.commandId || generateCommandId();

  if (!nodeId || !text || !Array.isArray(text)) {
    const errorMsg = "Missing required parameters: nodeId and text array";

    // Send error progress update
    sendProgressUpdate(
      commandId,
      'set_multiple_text_contents',
      'error',
      0,
      0,
      0,
      errorMsg,
      { error: errorMsg }
    );

    throw new Error(errorMsg);
  }

  console.log(
    `Starting text replacement for node: ${nodeId} with ${text.length} text replacements`
  );

  // Send started progress update
  sendProgressUpdate(
    commandId,
    'set_multiple_text_contents',
    'started',
    0,
    text.length,
    0,
    `Starting text replacement for ${text.length} nodes`,
    { totalReplacements: text.length }
  );

  // Define the results array and counters
  const results = [];
  let successCount = 0;
  let failureCount = 0;

  // Split text replacements into chunks of 5
  const CHUNK_SIZE = 5;
  const chunks = [];

  for (let i = 0; i < text.length; i += CHUNK_SIZE) {
    chunks.push(text.slice(i, i + CHUNK_SIZE));
  }

  console.log(`Split ${text.length} replacements into ${chunks.length} chunks`);

  // Send chunking info update
  sendProgressUpdate(
    commandId,
    'set_multiple_text_contents',
    'in_progress',
    5, // 5% progress for planning phase
    text.length,
    0,
    `Preparing to replace text in ${text.length} nodes using ${chunks.length} chunks`,
    {
      totalReplacements: text.length,
      chunks: chunks.length,
      chunkSize: CHUNK_SIZE
    }
  );

  // Process each chunk sequentially
  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const chunk = chunks[chunkIndex];
    console.log(`Processing chunk ${chunkIndex + 1}/${chunks.length} with ${chunk.length} replacements`);

    // Send chunk processing start update
    sendProgressUpdate(
      commandId,
      'set_multiple_text_contents',
      'in_progress',
      Math.round(5 + ((chunkIndex / chunks.length) * 90)), // 5-95% for processing
      text.length,
      successCount + failureCount,
      `Processing text replacements chunk ${chunkIndex + 1}/${chunks.length}`,
      {
        currentChunk: chunkIndex + 1,
        totalChunks: chunks.length,
        successCount,
        failureCount
      }
    );

    // Process replacements within a chunk in parallel
    const chunkPromises = chunk.map(async (replacement) => {
      if (!replacement.nodeId || replacement.text === undefined) {
        console.error(`Missing nodeId or text for replacement`);
        return {
          success: false,
          nodeId: replacement.nodeId || "unknown",
          error: "Missing nodeId or text in replacement entry"
        };
      }

      try {
        console.log(`Attempting to replace text in node: ${replacement.nodeId}`);

        // Get the text node to update (just to check it exists and get original text)
        const textNode = await getNodeByIdSafe(replacement.nodeId);

        if (!textNode) {
          console.error(`Text node not found: ${replacement.nodeId}`);
          return {
            success: false,
            nodeId: replacement.nodeId,
            error: `Node not found: ${replacement.nodeId}`
          };
        }

        if (textNode.type !== "TEXT") {
          console.error(`Node is not a text node: ${replacement.nodeId} (type: ${textNode.type})`);
          return {
            success: false,
            nodeId: replacement.nodeId,
            error: `Node is not a text node: ${replacement.nodeId} (type: ${textNode.type})`
          };
        }

        // Save original text for the result
        const originalText = textNode.characters;
        console.log(`Original text: "${originalText}"`);
        console.log(`Will translate to: "${replacement.text}"`);

        // Use the existing setTextContent function to handle font loading and text setting
        await setTextContent({
          nodeId: replacement.nodeId,
          text: replacement.text
        });

        console.log(`Successfully replaced text in node: ${replacement.nodeId}`);
        return {
          success: true,
          nodeId: replacement.nodeId,
          originalText: originalText,
          translatedText: replacement.text
        };
      } catch (error) {
        console.error(`Error replacing text in node ${replacement.nodeId}: ${error.message}`);
        return {
          success: false,
          nodeId: replacement.nodeId,
          error: `Error applying replacement: ${error.message}`
        };
      }
    });

    // Wait for all replacements in this chunk to complete
    const chunkResults = await Promise.all(chunkPromises);

    // Process results for this chunk
    chunkResults.forEach(result => {
      if (result.success) {
        successCount++;
      } else {
        failureCount++;
      }
      results.push(result);
    });

    // Send chunk processing complete update with partial results
    sendProgressUpdate(
      commandId,
      'set_multiple_text_contents',
      'in_progress',
      Math.round(5 + (((chunkIndex + 1) / chunks.length) * 90)), // 5-95% for processing
      text.length,
      successCount + failureCount,
      `Completed chunk ${chunkIndex + 1}/${chunks.length}. ${successCount} successful, ${failureCount} failed so far.`,
      {
        currentChunk: chunkIndex + 1,
        totalChunks: chunks.length,
        successCount,
        failureCount,
        chunkResults: chunkResults
      }
    );

    // Add a small delay between chunks to avoid overloading Figma
    if (chunkIndex < chunks.length - 1) {
      console.log('Pausing between chunks to avoid overloading Figma...');
      await pause(1000); // 1 second delay between chunks
    }
  }

  console.log(
    `Replacement complete: ${successCount} successful, ${failureCount} failed`
  );

  // Send completed progress update
  sendProgressUpdate(
    commandId,
    'set_multiple_text_contents',
    'completed',
    100,
    text.length,
    successCount + failureCount,
    `Text replacement complete: ${successCount} successful, ${failureCount} failed`,
    {
      totalReplacements: text.length,
      replacementsApplied: successCount,
      replacementsFailed: failureCount,
      completedInChunks: chunks.length,
      results: results
    }
  );

  return {
    success: successCount > 0,
    nodeId: nodeId,
    replacementsApplied: successCount,
    replacementsFailed: failureCount,
    totalReplacements: text.length,
    results: results,
    completedInChunks: chunks.length,
    commandId
  };
}

// Function to generate simple UUIDs for command IDs
function generateCommandId() {
  return 'cmd_' + Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
}

const LAYOUT_SIZING = ["FIXED", "HUG", "FILL"];

// Apply min/max size constraints (null clears one)
function applySizeLimits(node, p) {
  for (const k of ["minWidth", "maxWidth", "minHeight", "maxHeight"]) {
    if (p[k] !== undefined) {
      if (!(k in node)) throw new Error(`Node type ${node.type} does not support ${k}`);
      node[k] = p[k];
    }
  }
}

function applyLayoutSizing(node, p) {
  for (const k of ["layoutSizingHorizontal", "layoutSizingVertical"]) {
    if (p[k] !== undefined) {
      if (!LAYOUT_SIZING.includes(p[k])) throw new Error(`Invalid ${k}: ${p[k]}. Use FIXED, HUG or FILL.`);
      try {
        node[k] = p[k];
      } catch (e) {
        throw new Error(`Cannot set ${k}=${p[k]} on ${node.type} "${node.name}": ${e.message}`);
      }
    }
  }
}

async function setAutoLayout(params) {
  const {
    nodeId,
    layoutMode,
    paddingTop,
    paddingBottom,
    paddingLeft,
    paddingRight,
    itemSpacing,
    counterAxisSpacing,
    primaryAxisAlignItems,
    counterAxisAlignItems,
    primaryAxisSizingMode,
    counterAxisSizingMode,
    layoutSizingHorizontal,
    layoutSizingVertical,
    layoutWrap,
    strokesIncludedInLayout,
    clipsContent
  } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  // Check if the node is a frame or group
  if (!("layoutMode" in node)) {
    throw new Error(`Node does not support auto layout: ${nodeId}`);
  }

  if (!layoutMode && node.layoutMode === "NONE") {
    throw new Error("Missing layoutMode parameter (node has no auto layout yet)");
  }

  if (clipsContent !== undefined) {
    if (!("clipsContent" in node)) throw new Error(`Node type ${node.type} does not support clipsContent`);
    node.clipsContent = clipsContent;
  }

  // Configure layout mode
  if (layoutMode === "NONE") {
    node.layoutMode = "NONE";
  } else {
    // Set auto layout properties
    if (layoutMode) node.layoutMode = layoutMode;

    for (const k of ["gridRowCount", "gridColumnCount", "gridRowGap", "gridColumnGap"]) {
      if (params[k] !== undefined) node[k] = params[k];
    }

    // Configure padding if provided
    if (paddingTop !== undefined) node.paddingTop = paddingTop;
    if (paddingBottom !== undefined) node.paddingBottom = paddingBottom;
    if (paddingLeft !== undefined) node.paddingLeft = paddingLeft;
    if (paddingRight !== undefined) node.paddingRight = paddingRight;

    // Configure item spacing
    if (itemSpacing !== undefined) node.itemSpacing = itemSpacing;

    // Configure alignment
    if (primaryAxisAlignItems !== undefined) {
      node.primaryAxisAlignItems = primaryAxisAlignItems;
    }

    if (counterAxisAlignItems !== undefined) {
      node.counterAxisAlignItems = counterAxisAlignItems;
    }

    // Frame's own sizing along each axis (FIXED | AUTO == hug)
    if (primaryAxisSizingMode !== undefined) node.primaryAxisSizingMode = primaryAxisSizingMode;
    if (counterAxisSizingMode !== undefined) node.counterAxisSizingMode = counterAxisSizingMode;

    // Configure wrap (must come before counterAxisSpacing)
    if (layoutWrap !== undefined) {
      node.layoutWrap = layoutWrap;
    }

    if (counterAxisSpacing !== undefined) node.counterAxisSpacing = counterAxisSpacing;

    // Configure stroke inclusion
    if (strokesIncludedInLayout !== undefined) {
      node.strokesIncludedInLayout = strokesIncludedInLayout;
    }

    // Frame sizing as child / hug (FILL requires an auto layout parent)
    applyLayoutSizing(node, { layoutSizingHorizontal, layoutSizingVertical });
    applySizeLimits(node, params);
  }

  return {
    id: node.id,
    name: node.name,
    layoutMode: node.layoutMode,
    paddingTop: node.paddingTop,
    paddingBottom: node.paddingBottom,
    paddingLeft: node.paddingLeft,
    paddingRight: node.paddingRight,
    itemSpacing: node.itemSpacing,
    counterAxisSpacing: node.counterAxisSpacing,
    primaryAxisAlignItems: node.primaryAxisAlignItems,
    counterAxisAlignItems: node.counterAxisAlignItems,
    primaryAxisSizingMode: node.primaryAxisSizingMode,
    counterAxisSizingMode: node.counterAxisSizingMode,
    layoutSizingHorizontal: node.layoutSizingHorizontal,
    layoutSizingVertical: node.layoutSizingVertical,
    layoutWrap: node.layoutWrap,
    strokesIncludedInLayout: node.strokesIncludedInLayout,
    clipsContent: "clipsContent" in node ? node.clipsContent : undefined
  };
}

// Sizing/positioning of a node as a child of an auto layout frame
async function setChildLayout(params) {
  const p = params || {};
  if (!p.nodeId) throw new Error("Missing nodeId parameter");
  const node = await getNodeByIdSafe(p.nodeId);
  if (!node) throw new Error(`Node not found with ID: ${p.nodeId}`);

  const parent = node.parent;
  const inAutoLayout = parent && "layoutMode" in parent && parent.layoutMode !== "NONE";

  const needsAutoParent =
    p.layoutGrow !== undefined || p.layoutAlign !== undefined ||
    p.layoutPositioning !== undefined || p.layoutSizingHorizontal === "FILL" ||
    p.layoutSizingVertical === "FILL";
  if (needsAutoParent && !inAutoLayout) {
    throw new Error(
      `Node "${node.name}" is not inside an auto layout frame; layoutGrow/layoutAlign/layoutPositioning and FILL sizing need an auto layout parent`
    );
  }

  // Positioning first: an ABSOLUTE child ignores sizing/grow semantics
  if (p.layoutPositioning !== undefined) {
    if (p.layoutPositioning !== "AUTO" && p.layoutPositioning !== "ABSOLUTE") {
      throw new Error(`Invalid layoutPositioning: ${p.layoutPositioning}. Use AUTO or ABSOLUTE.`);
    }
    node.layoutPositioning = p.layoutPositioning;
  }
  applyLayoutSizing(node, p);
  if (p.layoutGrow !== undefined) node.layoutGrow = p.layoutGrow;
  if (p.layoutAlign !== undefined) node.layoutAlign = p.layoutAlign;
  applySizeLimits(node, p);

  const result = { id: node.id, name: node.name };
  for (const k of [
    "layoutSizingHorizontal", "layoutSizingVertical", "layoutGrow", "layoutAlign",
    "layoutPositioning", "minWidth", "maxWidth", "minHeight", "maxHeight"
  ]) {
    if (k in node) result[k] = node[k];
  }
  return result;
}

// Dash pattern, per-side stroke weights and alignment (colour stays in set_stroke_color)
async function setStrokeStyle(params) {
  const p = params || {};
  if (!p.nodeId) throw new Error("Missing nodeId parameter");
  const node = await getNodeByIdSafe(p.nodeId);
  if (!node) throw new Error(`Node not found with ID: ${p.nodeId}`);
  if (!("strokes" in node)) throw new Error(`Node does not support strokes: ${p.nodeId}`);

  if (p.dashPattern !== undefined) {
    if (!Array.isArray(p.dashPattern) || p.dashPattern.some((n) => typeof n !== "number" || n < 0)) {
      throw new Error("dashPattern must be an array of non-negative numbers ([] for solid)");
    }
    node.dashPattern = p.dashPattern;
  }
  if (p.strokeWeight !== undefined) node.strokeWeight = p.strokeWeight;
  for (const k of ["strokeTopWeight", "strokeBottomWeight", "strokeLeftWeight", "strokeRightWeight"]) {
    if (p[k] !== undefined) {
      if (!(k in node)) throw new Error(`Node type ${node.type} does not support ${k}`);
      node[k] = p[k];
    }
  }
  if (p.strokeAlign !== undefined) node.strokeAlign = p.strokeAlign;
  if (p.strokeCap !== undefined) node.strokeCap = p.strokeCap;
  if (p.strokeJoin !== undefined) node.strokeJoin = p.strokeJoin;

  const result = { id: node.id, name: node.name };
  for (const k of [
    "dashPattern", "strokeWeight", "strokeTopWeight", "strokeBottomWeight",
    "strokeLeftWeight", "strokeRightWeight", "strokeAlign", "strokeCap", "strokeJoin"
  ]) {
    if (k in node) result[k] = unmix(node[k]);
  }
  return result;
}

// Nuevas funciones para propiedades de texto

async function setTextProperties(params) {
  const { nodeId, textTruncation, maxLines, ranges, textAutoResize } = params || {};
  if (!nodeId) throw new Error("Missing nodeId parameter");
  if (textTruncation === undefined && maxLines === undefined && textAutoResize === undefined && !(ranges && ranges.length)) {
    throw new Error("Nothing to set: pass textAutoResize, textTruncation, maxLines or ranges");
  }
  if (textAutoResize !== undefined && ["WIDTH_AND_HEIGHT", "HEIGHT", "NONE", "TRUNCATE"].indexOf(textAutoResize) === -1) {
    throw new Error("Invalid textAutoResize: use WIDTH_AND_HEIGHT, HEIGHT, NONE or TRUNCATE");
  }
  const node = await getNodeByIdSafe(nodeId);
  if (!node) throw new Error(`Node not found with ID: ${nodeId}`);
  if (node.type !== "TEXT") throw new Error(`Node is not a text node: ${nodeId}`);
  if (maxLines !== undefined && maxLines !== null && textTruncation === "DISABLED") {
    throw new Error("maxLines needs textTruncation ENDING");
  }

  const length = node.characters.length;
  const ordered = (ranges || []).slice().sort(function (a, b) { return a.start - b.start; });
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i].start < ordered[i - 1].end) {
      throw new Error(`Ranges overlap: ${ordered[i - 1].start}-${ordered[i - 1].end} and ${ordered[i].start}-${ordered[i].end}`);
    }
  }
  const paints = [];
  const rangeVariableIds = [];
  for (const range of ranges || []) {
    if (!(range.start >= 0 && range.end > range.start && range.end <= length)) {
      throw new Error(`Invalid range ${range.start}-${range.end}: the text has ${length} characters`);
    }
    if (!range.color && !range.variableId) throw new Error("Each range needs color or variableId");
    let paint = range.color ? safePaint(range.color) : { type: "SOLID", color: { r: 0, g: 0, b: 0 } };
    if (!paint) throw new Error("Invalid color in range");
    if (range.variableId) {
      assertVariablesApi();
      const variable = await resolveVariableRef(range.variableId);
      if (variable.resolvedType !== "COLOR") throw new Error(`Variable "${variable.name}" is not a COLOR`);
      paint = figma.variables.setBoundVariableForPaint(paint, "color", variable);
      rangeVariableIds[paints.length] = variable.id;
    }
    paints.push({ start: range.start, end: range.end, paint });
  }

  if (length > 0) {
    for (const font of node.getRangeAllFontNames(0, length)) {
      await loadFont(font);
    }
  } else {
    await loadFont(node.fontName);
  }

  if (textAutoResize !== undefined) node.textAutoResize = textAutoResize;
  if (textTruncation !== undefined) node.textTruncation = textTruncation;
  if (maxLines !== undefined) {
    if (maxLines !== null && textTruncation === undefined) node.textTruncation = "ENDING";
    node.maxLines = maxLines;
  }
  for (const item of paints) {
    node.setRangeFills(item.start, item.end, [item.paint]);
  }

  return {
    id: node.id,
    name: node.name,
    textTruncation: node.textTruncation,
    maxLines: node.maxLines,
    textAutoResize: node.textAutoResize,
    ranges: paints.length,
    rangeVariableIds: rangeVariableIds
  };
}

async function setFontName(params) {
  const { nodeId, family, style } = params || {};
  if (!nodeId || !family) {
    throw new Error("Missing nodeId or font family");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (node.type !== "TEXT") {
    throw new Error(`Node is not a text node: ${nodeId}`);
  }

  try {
    await loadFont({ family, style: style || "Regular" });
    node.fontName = { family, style: style || "Regular" };
    return {
      id: node.id,
      name: node.name,
      fontName: node.fontName
    };
  } catch (error) {
    throw new Error(`Error setting font name: ${error.message}`);
  }
}

async function setFontSize(params) {
  const { nodeId, fontSize } = params || {};
  if (!nodeId || fontSize === undefined) {
    throw new Error("Missing nodeId or fontSize");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (node.type !== "TEXT") {
    throw new Error(`Node is not a text node: ${nodeId}`);
  }

  try {
    await loadFont(node.fontName);
    node.fontSize = fontSize;
    return {
      id: node.id,
      name: node.name,
      fontSize: unmix(node.fontSize)
    };
  } catch (error) {
    throw new Error(`Error setting font size: ${error.message}`);
  }
}

async function setFontWeight(params) {
  const { nodeId, weight } = params || {};
  if (!nodeId || weight === undefined) {
    throw new Error("Missing nodeId or weight");
  }

  // Map weight to font style
  const getFontStyle = (weight) => {
    switch (weight) {
      case 100: return "Thin";
      case 200: return "Extra Light";
      case 300: return "Light";
      case 400: return "Regular";
      case 500: return "Medium";
      case 600: return "Semi Bold";
      case 700: return "Bold";
      case 800: return "Extra Bold";
      case 900: return "Black";
      default: return "Regular";
    }
  };

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (node.type !== "TEXT") {
    throw new Error(`Node is not a text node: ${nodeId}`);
  }

  try {
    const family = node.fontName.family;
    const style = getFontStyle(weight);
    await loadFont({ family, style });
    node.fontName = { family, style };
    return {
      id: node.id,
      name: node.name,
      fontName: node.fontName,
      weight: weight
    };
  } catch (error) {
    throw new Error(`Error setting font weight: ${error.message}`);
  }
}

async function setLetterSpacing(params) {
  const { nodeId, letterSpacing, unit = "PIXELS" } = params || {};
  if (!nodeId || letterSpacing === undefined) {
    throw new Error("Missing nodeId or letterSpacing");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (node.type !== "TEXT") {
    throw new Error(`Node is not a text node: ${nodeId}`);
  }

  try {
    await loadFont(node.fontName);
    node.letterSpacing = { value: letterSpacing, unit };
    return {
      id: node.id,
      name: node.name,
      letterSpacing: node.letterSpacing
    };
  } catch (error) {
    throw new Error(`Error setting letter spacing: ${error.message}`);
  }
}

async function setLineHeight(params) {
  const { nodeId, lineHeight, unit = "PIXELS" } = params || {};
  if (!nodeId || lineHeight === undefined) {
    throw new Error("Missing nodeId or lineHeight");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (node.type !== "TEXT") {
    throw new Error(`Node is not a text node: ${nodeId}`);
  }

  try {
    await loadFont(node.fontName);
    node.lineHeight = { value: lineHeight, unit };
    return {
      id: node.id,
      name: node.name,
      lineHeight: node.lineHeight
    };
  } catch (error) {
    throw new Error(`Error setting line height: ${error.message}`);
  }
}

async function setParagraphSpacing(params) {
  const { nodeId, paragraphSpacing } = params || {};
  if (!nodeId || paragraphSpacing === undefined) {
    throw new Error("Missing nodeId or paragraphSpacing");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (node.type !== "TEXT") {
    throw new Error(`Node is not a text node: ${nodeId}`);
  }

  try {
    await loadFont(node.fontName);
    node.paragraphSpacing = paragraphSpacing;
    return {
      id: node.id,
      name: node.name,
      paragraphSpacing: node.paragraphSpacing
    };
  } catch (error) {
    throw new Error(`Error setting paragraph spacing: ${error.message}`);
  }
}

async function setTextCase(params) {
  const { nodeId, textCase } = params || {};
  if (!nodeId || textCase === undefined) {
    throw new Error("Missing nodeId or textCase");
  }

  // Valid textCase values: "ORIGINAL", "UPPER", "LOWER", "TITLE"
  if (!["ORIGINAL", "UPPER", "LOWER", "TITLE"].includes(textCase)) {
    throw new Error("Invalid textCase value. Must be one of: ORIGINAL, UPPER, LOWER, TITLE");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (node.type !== "TEXT") {
    throw new Error(`Node is not a text node: ${nodeId}`);
  }

  try {
    await loadFont(node.fontName);
    node.textCase = textCase;
    return {
      id: node.id,
      name: node.name,
      textCase: node.textCase
    };
  } catch (error) {
    throw new Error(`Error setting text case: ${error.message}`);
  }
}

async function setTextDecoration(params) {
  const { nodeId, textDecoration } = params || {};
  if (!nodeId || textDecoration === undefined) {
    throw new Error("Missing nodeId or textDecoration");
  }

  // Valid textDecoration values: "NONE", "UNDERLINE", "STRIKETHROUGH"
  if (!["NONE", "UNDERLINE", "STRIKETHROUGH"].includes(textDecoration)) {
    throw new Error("Invalid textDecoration value. Must be one of: NONE, UNDERLINE, STRIKETHROUGH");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (node.type !== "TEXT") {
    throw new Error(`Node is not a text node: ${nodeId}`);
  }

  try {
    await loadFont(node.fontName);
    node.textDecoration = textDecoration;
    return {
      id: node.id,
      name: node.name,
      textDecoration: node.textDecoration
    };
  } catch (error) {
    throw new Error(`Error setting text decoration: ${error.message}`);
  }
}

async function setTextAlign(params) {
  const { nodeId, textAlignHorizontal, textAlignVertical } = params || {};
  if (!nodeId) {
    throw new Error("Missing nodeId");
  }

  const validHorizontal = ["LEFT", "CENTER", "RIGHT", "JUSTIFIED"];
  const validVertical = ["TOP", "CENTER", "BOTTOM"];

  if (textAlignHorizontal && !validHorizontal.includes(textAlignHorizontal)) {
    throw new Error("Invalid textAlignHorizontal value. Must be one of: LEFT, CENTER, RIGHT, JUSTIFIED");
  }

  if (textAlignVertical && !validVertical.includes(textAlignVertical)) {
    throw new Error("Invalid textAlignVertical value. Must be one of: TOP, CENTER, BOTTOM");
  }

  if (!textAlignHorizontal && !textAlignVertical) {
    throw new Error("Must provide textAlignHorizontal or textAlignVertical");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (node.type !== "TEXT") {
    throw new Error(`Node is not a text node: ${nodeId}`);
  }

  try {
    await loadFont(node.fontName);
    if (textAlignHorizontal) {
      node.textAlignHorizontal = textAlignHorizontal;
    }
    if (textAlignVertical) {
      node.textAlignVertical = textAlignVertical;
    }
    return {
      id: node.id,
      name: node.name,
      textAlignHorizontal: node.textAlignHorizontal,
      textAlignVertical: node.textAlignVertical
    };
  } catch (error) {
    throw new Error(`Error setting text alignment: ${error.message}`);
  }
}

async function getStyledTextSegments(params) {
  const { nodeId, property } = params || {};
  if (!nodeId || !property) {
    throw new Error("Missing nodeId or property");
  }

  // Valid properties: "fillStyleId", "fontName", "fontSize", "textCase", 
  // "textDecoration", "textStyleId", "fills", "letterSpacing", "lineHeight", "fontWeight"
  const validProperties = [
    "fillStyleId", "fontName", "fontSize", "textCase",
    "textDecoration", "textStyleId", "fills", "letterSpacing",
    "lineHeight", "fontWeight"
  ];

  if (!validProperties.includes(property)) {
    throw new Error(`Invalid property. Must be one of: ${validProperties.join(", ")}`);
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (node.type !== "TEXT") {
    throw new Error(`Node is not a text node: ${nodeId}`);
  }

  try {
    const segments = node.getStyledTextSegments([property]);

    // Prepare segments data in a format safe for serialization
    const safeSegments = segments.map(segment => {
      const safeSegment = {
        characters: segment.characters,
        start: segment.start,
        end: segment.end
      };

      // Handle different property types for safe serialization
      if (property === "fontName") {
        if (segment[property] && typeof segment[property] === "object") {
          safeSegment[property] = {
            family: segment[property].family || "",
            style: segment[property].style || ""
          };
        } else {
          safeSegment[property] = { family: "", style: "" };
        }
      } else if (property === "letterSpacing" || property === "lineHeight") {
        // Handle spacing properties which have a value and unit
        if (segment[property] && typeof segment[property] === "object") {
          safeSegment[property] = {
            value: segment[property].value || 0,
            unit: segment[property].unit || "PIXELS"
          };
        } else {
          safeSegment[property] = { value: 0, unit: "PIXELS" };
        }
      } else if (property === "fills") {
        // Handle fills which can be complex
        safeSegment[property] = segment[property] ? JSON.parse(JSON.stringify(segment[property])) : [];
      } else {
        // Handle simple properties
        safeSegment[property] = segment[property];
      }

      return safeSegment;
    });

    return {
      id: node.id,
      name: node.name,
      property: property,
      segments: safeSegments
    };
  } catch (error) {
    throw new Error(`Error getting styled text segments: ${error.message}`);
  }
}

async function loadFontAsyncWrapper(params) {
  const { family, style = "Regular" } = params || {};
  if (!family) {
    throw new Error("Missing font family");
  }

  try {
    await loadFont({ family, style });
    return {
      success: true,
      family: family,
      style: style,
      message: `Successfully loaded ${family} ${style}`
    };
  } catch (error) {
    throw new Error(`Error loading font: ${error.message}`);
  }
}

async function getRemoteComponents() {
  try {
    // Check if figma.teamLibrary is available
    if (!figma.teamLibrary) {
      console.error("Error: figma.teamLibrary API is not available");
      throw new Error("The figma.teamLibrary API is not available in this context");
    }

    // Check if figma.teamLibrary.getAvailableComponentsAsync exists
    if (!figma.teamLibrary.getAvailableComponentsAsync) {
      console.error("Error: figma.teamLibrary.getAvailableComponentsAsync is not available");
      throw new Error("The getAvailableComponentsAsync method is not available");
    }

    console.log("Starting remote components retrieval...");

    // Execute the request with a manual timeout
    const fetchPromise = figma.teamLibrary.getAvailableComponentsAsync();

    const teamComponents = await failAfter(45000, "Internal timeout while retrieving remote components (45s)", fetchPromise);

    console.log(`Retrieved ${teamComponents.length} remote components`);

    return {
      success: true,
      count: teamComponents.length,
      components: teamComponents.map(component => ({
        key: component.key,
        name: component.name,
        description: component.description || "",
        libraryName: component.libraryName
      }))
    };
  } catch (error) {
    console.error(`Detailed error retrieving remote components: ${error.message || "Unknown error"}`);
    console.error(`Stack trace: ${error.stack || "Not available"}`);

    // Instead of returning an error object, throw an exception with the error message
    throw new Error(`Error retrieving remote components: ${error.message}`);
  }
}

const EFFECT_VARIABLE_TYPES = { color: "COLOR", radius: "FLOAT", spread: "FLOAT", offsetX: "FLOAT", offsetY: "FLOAT" };
const NODE_EFFECT_DEFAULTS = { radius: 5, alpha: 0.5 };
const STYLE_EFFECT_DEFAULTS = { radius: 0, alpha: 0.25 };
const RESTORED_HINT = "Figma ignored or changed the value (spread needs a rectangle, an ellipse, or a frame with a visible fill and clipsContent). Nothing was changed.";

function literalEffect(effect, defaults) {
  const visible = effect.visible !== undefined ? effect.visible : true;
  const radius = effect.radius === undefined || effect.radius === null ? defaults.radius : effect.radius;
  switch (effect.type) {
    case "DROP_SHADOW":
    case "INNER_SHADOW": {
      const color = effect.color || { r: 0, g: 0, b: 0, a: defaults.alpha };
      const shadow = {
        type: effect.type,
        color: { r: color.r, g: color.g, b: color.b, a: color.a !== undefined ? color.a : 1 },
        offset: effect.offset || { x: 0, y: 0 },
        radius: radius,
        spread: effect.spread || 0,
        visible: visible,
        blendMode: effect.blendMode || "NORMAL"
      };
      if (effect.type === "DROP_SHADOW" && effect.showShadowBehindNode !== undefined) {
        shadow.showShadowBehindNode = effect.showShadowBehindNode;
      }
      return shadow;
    }
    case "LAYER_BLUR":
    case "BACKGROUND_BLUR": {
      const blur = { type: effect.type, blurType: effect.blurType || "NORMAL", radius: radius, visible: visible };
      if (blur.blurType === "PROGRESSIVE") {
        ["startRadius", "startOffset", "endOffset"].forEach(function (key) {
          if (effect[key] === undefined) throw new Error(`A progressive ${effect.type} needs ${key}`);
          blur[key] = effect[key];
        });
      }
      return blur;
    }
    default:
      throw new Error(`Unsupported effect type: ${effect.type}`);
  }
}

function effectValue(effect, field) {
  if (field === "offsetX") return effect.offset ? effect.offset.x : undefined;
  if (field === "offsetY") return effect.offset ? effect.offset.y : undefined;
  return effect[field];
}

function replacesVariable(effect, field, id, current) {
  const value = effectValue(effect, field);
  if (value === undefined || value === null) return false;
  const holders = current.filter(function (other) {
    const alias = (other.boundVariables || {})[field];
    return alias && alias.id === id;
  });
  return holders.length > 0 && !holders.some(function (other) {
    return sameValue(value, effectValue(other, field), field);
  });
}

function requestedVariables(effect, current) {
  const refs = {};
  const echoed = effect.boundVariables || {};
  Object.keys(echoed).forEach(function (field) {
    const alias = echoed[field];
    if (alias && alias.id && !replacesVariable(effect, field, alias.id, current)) refs[field] = alias.id;
  });
  return Object.assign(refs, effect.variables || {});
}

async function unboundVariables(previous, bindings) {
  const kept = bindings.slice();
  const unbound = [];
  for (let index = 0; index < previous.length; index++) {
    const bound = previous[index].boundVariables || {};
    for (const field of Object.keys(bound)) {
      const id = bound[field].id;
      const match = kept.findIndex(function (b) { return b.field === field && b.variableId === id; });
      if (match !== -1) {
        kept.splice(match, 1);
        continue;
      }
      let variableName = null;
      try {
        const variable = await figma.variables.getVariableByIdAsync(id);
        if (variable) variableName = variable.name;
      } catch (error) {
        console.warn(`Could not read the name of variable ${id}: ${error.message}`);
      }
      unbound.push({ index: index, field: field, variableId: id, variableName: variableName });
    }
  }
  return unbound;
}

function keepLooseValues(bound, literal, boundFields) {
  const result = Object.assign({}, bound);
  for (const key of Object.keys(literal)) {
    if (key === "boundVariables" || boundFields.indexOf(key) !== -1) continue;
    if (key === "offset") {
      const offset = Object.assign({}, bound.offset);
      if (boundFields.indexOf("offsetX") === -1) offset.x = literal.offset.x;
      if (boundFields.indexOf("offsetY") === -1) offset.y = literal.offset.y;
      result.offset = offset;
    } else {
      result[key] = literal[key];
    }
  }
  return result;
}

async function buildEffects(effects, defaults, collectionName, current) {
  const built = [];
  const bindings = [];
  for (let index = 0; index < effects.length; index++) {
    const effect = effects[index];
    if (!effect || !effect.type) throw new Error("Each effect must have a type property");
    const progressive = current.some(function (other) {
      return other.type === effect.type && other.blurType === "PROGRESSIVE";
    });
    if (progressive && !effect.blurType) {
      throw new Error(`Effect ${index} (${effect.type}): the current blur is progressive. Pass blurType "PROGRESSIVE" with startRadius, startOffset and endOffset to keep it, or "NORMAL" to replace it`);
    }
    let next = literalEffect(effect, defaults);
    const literal = next;
    const boundFields = [];
    const variables = requestedVariables(effect, current);
    for (const field of Object.keys(variables)) {
      const ref = variables[field];
      if (ref === null || ref === "") continue;
      const at = `Effect ${index} (${effect.type}): `;
      const allowed = next.offset ? Object.keys(EFFECT_VARIABLE_TYPES) : ["radius"];
      if (allowed.indexOf(field) === -1) {
        throw new Error(`${at}cannot bind "${field}". Bindable fields: ${allowed.join(", ")}`);
      }
      assertVariablesApi();
      const variable = await resolveVariableRef(ref, collectionName);
      const type = EFFECT_VARIABLE_TYPES[field];
      if (variable.resolvedType !== type) {
        throw new Error(`${at}field "${field}" needs a ${type} variable, "${variable.name}" is ${variable.resolvedType}`);
      }
      next = figma.variables.setBoundVariableForEffect(next, field, variable);
      boundFields.push(field);
      bindings.push({ index: index, field: field, variableId: variable.id, variableName: variable.name });
    }
    if (boundFields.length > 0) next = keepLooseValues(next, literal, boundFields);
    built.push(next);
  }
  return { effects: built, bindings: bindings };
}

function effectChecks(requested, actual, bindings) {
  const checks = [["effects.length", requested.length, actual.length]];
  requested.forEach(function (effect, i) {
    const literal = Object.assign({}, effect);
    const offset = effect.offset ? Object.assign({}, effect.offset) : undefined;
    delete literal.variables;
    delete literal.boundVariables;
    bindings.forEach(function (binding) {
      if (binding.index !== i) return;
      if (binding.field === "offsetX" && offset) delete offset.x;
      else if (binding.field === "offsetY" && offset) delete offset.y;
      else delete literal[binding.field];
    });
    if (offset) literal.offset = offset;
    checks.push.apply(checks, sharedKeys("effects." + i, literal, actual[i]));
  });
  bindings.forEach(function (binding) {
    const bound = (actual[binding.index] || {}).boundVariables || {};
    checks.push([
      "effects." + binding.index + ".boundVariables." + binding.field,
      binding.variableId,
      bound[binding.field] ? bound[binding.field].id : undefined
    ]);
  });
  return checks;
}

async function assignEffects(command, target, built, requested, restore) {
  try {
    target.effects = built.effects;
    const failed = splitChecks(effectChecks(requested, target.effects, built.bindings)).failed;
    if (failed.length > 0) throw notAppliedError(command, target.id, failed, RESTORED_HINT);
  } catch (error) {
    await restore();
    throw error;
  }
}

// Set Effects Tool
async function setEffects(params) {
  const { nodeId, effects, collectionName } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  if (!effects || !Array.isArray(effects)) {
    throw new Error("Missing or invalid effects parameter. Must be an array.");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (!("effects" in node)) {
    throw new Error(`Node does not support effects: ${nodeId}`);
  }

  try {
    const previous = copyValue(node.effects);
    const built = await buildEffects(effects, NODE_EFFECT_DEFAULTS, collectionName, previous);
    const previousStyleId = node.effectStyleId;
    await assignEffects("set_effects", node, built, effects, async function () {
      node.effects = previous;
      if (typeof previousStyleId === "string" && previousStyleId && node.effectStyleId !== previousStyleId) {
        await node.setEffectStyleIdAsync(previousStyleId);
      }
    });

    const result = {
      id: node.id,
      name: node.name,
      effects: node.effects,
      bindings: built.bindings,
      unbound: await unboundVariables(previous, built.bindings)
    };
    if (typeof previousStyleId === "string" && previousStyleId && node.effectStyleId !== previousStyleId) {
      result.detachedStyleId = previousStyleId;
    }
    return result;
  } catch (error) {
    throw new Error(`Error setting effects: ${error.message}`);
  }
}

async function findEffectStyle(styleId) {
  if (!styleId) throw new Error("Missing styleId parameter");
  const style = await figma.getStyleByIdAsync(styleId);
  if (!style) throw new Error(`Style not found with ID: ${styleId}`);
  if (style.type !== "EFFECT") throw new Error(`Style ${styleId} is a ${style.type} style, not an EFFECT style`);
  if (style.remote) throw new Error(`Style ${styleId} comes from a library; edit it in its own file`);
  return style;
}

async function updateEffectStyle(params) {
  const { styleId, effects, collectionName } = params || {};
  if (!Array.isArray(effects)) throw new Error("Missing effects parameter");
  const style = await findEffectStyle(styleId);
  const previous = copyValue(style.effects);
  const built = await buildEffects(effects, STYLE_EFFECT_DEFAULTS, collectionName, previous);
  await assignEffects("update_effect_style", style, built, effects, async function () {
    style.effects = previous;
  });
  return {
    id: style.id,
    name: style.name,
    key: style.key,
    effectCount: style.effects.length,
    bindings: built.bindings,
    unbound: await unboundVariables(previous, built.bindings)
  };
}

// Set Effect Style ID Tool
async function setEffectStyleId(params) {
  const { nodeId, effectStyleId } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  if (!effectStyleId) {
    throw new Error("Missing effectStyleId parameter");
  }

  try {
    console.log(`Starting to set effect style ID ${effectStyleId} on node ${nodeId}...`);

    // Get node and validate in a promise
    const nodePromise = (async () => {
      const node = await getNodeByIdSafe(nodeId);
      if (!node) {
        throw new Error(`Node not found with ID: ${nodeId}`);
      }

      if (!("effectStyleId" in node)) {
        throw new Error(`Node with ID ${nodeId} does not support effect styles`);
      }

      // Try to validate the effect style exists before applying
      console.log(`Fetching effect styles to validate style ID: ${effectStyleId}`);
      const effectStyles = await figma.getLocalEffectStylesAsync();
      const foundStyle = effectStyles.find(style => style.id === effectStyleId);

      if (!foundStyle) {
        throw new Error(`Effect style not found with ID: ${effectStyleId}. Available styles: ${effectStyles.length}`);
      }

      console.log(`Effect style found, applying to node...`);

      // Apply the effect style to the node. Dynamic-page documents reject the sync
      // setter, so prefer setEffectStyleIdAsync and fall back only if it is missing.
      if (typeof node.setEffectStyleIdAsync === "function") {
        await node.setEffectStyleIdAsync(effectStyleId);
      } else {
        node.effectStyleId = effectStyleId;
      }

      return {
        id: node.id,
        name: node.name,
        effectStyleId: node.effectStyleId,
        appliedEffects: node.effects
      };
    })();

    const result = await failAfter(20000, "Timeout while setting effect style ID (20s). The operation took too long to complete.", nodePromise);

    console.log(`Successfully set effect style ID on node ${nodeId}`);
    return result;
  } catch (error) {
    console.error(`Error setting effect style ID: ${error.message || "Unknown error"}`);
    console.error(`Stack trace: ${error.stack || "Not available"}`);

    // Proporcionar mensajes de error específicos para diferentes casos
    if (error.message.includes("timeout") || error.message.includes("Timeout")) {
      throw new Error(`The operation timed out after 8 seconds. This could happen with complex nodes or effects. Try with a simpler node or effect style.`);
    } else if (error.message.includes("not found") && error.message.includes("Node")) {
      throw new Error(`Node with ID "${nodeId}" not found. Make sure the node exists in the current document.`);
    } else if (error.message.includes("not found") && error.message.includes("style")) {
      throw new Error(`Effect style with ID "${effectStyleId}" not found. Make sure the style exists in your local styles.`);
    } else if (error.message.includes("does not support")) {
      throw new Error(`The selected node type does not support effect styles. Only certain node types like frames, components, and instances can have effect styles.`);
    } else {
      throw new Error(`Error setting effect style ID: ${error.message}`);
    }
  }
}

// Set Text Style ID Tool
async function setTextStyleId(params) {
  const { nodeId, textStyleId } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  if (!textStyleId) {
    throw new Error("Missing textStyleId parameter");
  }

  try {
    console.log(`Starting to set text style ID ${textStyleId} on node ${nodeId}...`);

    // Get node and validate in a promise
    const nodePromise = (async () => {
      const node = await getNodeByIdSafe(nodeId);
      if (!node) {
        throw new Error(`Node not found with ID: ${nodeId}`);
      }

      if (node.type !== "TEXT") {
        throw new Error(`Node with ID ${nodeId} is not a text node (type: ${node.type})`);
      }

      // Try to validate the text style exists before applying
      console.log(`Fetching text styles to validate style ID: ${textStyleId}`);
      const textStyles = await figma.getLocalTextStylesAsync();
      // Look for the style by ID or by Key (LLMs often pass the key which is a cleaner hex string)
      const foundStyle = textStyles.find(style => style.id === textStyleId || style.key === textStyleId);

      if (!foundStyle) {
        throw new Error(`Text style with ID "${textStyleId}" not found. Make sure the style exists in your local styles.`);
      }

      // Ensure we use the full Figma ID for applying the style
      const actualStyleId = foundStyle.id;

      console.log(`Text style "${foundStyle.name}" found, applying to node...`);

      // Load the font from the style before applying
      await loadFont(foundStyle.fontName);

      // Apply the text style to the node
      await node.setTextStyleIdAsync(actualStyleId);

      return {
        id: node.id,
        name: node.name,
        textStyleId: node.textStyleId,
        styleName: foundStyle.name
      };
    })();

    const result = await failAfter(8000, "Timeout while setting text style ID (8s). The operation took too long to complete.", nodePromise);

    console.log(`Successfully set text style ID on node ${nodeId}`);
    return result;
  } catch (error) {
    console.error(`Error setting text style ID: ${error.message || "Unknown error"}`);
    console.error(`Stack trace: ${error.stack || "Not available"}`);

    // Provide specific error messages for different cases
    if (error.message.includes("timeout") || error.message.includes("Timeout")) {
      throw new Error(`The operation timed out after 8 seconds. This could happen with complex nodes. Try with a simpler node.`);
    } else if (error.message.includes("not found") && error.message.includes("Node")) {
      throw new Error(`Node with ID "${nodeId}" not found. Make sure the node exists in the current document.`);
    } else if (error.message.includes("not found") && error.message.includes("style")) {
      throw new Error(`Text style with ID "${textStyleId}" not found. Make sure the style exists in your local styles.`);
    } else if (error.message.includes("not a text node")) {
      throw new Error(`The selected node is not a text node. Only text nodes can have text styles applied.`);
    } else {
      throw new Error(`Error setting text style ID: ${error.message}`);
    }
  }
}

// Function to group nodes
async function groupNodes(params) {
  const { nodeIds, name } = params || {};

  if (!nodeIds || !Array.isArray(nodeIds) || nodeIds.length < 2) {
    throw new Error("Must provide at least two nodeIds to group");
  }

  try {
    // Get all nodes to be grouped
    const nodesToGroup = [];
    for (const nodeId of nodeIds) {
      const node = await getNodeByIdSafe(nodeId);
      if (!node) {
        throw new Error(`Node not found with ID: ${nodeId}`);
      }
      nodesToGroup.push(node);
    }

    // Verify that all nodes have the same parent
    const parent = nodesToGroup[0].parent;
    for (const node of nodesToGroup) {
      if (node.parent !== parent) {
        throw new Error("All nodes must have the same parent to be grouped");
      }
    }

    // Create a group and add the nodes to it
    const group = figma.group(nodesToGroup, parent);

    // Optionally set a name for the group
    if (name) {
      group.name = name;
    }

    return {
      id: group.id,
      name: group.name,
      type: group.type,
      children: group.children.map(child => ({ id: child.id, name: child.name, type: child.type }))
    };
  } catch (error) {
    throw new Error(`Error grouping nodes: ${error.message}`);
  }
}

// Function to ungroup nodes
async function ungroupNodes(params) {
  const { nodeId } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  try {
    const node = await getNodeByIdSafe(nodeId);
    if (!node) {
      throw new Error(`Node not found with ID: ${nodeId}`);
    }

    // Verify that the node is a group or a frame
    if (node.type !== "GROUP" && node.type !== "FRAME") {
      throw new Error(`Node with ID ${nodeId} is not a GROUP or FRAME`);
    }

    // Get the parent and children before ungrouping
    const parent = node.parent;
    const children = [...node.children];

    // Ungroup the node
    const ungroupedItems = figma.ungroup(node);

    return {
      success: true,
      ungroupedCount: ungroupedItems.length,
      items: ungroupedItems.map(item => ({ id: item.id, name: item.name, type: item.type }))
    };
  } catch (error) {
    throw new Error(`Error ungrouping node: ${error.message}`);
  }
}

// Function to flatten nodes (e.g., boolean operations, convert to path)
async function flattenNode(params) {
  const { nodeId } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  try {
    const node = await getNodeByIdSafe(nodeId);
    if (!node) {
      throw new Error(`Node not found with ID: ${nodeId}`);
    }

    // Check for specific node types that can be flattened
    const flattenableTypes = ["VECTOR", "BOOLEAN_OPERATION", "STAR", "POLYGON", "ELLIPSE", "RECTANGLE"];

    if (!flattenableTypes.includes(node.type)) {
      throw new Error(`Node with ID ${nodeId} and type ${node.type} cannot be flattened. Only vector-based nodes can be flattened.`);
    }

    // Verify the node has the flatten method before calling it
    if (typeof node.flatten !== 'function') {
      throw new Error(`Node with ID ${nodeId} does not support the flatten operation.`);
    }

    // A turn first, to allow UI updates
    const flattenPromise = afterTurn(() => node.flatten());
    const flattened = await failAfter(20000, "Flatten operation timed out after 20 seconds. The node may be too complex.", flattenPromise);

    return {
      id: flattened.id,
      name: flattened.name,
      type: flattened.type
    };
  } catch (error) {
    console.error(`Error in flattenNode: ${error.message}`);
    if (error.message.includes("timed out")) {
      // Provide a more helpful message for timeout errors
      throw new Error(`The flatten operation timed out. This usually happens with complex nodes. Try simplifying the node first or breaking it into smaller parts.`);
    } else {
      throw new Error(`Error flattening node: ${error.message}`);
    }
  }
}

// Function to insert a child into a parent node
async function insertChild(params) {
  const { parentId, childId, index } = params || {};

  if (!parentId) {
    throw new Error("Missing parentId parameter");
  }

  if (!childId) {
    throw new Error("Missing childId parameter");
  }

  try {
    // Get the parent and child nodes
    const parent = await getNodeByIdSafe(parentId);
    if (!parent) {
      throw new Error(`Parent node not found with ID: ${parentId}`);
    }

    const child = await getNodeByIdSafe(childId);
    if (!child) {
      throw new Error(`Child node not found with ID: ${childId}`);
    }

    // Check if the parent can have children
    if (!("appendChild" in parent)) {
      throw new Error(`Parent node with ID ${parentId} cannot have children`);
    }

    // Save child's current parent for proper handling
    const originalParent = child.parent;

    // Insert the child at the specified index or append it
    if (index !== undefined && index >= 0 && index <= parent.children.length) {
      parent.insertChild(index, child);
    } else {
      parent.appendChild(child);
    }

    let wanted;
    if (index !== undefined && index >= 0) {
      wanted = Math.min(index, parent.children.length - 1);
      if (originalParent === parent && parent.children.indexOf(child) !== wanted) {
        for (const candidate of [wanted + 1, wanted - 1]) {
          if (candidate < 0 || candidate > parent.children.length) continue;
          parent.insertChild(candidate, child);
          if (parent.children.indexOf(child) === wanted) break;
        }
      }
    }
    const newIndex = parent.children.indexOf(child);

    return {
      parentId: parent.id,
      childId: child.id,
      requestedIndex: wanted,
      index: newIndex,
      success: newIndex !== -1,
      previousParentId: originalParent ? originalParent.id : null
    };
  } catch (error) {
    console.error(`Error inserting child: ${error.message}`, error);
    throw new Error(`Error inserting child: ${error.message}`);
  }
}

async function createEllipse(params) {
  const {
    x = 0,
    y = 0,
    width = 100,
    height = 100,
    name = "Ellipse",
    parentId,
    fillColor = { r: 0.8, g: 0.8, b: 0.8, a: 1 },
    strokeColor,
    strokeWeight
  } = params || {};

  // Create a new ellipse node
  const ellipse = figma.createEllipse();
  ellipse.name = name;

  // Position and size the ellipse
  ellipse.x = x;
  ellipse.y = y;
  ellipse.resize(width, height);

  // Set fill color if provided
  if (fillColor) {
    var fillPaint = safePaint(fillColor);
    if (fillPaint) ellipse.fills = [fillPaint];
  }

  // Set stroke color and weight if provided
  if (strokeColor) {
    var strokePaint = safePaint(strokeColor);
    if (strokePaint) ellipse.strokes = [strokePaint];
  }

  if (strokeWeight !== undefined) {
    ellipse.strokeWeight = strokeWeight;
  }

  // If parentId is provided, append to that node, otherwise append to current page
  if (parentId) {
    const parentNode = await getNodeByIdSafe(parentId);
    if (!parentNode) {
      throw new Error(`Parent node not found with ID: ${parentId}`);
    }
    if (!("appendChild" in parentNode)) {
      throw new Error(`Parent node does not support children: ${parentId}`);
    }
    parentNode.appendChild(ellipse);
  } else {
    figma.currentPage.appendChild(ellipse);
  }

  return {
    id: ellipse.id,
    name: ellipse.name,
    type: ellipse.type,
    x: ellipse.x,
    y: ellipse.y,
    width: ellipse.width,
    height: ellipse.height
  };
}

async function createPolygon(params) {
  const {
    x = 0,
    y = 0,
    width = 100,
    height = 100,
    sides = 6,
    name = "Polygon",
    parentId,
    fillColor,
    strokeColor,
    strokeWeight
  } = params || {};

  // Create the polygon
  const polygon = figma.createPolygon();
  polygon.x = x;
  polygon.y = y;
  polygon.resize(width, height);
  polygon.name = name;

  // Set the number of sides
  if (sides >= 3) {
    polygon.pointCount = sides;
  }

  // Set fill color if provided
  if (fillColor) {
    var fillPaint = safePaint(fillColor);
    if (fillPaint) polygon.fills = [fillPaint];
  }

  // Set stroke color and weight if provided
  if (strokeColor) {
    var strokePaint = safePaint(strokeColor);
    if (strokePaint) polygon.strokes = [strokePaint];
  }

  if (strokeWeight !== undefined) {
    polygon.strokeWeight = strokeWeight;
  }

  // If parentId is provided, append to that node, otherwise append to current page
  if (parentId) {
    const parentNode = await getNodeByIdSafe(parentId);
    if (!parentNode) {
      throw new Error(`Parent node not found with ID: ${parentId}`);
    }
    if (!("appendChild" in parentNode)) {
      throw new Error(`Parent node does not support children: ${parentId}`);
    }
    parentNode.appendChild(polygon);
  } else {
    figma.currentPage.appendChild(polygon);
  }

  return {
    id: polygon.id,
    name: polygon.name,
    type: polygon.type,
    x: polygon.x,
    y: polygon.y,
    width: polygon.width,
    height: polygon.height,
    pointCount: polygon.pointCount,
    fills: polygon.fills,
    strokes: polygon.strokes,
    strokeWeight: polygon.strokeWeight,
    parentId: polygon.parent ? polygon.parent.id : undefined,
  };
}

async function createStar(params) {
  const {
    x = 0,
    y = 0,
    width = 100,
    height = 100,
    points = 5,
    innerRadius = 0.5, // As a proportion of the outer radius
    name = "Star",
    parentId,
    fillColor,
    strokeColor,
    strokeWeight
  } = params || {};

  // Create the star
  const star = figma.createStar();
  star.x = x;
  star.y = y;
  star.resize(width, height);
  star.name = name;

  // Set the number of points
  if (points >= 3) {
    star.pointCount = points;
  }

  // Set the inner radius ratio
  if (innerRadius > 0 && innerRadius < 1) {
    star.innerRadius = innerRadius;
  }

  // Set fill color if provided
  if (fillColor) {
    var fillPaint = safePaint(fillColor);
    if (fillPaint) star.fills = [fillPaint];
  }

  // Set stroke color and weight if provided
  if (strokeColor) {
    var strokePaint = safePaint(strokeColor);
    if (strokePaint) star.strokes = [strokePaint];
  }

  if (strokeWeight !== undefined) {
    star.strokeWeight = strokeWeight;
  }

  // If parentId is provided, append to that node, otherwise append to current page
  if (parentId) {
    const parentNode = await getNodeByIdSafe(parentId);
    if (!parentNode) {
      throw new Error(`Parent node not found with ID: ${parentId}`);
    }
    if (!("appendChild" in parentNode)) {
      throw new Error(`Parent node does not support children: ${parentId}`);
    }
    parentNode.appendChild(star);
  } else {
    figma.currentPage.appendChild(star);
  }

  return {
    id: star.id,
    name: star.name,
    type: star.type,
    x: star.x,
    y: star.y,
    width: star.width,
    height: star.height,
    pointCount: star.pointCount,
    innerRadius: star.innerRadius,
    fills: star.fills,
    strokes: star.strokes,
    strokeWeight: star.strokeWeight,
    parentId: star.parent ? star.parent.id : undefined,
  };
}

async function createVector(params) {
  const {
    x = 0,
    y = 0,
    width = 100,
    height = 100,
    name = "Vector",
    parentId,
    vectorPaths = [],
    fillColor,
    strokeColor,
    strokeWeight
  } = params || {};

  // Create the vector
  const vector = figma.createVector();
  vector.x = x;
  vector.y = y;
  vector.resize(width, height);
  vector.name = name;

  // Set vector paths if provided
  if (vectorPaths && vectorPaths.length > 0) {
    vector.vectorPaths = vectorPaths.map(path => {
      return {
        windingRule: path.windingRule || "EVENODD",
        data: path.data || ""
      };
    });
  }

  // Set fill color if provided
  if (fillColor) {
    const paintStyle = {
      type: "SOLID",
      color: {
        r: parseFloat(fillColor.r) || 0,
        g: parseFloat(fillColor.g) || 0,
        b: parseFloat(fillColor.b) || 0,
      },
      opacity: parseFloat(fillColor.a) || 1,
    };
    vector.fills = [paintStyle];
  }

  // Set stroke color and weight if provided
  if (strokeColor) {
    const strokeStyle = {
      type: "SOLID",
      color: {
        r: parseFloat(strokeColor.r) || 0,
        g: parseFloat(strokeColor.g) || 0,
        b: parseFloat(strokeColor.b) || 0,
      },
      opacity: parseFloat(strokeColor.a) || 1,
    };
    vector.strokes = [strokeStyle];
  }

  // Set stroke weight if provided
  if (strokeWeight !== undefined) {
    vector.strokeWeight = strokeWeight;
  }

  // If parentId is provided, append to that node, otherwise append to current page
  if (parentId) {
    const parentNode = await getNodeByIdSafe(parentId);
    if (!parentNode) {
      throw new Error(`Parent node not found with ID: ${parentId}`);
    }
    if (!("appendChild" in parentNode)) {
      throw new Error(`Parent node does not support children: ${parentId}`);
    }
    parentNode.appendChild(vector);
  } else {
    figma.currentPage.appendChild(vector);
  }

  return {
    id: vector.id,
    name: vector.name,
    type: vector.type,
    x: vector.x,
    y: vector.y,
    width: vector.width,
    height: vector.height,
    vectorNetwork: vector.vectorNetwork,
    fills: vector.fills,
    strokes: vector.strokes,
    strokeWeight: vector.strokeWeight,
    parentId: vector.parent ? vector.parent.id : undefined,
  };
}

async function createLine(params) {
  const {
    x1 = 0,
    y1 = 0,
    x2 = 100,
    y2 = 0,
    name = "Line",
    parentId,
    strokeColor = { r: 0, g: 0, b: 0, a: 1 },
    strokeWeight = 1,
    strokeCap = "NONE" // Can be "NONE", "ROUND", "SQUARE", "ARROW_LINES", or "ARROW_EQUILATERAL"
  } = params || {};

  // Create a vector node to represent the line
  const line = figma.createVector();
  line.name = name;

  // Position the line at the starting point
  line.x = x1;
  line.y = y1;

  // Calculate the vector size
  const width = Math.abs(x2 - x1);
  const height = Math.abs(y2 - y1);
  line.resize(width > 0 ? width : 1, height > 0 ? height : 1);

  // Create vector path data for a straight line
  // SVG path data format: M (move to) starting point, L (line to) ending point
  const dx = x2 - x1;
  const dy = y2 - y1;

  // Calculate relative endpoint coordinates in the vector's local coordinate system
  const endX = dx > 0 ? width : 0;
  const endY = dy > 0 ? height : 0;
  const startX = dx > 0 ? 0 : width;
  const startY = dy > 0 ? 0 : height;

  // Generate SVG path data for the line
  const pathData = `M ${startX} ${startY} L ${endX} ${endY}`;

  // Set vector paths
  line.vectorPaths = [{
    windingRule: "NONZERO",
    data: pathData
  }];

  // Set stroke color
  const strokeStyle = {
    type: "SOLID",
    color: {
      r: parseFloat(strokeColor.r) || 0,
      g: parseFloat(strokeColor.g) || 0,
      b: parseFloat(strokeColor.b) || 0,
    },
    opacity: parseFloat(strokeColor.a) || 1
  };
  line.strokes = [strokeStyle];

  // Set stroke weight
  line.strokeWeight = strokeWeight;

  // Set stroke cap style if supported
  if (["NONE", "ROUND", "SQUARE", "ARROW_LINES", "ARROW_EQUILATERAL"].includes(strokeCap)) {
    line.strokeCap = strokeCap;
  }

  // Set fill to none (transparent) as lines typically don't have fills
  line.fills = [];

  // If parentId is provided, append to that node, otherwise append to current page
  if (parentId) {
    const parentNode = await getNodeByIdSafe(parentId);
    if (!parentNode) {
      throw new Error(`Parent node not found with ID: ${parentId}`);
    }
    if (!("appendChild" in parentNode)) {
      throw new Error(`Parent node does not support children: ${parentId}`);
    }
    parentNode.appendChild(line);
  } else {
    figma.currentPage.appendChild(line);
  }

  return {
    id: line.id,
    name: line.name,
    type: line.type,
    x: line.x,
    y: line.y,
    width: line.width,
    height: line.height,
    strokeWeight: line.strokeWeight,
    strokeCap: line.strokeCap,
    strokes: line.strokes,
    vectorPaths: line.vectorPaths,
    parentId: line.parent ? line.parent.id : undefined
  };
}

// Rename a node (frame, component, group, etc.)
async function renameNode(params) {
  const { nodeId, name } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  if (!name) {
    throw new Error("Missing name parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (node.type === "DOCUMENT") {
    throw new Error("Cannot rename the document node");
  }

  const oldName = node.name;
  node.name = name;

  return {
    id: node.id,
    name: node.name,
    oldName: oldName,
    type: node.type
  };
}

// Container for new nodes derived from `node`: its parent, or the page that holds it.
// Deliberately never figma.currentPage (the user may be working on another page).
function sourceContainer(node) {
  let cur = node.parent;
  while (cur && !("appendChild" in cur)) cur = cur.parent;
  if (!cur) throw new Error(`Cannot determine a container for node ${node.id} (no parent or page)`);
  return cur;
}

// Create component from an existing node
async function createComponentFromNode(params) {
  const { nodeId, name, parentId } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  // Check if the node can be converted to a component
  if (node.type === "DOCUMENT" || node.type === "PAGE") {
    throw new Error(`Cannot create component from ${node.type}`);
  }

  // If already a component, return its info
  if (node.type === "COMPONENT") {
    return {
      id: node.id,
      name: node.name,
      key: node.key,
      alreadyComponent: true
    };
  }

  let component;

  // For frames, groups, and other container nodes, we can use createComponentFromNode
  if ("createComponentFromNode" in figma && (node.type === "FRAME" || node.type === "GROUP" || node.type === "INSTANCE")) {
    // Use Figma's built-in createComponentFromNode API
    component = figma.createComponentFromNode(node);
  } else {
    // For other node types, we need a different approach
    // Create a new component and copy properties from the original node
    const parent = node.parent;
    const index = parent ? parent.children.indexOf(node) : 0;

    // Create frame first if it's not a frame-like node
    if (node.type === "RECTANGLE" || node.type === "ELLIPSE" || node.type === "POLYGON" ||
      node.type === "STAR" || node.type === "VECTOR" || node.type === "TEXT" || node.type === "LINE") {
      // Create a component and add the node as a child
      component = figma.createComponent();
      component.x = node.x;
      component.y = node.y;
      component.resize(node.width, node.height);

      // Clone the node and add it to the component
      const clone = node.clone();
      clone.x = 0;
      clone.y = 0;

      // figma.createComponent() lands on the *current* page; move it right away
      // to its destination (never leave it on the user's current page).
      if (parentId) {
        const parentNode = await getNodeByIdSafe(parentId);
        if (!parentNode) {
          throw new Error(`Parent node not found with ID: ${parentId}`);
        }
        if (!("appendChild" in parentNode)) {
          throw new Error(`Parent node does not support children: ${parentId}`);
        }
        parentNode.appendChild(component);
      } else if (parent && "insertChild" in parent) {
        parent.insertChild(index, component);
      } else {
        sourceContainer(node).appendChild(component);
      }
      component.appendChild(clone);

      // Remove the original node
      node.remove();
    } else if (node.type === "FRAME" || node.type === "GROUP") {
      // Fallback for frames/groups if createComponentFromNode is not available
      component = figma.createComponent();
      component.x = node.x;
      component.y = node.y;
      component.resize(node.width, node.height);

      // Copy children
      for (const child of [...node.children]) {
        component.appendChild(child);
      }

      // Copy visual properties if available
      if ("fills" in node && "fills" in component) {
        component.fills = node.fills;
      }
      if ("strokes" in node && "strokes" in component) {
        component.strokes = node.strokes;
      }
      if ("effects" in node && "effects" in component) {
        component.effects = node.effects;
      }
      if ("cornerRadius" in node && "cornerRadius" in component) {
        component.cornerRadius = node.cornerRadius;
      }

      // Add component to the same parent (never the current page)
      if (parent && "insertChild" in parent) {
        parent.insertChild(index, component);
      } else {
        sourceContainer(node).appendChild(component);
      }

      // Remove the original node
      node.remove();
    } else {
      throw new Error(`Cannot create component from node type: ${node.type}`);
    }
  }

  // Set the name if provided
  if (name) {
    component.name = name;
  }

  return {
    id: component.id,
    name: component.name,
    key: component.key,
    width: component.width,
    height: component.height,
    x: component.x,
    y: component.y
  };
}

// Create component set from multiple components
async function createComponentSet(params) {
  const { componentIds, name } = params || {};

  if (!componentIds || !Array.isArray(componentIds) || componentIds.length === 0) {
    throw new Error("Missing or empty componentIds parameter");
  }

  const components = [];
  for (const id of componentIds) {
    const node = await getNodeByIdSafe(id);
    if (!node) {
      throw new Error(`Node not found with ID: ${id}`);
    }
    if (node.type !== "COMPONENT") {
      throw new Error(`Node with ID ${id} is not a component (type: ${node.type})`);
    }
    components.push(node);
  }

  // Determine parent container
  // Default: the first component's own parent (never figma.currentPage)
  let container = sourceContainer(components[0]);
  if (params.parentId) {
    const parentNode = await getNodeByIdSafe(params.parentId);
    if (!parentNode) {
      throw new Error(`Parent node not found with ID: ${params.parentId}`);
    }
    if (!("appendChild" in parentNode)) {
      throw new Error(`Parent node does not support children: ${params.parentId}`);
    }
    container = parentNode;
  }

  // Combine components into a component set
  const componentSet = figma.combineAsVariants(components, container);

  if (name) {
    componentSet.name = name;
  }

  return {
    id: componentSet.id,
    name: componentSet.name,
    key: componentSet.key,
    variantCount: componentSet.children.length,
    width: componentSet.width,
    height: componentSet.height
  };
}

// Resolve a property name against a definitions/properties map. Non-variant props are
// stored as "Name#id:id"; callers may pass either the full key or the base name.
function resolvePropertyName(map, name) {
  if (map && Object.prototype.hasOwnProperty.call(map, name)) return name;
  const matches = Object.keys(map || {}).filter((k) => k.split("#")[0] === name);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Error(`Property name "${name}" is ambiguous: ${matches.join(", ")}`);
  throw new Error(`Component property not found: "${name}". Available: ${Object.keys(map || {}).join(", ") || "(none)"}`);
}

// After a variant swap the property ids of TEXT, BOOLEAN and INSTANCE_SWAP properties
// ("label#1:0") can change, so a full id read before the swap may not exist any more:
// fall back to its base name ("label").
function resolvePropertyAfterSwap(map, name) {
  if (map && Object.prototype.hasOwnProperty.call(map, name)) return name;
  return resolvePropertyName(map, name.split("#")[0]);
}

async function getPropertyOwner(nodeId) {
  if (!nodeId) throw new Error("Missing nodeId parameter");
  const node = await getNodeByIdSafe(nodeId);
  if (!node) throw new Error(`Node not found with ID: ${nodeId}`);
  if (node.type !== "COMPONENT" && node.type !== "COMPONENT_SET") {
    throw new Error(`Node ${nodeId} is ${node.type}; component properties live on a COMPONENT or COMPONENT_SET`);
  }
  if (node.type === "COMPONENT" && node.parent && node.parent.type === "COMPONENT_SET") {
    throw new Error(`Node ${nodeId} is a variant; edit properties on its component set (${node.parent.id})`);
  }
  return node;
}

async function getComponentProperties(params) {
  const node = await getPropertyOwner((params || {}).nodeId);
  return { id: node.id, name: node.name, type: node.type, componentPropertyDefinitions: node.componentPropertyDefinitions };
}

async function addComponentProperty(params) {
  const { nodeId, name, type, defaultValue, preferredValues } = params || {};
  if (!name) throw new Error("Missing name parameter");
  if (!["BOOLEAN", "TEXT", "INSTANCE_SWAP", "VARIANT"].includes(type)) {
    throw new Error(`Invalid type: ${type}. Use BOOLEAN, TEXT, INSTANCE_SWAP or VARIANT.`);
  }
  if (defaultValue === undefined) throw new Error("Missing defaultValue parameter");
  const node = await getPropertyOwner(nodeId);
  if (type === "VARIANT" && node.type !== "COMPONENT_SET") {
    throw new Error("VARIANT properties can only be added to a COMPONENT_SET");
  }
  const options = preferredValues ? { preferredValues } : undefined;
  const fullName = options
    ? node.addComponentProperty(name, type, defaultValue, options)
    : node.addComponentProperty(name, type, defaultValue);
  return { id: node.id, propertyName: fullName, componentPropertyDefinitions: node.componentPropertyDefinitions };
}

async function editComponentProperty(params) {
  const { nodeId, name, newName, defaultValue, preferredValues } = params || {};
  if (!name) throw new Error("Missing name parameter");
  if (newName === undefined && defaultValue === undefined && preferredValues === undefined) {
    throw new Error("Provide at least one of newName, defaultValue, preferredValues");
  }
  const node = await getPropertyOwner(nodeId);
  const full = resolvePropertyName(node.componentPropertyDefinitions, name);
  const newProps = {};
  if (newName !== undefined) newProps.name = newName;
  if (defaultValue !== undefined) newProps.defaultValue = defaultValue;
  if (preferredValues !== undefined) newProps.preferredValues = preferredValues;
  const finalName = node.editComponentProperty(full, newProps);
  return { id: node.id, propertyName: finalName, componentPropertyDefinitions: node.componentPropertyDefinitions };
}

async function deleteComponentProperty(params) {
  const { nodeId, name } = params || {};
  if (!name) throw new Error("Missing name parameter");
  const node = await getPropertyOwner(nodeId);
  const full = resolvePropertyName(node.componentPropertyDefinitions, name);
  node.deleteComponentProperty(full);
  return { id: node.id, deleted: full, componentPropertyDefinitions: node.componentPropertyDefinitions };
}

// Bind a layer inside a component to a component property (propertyName null/"" unbinds)
async function bindComponentProperty(params) {
  const { nodeId, field, propertyName, componentId } = params || {};
  if (!nodeId) throw new Error("Missing nodeId parameter");
  if (!["characters", "visible", "mainComponent"].includes(field)) {
    throw new Error(`Invalid field: ${field}. Use characters, visible or mainComponent.`);
  }
  const node = await getNodeByIdSafe(nodeId);
  if (!node) throw new Error(`Node not found with ID: ${nodeId}`);
  if (!("componentPropertyReferences" in node)) {
    throw new Error(`Node type ${node.type} does not support component property references`);
  }
  // Find the owning component to resolve the full property name
  let owner = componentId ? await getNodeByIdSafe(componentId) : node.parent;
  while (owner && owner.type !== "COMPONENT" && owner.type !== "COMPONENT_SET") owner = owner.parent;
  if (!owner) throw new Error("Node is not inside a component; pass componentId");
  if (owner.type === "COMPONENT" && owner.parent && owner.parent.type === "COMPONENT_SET") owner = owner.parent;

  const refs = Object.assign({}, node.componentPropertyReferences || {});
  if (propertyName === null || propertyName === undefined || propertyName === "") {
    delete refs[field];
  } else {
    refs[field] = resolvePropertyName(owner.componentPropertyDefinitions, propertyName);
  }
  node.componentPropertyReferences = refs;
  return { id: node.id, name: node.name, componentPropertyReferences: node.componentPropertyReferences };
}

// Set variant properties of a component instance
async function setInstanceVariant(params) {
  const { nodeId, properties } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  if (!properties || typeof properties !== "object") {
    throw new Error("Missing or invalid properties parameter");
  }

  if (Object.keys(properties).length === 0) {
    throw new Error("Properties object cannot be empty");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (node.type !== "INSTANCE") {
    throw new Error(`Node with ID ${nodeId} is not a component instance (type: ${node.type})`);
  }

  if (!("setProperties" in node)) {
    throw new Error(`Node does not support variant properties`);
  }

  // Accept base names for BOOLEAN/TEXT/INSTANCE_SWAP props ("Label" -> "Label#12:0")
  const existing = node.componentProperties || {};
  const variantKeys = [];
  const otherKeys = [];
  for (const key of Object.keys(properties)) {
    const resolvedKey = resolvePropertyName(existing, key);
    (existing[resolvedKey] && existing[resolvedKey].type === "VARIANT" ? variantKeys : otherKeys).push(key);
  }

  if (variantKeys.length === 0 || otherKeys.length === 0) {
    const resolved = {};
    for (const key of Object.keys(properties)) {
      resolved[resolvePropertyName(existing, key)] = properties[key];
    }
    node.setProperties(resolved);
    return { id: node.id, name: node.name, properties: node.componentProperties };
  }

  // A variant swap replaces the instance's children and can change the ids of its other
  // properties ("label#1:0"), so apply the variant first, read the instance again, then the rest.
  const variantValues = {};
  for (const key of variantKeys) variantValues[resolvePropertyName(existing, key)] = properties[key];
  node.setProperties(variantValues);

  const swapped = await getNodeByIdSafe(nodeId);
  if (!swapped || swapped.type !== "INSTANCE" || !("setProperties" in swapped)) {
    throw new Error(`The variant of ${nodeId} was applied, but the instance could not be read again to set ${otherKeys.join(", ")}. Read it and call set_instance_variant again with those properties.`);
  }
  const fresh = swapped.componentProperties || {};
  const otherValues = {};
  for (const key of otherKeys) {
    let resolvedKey;
    try {
      resolvedKey = resolvePropertyAfterSwap(fresh, key);
    } catch (error) {
      throw new Error(`The variant of ${nodeId} was applied, but the new variant has no property "${key}" (${error.message}). Properties not applied: ${otherKeys.join(", ")}.`);
    }
    otherValues[resolvedKey] = properties[key];
  }
  swapped.setProperties(otherValues);

  return { id: swapped.id, name: swapped.name, properties: swapped.componentProperties };
}

// Create a new page
async function createPage(params) {
  const { name } = params || {};

  if (!name) {
    throw new Error("Missing name parameter");
  }

  const page = figma.createPage();
  page.name = name;

  return {
    id: page.id,
    name: page.name
  };
}

// Delete a page
async function deletePage(params) {
  const { pageId } = params || {};

  if (!pageId) {
    throw new Error("Missing pageId parameter");
  }

  // Cannot delete the only page or the current page if it's the only one
  if (figma.root.children.length <= 1) {
    throw new Error("Cannot delete the only page in the document");
  }

  const page = figma.root.children.find(p => p.id === pageId);
  if (!page) {
    throw new Error(`Page not found with ID: ${pageId}`);
  }

  const pageName = page.name;

  // If deleting current page, switch to another page first
  if (figma.currentPage.id === pageId) {
    const otherPage = figma.root.children.find(p => p.id !== pageId);
    if (otherPage) {
      await figma.setCurrentPageAsync(otherPage);
    }
  }

  page.remove();

  return {
    success: true,
    name: pageName
  };
}

// Rename a page
async function renamePage(params) {
  const { pageId, name } = params || {};

  if (!pageId) {
    throw new Error("Missing pageId parameter");
  }
  if (!name) {
    throw new Error("Missing name parameter");
  }

  const page = figma.root.children.find(p => p.id === pageId);
  if (!page) {
    throw new Error(`Page not found with ID: ${pageId}`);
  }

  const oldName = page.name;
  page.name = name;

  return {
    id: page.id,
    name: page.name,
    oldName: oldName
  };
}

// Get all pages in the document
async function getPages() {
  await figma.loadAllPagesAsync();

  return {
    pages: figma.root.children.map(page => ({
      id: page.id,
      name: page.name,
      childCount: page.children.length,
      isCurrent: page.id === figma.currentPage.id
    })),
    currentPageId: figma.currentPage.id
  };
}

// Set the current page
async function setCurrentPage(params) {
  const { pageId } = params || {};

  if (!pageId) {
    throw new Error("Missing pageId parameter");
  }

  const page = figma.root.children.find(p => p.id === pageId);
  if (!page) {
    throw new Error(`Page not found with ID: ${pageId}`);
  }

  await figma.setCurrentPageAsync(page);

  return {
    id: page.id,
    name: page.name
  };
}

// Helper function: base64 to Uint8Array decoder
function base64ToUint8Array(base64) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const lookup = new Uint8Array(256);
  for (let i = 0; i < chars.length; i++) {
    lookup[chars.charCodeAt(i)] = i;
  }

  const paddingLength = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const cleanBase64 = base64.replace(/[^A-Za-z0-9+/]/g, '');
  const len = cleanBase64.length;
  const byteLength = (len * 3 / 4) - paddingLength;
  const bytes = new Uint8Array(byteLength);

  let p = 0;
  for (let i = 0; i < len; i += 4) {
    const encoded1 = lookup[cleanBase64.charCodeAt(i)];
    const encoded2 = lookup[cleanBase64.charCodeAt(i + 1)];
    const encoded3 = lookup[cleanBase64.charCodeAt(i + 2)];
    const encoded4 = lookup[cleanBase64.charCodeAt(i + 3)];

    bytes[p++] = (encoded1 << 2) | (encoded2 >> 4);
    if (i + 2 < len && cleanBase64[i + 2] !== '=') {
      bytes[p++] = ((encoded2 & 15) << 4) | (encoded3 >> 2);
    }
    if (i + 3 < len && cleanBase64[i + 3] !== '=') {
      bytes[p++] = ((encoded3 & 3) << 6) | encoded4;
    }
  }

  return bytes;
}

// Image manipulation commands

// Put an image that already exists in the file back on a node by its hash (full resolution, no re-upload).
async function applyImageByHash(nodeId, imageHash, scaleMode) {
  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }
  if (!("fills" in node)) {
    throw new Error(`Node type ${node.type} does not support fills`);
  }
  if (typeof imageHash !== "string") {
    throw new Error("imageHash must be a string");
  }
  if (!figma.getImageByHash(imageHash)) {
    throw new Error(`No image found in this file with imageHash: ${imageHash}`);
  }
  node.fills = [{
    type: "IMAGE",
    imageHash: imageHash,
    scaleMode: scaleMode || "FILL"
  }];
  return {
    id: node.id,
    name: node.name,
    imageHash: imageHash,
    scaleMode: scaleMode || "FILL"
  };
}

async function setImageFill(params) {
  try {
    const { nodeId, imageSource, sourceType, scaleMode, imageHash } = params || {};

    if (imageHash) {
      if (imageSource || sourceType) {
        throw new Error("Pass either imageHash or imageSource + sourceType, not both");
      }
      if (!nodeId) {
        throw new Error("Missing nodeId parameter");
      }
      return await applyImageByHash(nodeId, imageHash, scaleMode);
    }

    if (!nodeId || !imageSource || !sourceType) {
      throw new Error("Missing required parameters: nodeId, imageSource, sourceType (or imageHash)");
    }

    const node = await getNodeByIdSafe(nodeId);
    if (!node) {
      throw new Error(`Node not found with ID: ${nodeId}`);
    }

    if (!("fills" in node)) {
      throw new Error(`Node type ${node.type} does not support fills`);
    }
    let image;

    if (sourceType === "url") {
      image = await figma.createImageAsync(imageSource);
    } else if (sourceType === "base64") {
      const imageBytes = base64ToUint8Array(imageSource);
      image = figma.createImage(imageBytes);
    } else {
      throw new Error(`Invalid sourceType: ${sourceType}. Must be 'url' or 'base64'`);
    }

    const imageSize = await image.getSizeAsync();
    if (imageSize.width > 4096 || imageSize.height > 4096) {
      throw new Error(`Image size ${imageSize.width}x${imageSize.height} exceeds Figma limit of 4096x4096`);
    }

    const imageFill = {
      type: "IMAGE",
      scaleMode: scaleMode || "FILL",
      imageHash: image.hash,
    };

    node.fills = [imageFill];

    return {
      name: node.name,
      scaleMode: imageFill.scaleMode,
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    throw new Error(`Error setting image fill: ${errorMsg}`);
  }
}

async function getImageFromNode(params) {
  try {
    const { nodeId } = params || {};

    if (!nodeId) {
      throw new Error("Missing nodeId parameter");
    }
    const node = await getNodeByIdSafe(nodeId);
    if (!node) {
      throw new Error(`Node not found with ID: ${nodeId}`);
    }

    if (!("fills" in node)) {
      throw new Error(`Node type ${node.type} does not support fills`);
    }

    const fills = Array.isArray(node.fills) ? node.fills : [];
    const imageFill = fills.find(fill => fill.type === "IMAGE");

    if (!imageFill) {
      return {
        name: node.name,
        hasImage: false,
      };
    }

    const image = figma.getImageByHash(imageFill.imageHash);
    const imageSize = image ? await image.getSizeAsync() : null;

    return {
      name: node.name,
      hasImage: true,
      imageHash: imageFill.imageHash,
      scaleMode: imageFill.scaleMode,
      imageSize: imageSize,
      rotation: imageFill.rotation || 0,
      filters: imageFill.filters || null,
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    throw new Error(`Error getting image from node: ${errorMsg}`);
  }
}

async function replaceImageFill(params) {
  try {
    const { nodeId, newImageSource, sourceType, preserveTransform } = params || {};

    if (!nodeId || !newImageSource || !sourceType) {
      throw new Error("Missing required parameters: nodeId, newImageSource, sourceType");
    }

    const node = await getNodeByIdSafe(nodeId);
    if (!node) {
      throw new Error(`Node not found with ID: ${nodeId}`);
    }

    if (!("fills" in node)) {
      throw new Error(`Node type ${node.type} does not support fills`);
    }

    const fills = Array.isArray(node.fills) ? node.fills : [];
    const imageFillIndex = fills.findIndex(fill => fill.type === "IMAGE");

    if (imageFillIndex === -1) {
      throw new Error(`Node does not have an existing image fill to replace`);
    }

    const existingImageFill = fills[imageFillIndex];
    let newImage;

    if (sourceType === "url") {
      newImage = await figma.createImageAsync(newImageSource);
    } else if (sourceType === "base64") {
      const imageBytes = base64ToUint8Array(newImageSource);
      newImage = figma.createImage(imageBytes);
    } else {
      throw new Error(`Invalid sourceType: ${sourceType}`);
    }

    const newImageFill = {
      type: "IMAGE",
      imageHash: newImage.hash,
    };

    if (preserveTransform !== false) {
      if (existingImageFill.scaleMode) newImageFill.scaleMode = existingImageFill.scaleMode;
      if (existingImageFill.imageTransform) newImageFill.imageTransform = existingImageFill.imageTransform;
      if (existingImageFill.rotation) newImageFill.rotation = existingImageFill.rotation;
      if (existingImageFill.scalingFactor) newImageFill.scalingFactor = existingImageFill.scalingFactor;
      if (existingImageFill.filters) newImageFill.filters = existingImageFill.filters;
    } else {
      newImageFill.scaleMode = "FILL";
    }

    const newFills = fills.slice();
    newFills[imageFillIndex] = newImageFill;
    node.fills = newFills;

    return {
      name: node.name,
      preserved: preserveTransform !== false,
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    throw new Error(`Error replacing image fill: ${errorMsg}`);
  }
}

// COMMENTED OUT: getImageBytes - Issues pending investigation
// Known issues: 400 errors, inconsistent behavior (black images), file save path needs discussion
/*
async function getImageBytes(params) {
  try {
    const { imageHash, nodeId } = params || {};

    if (!imageHash && !nodeId) {
      throw new Error("Either imageHash or nodeId must be provided");
    }
    let image;

    if (imageHash) {
      image = figma.getImageByHash(imageHash);
      if (!image) {
        throw new Error(`Image not found with hash: ${imageHash}`);
      }
    } else {
      const node = await getNodeByIdSafe(nodeId);
      if (!node) {
        throw new Error(`Node not found with ID: ${nodeId}`);
      }

      if (!("fills" in node)) {
        throw new Error(`Node type ${node.type} does not support fills`);
      }

      const fills = Array.isArray(node.fills) ? node.fills : [];
      const imageFill = fills.find(fill => fill.type === "IMAGE");

      if (!imageFill) {
        throw new Error(`Node does not have an image fill`);
      }

      image = figma.getImageByHash(imageFill.imageHash);
      if (!image) {
        throw new Error(`Image not found for node`);
      }
    }

    const bytes = await image.getBytesAsync();
    const base64 = customBase64Encode(bytes);

    return {
      imageData: base64,
      mimeType: "image/png",
      size: bytes.length,
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    throw new Error(`Error getting image bytes: ${errorMsg}`);
  }
}
*/

async function applyImageTransform(params) {
  try {
    const { nodeId, scaleMode, rotation, translateX, translateY, scale } = params || {};

    if (!nodeId) {
      throw new Error("Missing nodeId parameter");
    }
    const node = await getNodeByIdSafe(nodeId);
    if (!node) {
      throw new Error(`Node not found with ID: ${nodeId}`);
    }

    if (!("fills" in node)) {
      throw new Error(`Node type ${node.type} does not support fills`);
    }

    const fills = Array.isArray(node.fills) ? node.fills : [];
    const imageFillIndex = fills.findIndex(fill => fill.type === "IMAGE");

    if (imageFillIndex === -1) {
      throw new Error(`Node does not have an image fill`);
    }

    const imageFill = Object.assign({}, fills[imageFillIndex]);
    const transformApplied = [];

    if (scaleMode !== undefined) {
      imageFill.scaleMode = scaleMode;
      transformApplied.push(`scaleMode: ${scaleMode}`);
    }

    if (rotation !== undefined) {
      if (![0, 90, 180, 270].includes(rotation)) {
        throw new Error("Rotation must be 0, 90, 180, or 270 degrees");
      }
      imageFill.rotation = rotation;
      transformApplied.push(`rotation: ${rotation}°`);
    }

    if (translateX !== undefined || translateY !== undefined || scale !== undefined) {
      const currentTransform = imageFill.imageTransform || [[1, 0, 0], [0, 1, 0]];
      const newTransform = [
        [currentTransform[0][0], currentTransform[0][1], currentTransform[0][2]],
        [currentTransform[1][0], currentTransform[1][1], currentTransform[1][2]]
      ];

      if (scale !== undefined) {
        newTransform[0][0] = scale;
        newTransform[1][1] = scale;
        transformApplied.push(`scale: ${scale}`);
      }

      if (translateX !== undefined) {
        newTransform[0][2] = translateX;
        transformApplied.push(`translateX: ${translateX}`);
      }

      if (translateY !== undefined) {
        newTransform[1][2] = translateY;
        transformApplied.push(`translateY: ${translateY}`);
      }

      imageFill.imageTransform = newTransform;
    }

    const newFills = fills.slice();
    newFills[imageFillIndex] = imageFill;
    node.fills = newFills;

    return {
      name: node.name,
      transformApplied: transformApplied.length > 0 ? transformApplied : ["no changes"],
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    throw new Error(`Error applying image transform: ${errorMsg}`);
  }
}

async function setImageFilters(params) {
  try {
    const nodeId = params.nodeId;
    const filters = params.filters;

    if (!nodeId || !filters) {
      throw new Error("Missing required parameters: nodeId, filters");
    }

    const node = await getNodeByIdSafe(nodeId);
    if (!node) {
      throw new Error("Node not found with ID: " + nodeId);
    }

    if (!("fills" in node)) {
      throw new Error("Node type " + node.type + " does not support fills");
    }

    const fills = Array.isArray(node.fills) ? node.fills : [];
    const imageFillIndex = fills.findIndex(function(f) { return f.type === "IMAGE"; });

    if (imageFillIndex === -1) {
      throw new Error("Node does not have an image fill");
    }

    const imageFill = Object.assign({}, fills[imageFillIndex]);

    const currentFilters = imageFill.filters || {};
    const newFilters = Object.assign({}, currentFilters);

    if (filters.exposure !== undefined) newFilters.exposure = filters.exposure;
    if (filters.contrast !== undefined) newFilters.contrast = filters.contrast;
    if (filters.saturation !== undefined) newFilters.saturation = filters.saturation;
    if (filters.temperature !== undefined) newFilters.temperature = filters.temperature;
    if (filters.tint !== undefined) newFilters.tint = filters.tint;
    if (filters.highlights !== undefined) newFilters.highlights = filters.highlights;
    if (filters.shadows !== undefined) newFilters.shadows = filters.shadows;

    imageFill.filters = newFilters;

    const newFills = fills.slice();
    newFills[imageFillIndex] = imageFill;
    node.fills = newFills;

    return {
      name: node.name,
      appliedFilters: newFilters
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    throw new Error("Error setting image filters: " + errorMsg);
  }
}

// Rotate a node
async function rotateNode(params) {
  const { nodeId, angle, relative } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  if (angle === undefined) {
    throw new Error("Missing angle parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (!("rotation" in node)) {
    throw new Error(`Node type ${node.type} does not support rotation`);
  }

  const requestedRotation = relative ? node.rotation + angle : angle;
  node.rotation = requestedRotation;

  return {
    id: node.id,
    name: node.name,
    rotation: node.rotation,
    requestedRotation: requestedRotation
  };
}

// Set node properties (visibility, lock, opacity)
async function setNodeProperties(params) {
  const { nodeId, visible, locked, opacity, clipsContent, arcData, isExposedInstance } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (visible !== undefined) {
    node.visible = visible;
  }

  if (locked !== undefined) {
    node.locked = locked;
  }

  if (opacity !== undefined) {
    if (!("opacity" in node)) {
      throw new Error(`Node type ${node.type} does not support opacity`);
    }
    node.opacity = opacity;
  }

  if (clipsContent !== undefined) {
    if (!("clipsContent" in node)) {
      throw new Error(`Node type ${node.type} does not support clipsContent`);
    }
    node.clipsContent = clipsContent;
  }

  if (arcData !== undefined) {
    if (!("arcData" in node)) {
      throw new Error(`Node type ${node.type} does not support arcData (ellipses only)`);
    }
    node.arcData = Object.assign({}, node.arcData, arcData);
  }

  if (isExposedInstance !== undefined) {
    if (node.type !== "INSTANCE") {
      throw new Error(`Only instances can be exposed, got ${node.type}`);
    }
    let owner = node.parent;
    while (owner && owner.type !== "COMPONENT" && owner.type !== "COMPONENT_SET") owner = owner.parent;
    if (!owner) {
      throw new Error("Only an instance inside a component or component set can be exposed");
    }
    node.isExposedInstance = isExposedInstance;
  }

  return {
    arcData: "arcData" in node ? node.arcData : undefined,
    isExposedInstance: node.type === "INSTANCE" ? node.isExposedInstance : undefined,
    id: node.id,
    name: node.name,
    visible: node.visible,
    locked: node.locked,
    opacity: "opacity" in node ? node.opacity : undefined,
    clipsContent: "clipsContent" in node ? node.clipsContent : undefined
  };
}

// Reorder node within its parent (z-order)
async function reorderNode(params) {
  const { nodeId, position, index } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  const parent = node.parent;
  if (!parent || !("children" in parent)) {
    throw new Error("Node has no parent container or parent does not support children");
  }

  const siblings = parent.children;
  const currentIndex = siblings.indexOf(node);

  let targetIndex;

  if (index !== undefined) {
    targetIndex = Math.max(0, Math.min(index, siblings.length - 1));
  } else if (position) {
    switch (position) {
      case "front":
        targetIndex = siblings.length - 1;
        break;
      case "back":
        targetIndex = 0;
        break;
      case "forward":
        targetIndex = Math.min(currentIndex + 1, siblings.length - 1);
        break;
      case "backward":
        targetIndex = Math.max(currentIndex - 1, 0);
        break;
      default:
        throw new Error(`Invalid position: ${position}. Use front, back, forward, or backward.`);
    }
  } else {
    throw new Error("Either position or index must be provided");
  }

  parent.insertChild(targetIndex, node);

  return {
    id: node.id,
    name: node.name,
    newIndex: targetIndex,
    parentChildCount: siblings.length
  };
}

// Duplicate a page
async function duplicatePage(params) {
  const { pageId, name } = params || {};

  if (!pageId) {
    throw new Error("Missing pageId parameter");
  }

  const page = figma.root.children.find(p => p.id === pageId);
  if (!page) {
    throw new Error(`Page not found with ID: ${pageId}`);
  }

  const originalName = page.name;
  const clonedPage = page.clone();

  if (name) {
    clonedPage.name = name;
  } else {
    clonedPage.name = `${originalName} (Copy)`;
  }

  return {
    id: clonedPage.id,
    name: clonedPage.name,
    originalName: originalName,
    childCount: clonedPage.children.length
  };
}

// Convert a group or shape to a frame
async function convertToFrame(params) {
  const { nodeId } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (node.type === "FRAME" || node.type === "COMPONENT" || node.type === "COMPONENT_SET") {
    throw new Error(`Node is already a ${node.type}. No conversion needed.`);
  }

  if (node.type === "PAGE" || node.type === "DOCUMENT") {
    throw new Error(`Cannot convert ${node.type} to a frame`);
  }

  const parent = node.parent;
  if (!parent || !("children" in parent)) {
    throw new Error("Node has no parent container");
  }

  const originalType = node.type;
  const originalName = node.name;
  const siblings = parent.children;
  const originalIndex = siblings.indexOf(node);

  // Create new frame
  const frame = figma.createFrame();
  frame.name = originalName;
  frame.x = node.x;
  frame.y = node.y;
  frame.resize(node.width, node.height);

  // Copy visual properties if available
  if ("fills" in node) frame.fills = JSON.parse(JSON.stringify(node.fills));
  if ("strokes" in node) frame.strokes = JSON.parse(JSON.stringify(node.strokes));
  if ("strokeWeight" in node) frame.strokeWeight = node.strokeWeight;
  if ("effects" in node) frame.effects = JSON.parse(JSON.stringify(node.effects));
  if ("cornerRadius" in node) frame.cornerRadius = node.cornerRadius;
  if ("opacity" in node) frame.opacity = node.opacity;
  if ("rotation" in node) frame.rotation = node.rotation;
  if ("clipsContent" in node) frame.clipsContent = node.clipsContent;

  // Transfer children if the node has them (e.g., groups)
  let childCount = 0;
  const isGroup = node.type === "GROUP";
  if ("children" in node) {
    const children = [...node.children];
    childCount = children.length;
    for (const child of children) {
      frame.appendChild(child);
    }
  }

  // Groups auto-delete when all children are moved out, so check if node still exists
  // Accessing .parent on a deleted node throws in Figma, so use try/catch
  let nodeStillExists = true;
  if (isGroup) {
    try {
      nodeStillExists = node.parent !== null;
    } catch (e) {
      nodeStillExists = false;
    }
  }

  // Insert frame at the correct position in parent
  // If the group was auto-deleted, originalIndex may be stale — recalculate
  const insertIndex = nodeStillExists ? originalIndex : Math.min(originalIndex, parent.children.length);
  parent.insertChild(insertIndex, frame);

  // Remove the original node if it still exists
  if (nodeStillExists) {
    try { node.remove(); } catch (e) { /* already removed */ }
  }

  return {
    id: frame.id,
    name: frame.name,
    originalType: originalType,
    childCount: childCount
  };
}

// Set gradient fill on a node
async function setGradient(params) {
  const { nodeId, type, stops, gradientTransform } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (!("fills" in node)) {
    throw new Error(`Node type ${node.type} does not support fills`);
  }

  if (!stops || !Array.isArray(stops) || stops.length < 2) {
    throw new Error("Gradient requires at least 2 color stops");
  }

  const gradientStops = stops.map(stop => ({
    position: stop.position,
    color: {
      r: stop.color.r,
      g: stop.color.g,
      b: stop.color.b,
      a: stop.color.a !== undefined ? stop.color.a : 1,
    },
  }));

  const gradientFill = {
    type: type,
    gradientStops: gradientStops,
    gradientTransform: gradientTransform || [[1, 0, 0], [0, 1, 0]],
  };

  node.fills = [gradientFill];

  return {
    id: node.id,
    name: node.name,
    fills: node.fills
  };
}

// Boolean operation (union, subtract, intersect, exclude)
async function booleanOperation(params) {
  const { nodeIds, operation, name } = params || {};

  if (!nodeIds || !Array.isArray(nodeIds) || nodeIds.length < 2) {
    throw new Error("At least 2 node IDs are required for boolean operations");
  }

  if (!operation) {
    throw new Error("Missing operation parameter");
  }

  // Resolve all nodes
  const nodes = [];
  for (const id of nodeIds) {
    const node = await getNodeByIdSafe(id);
    if (!node) {
      throw new Error(`Node not found with ID: ${id}`);
    }
    nodes.push(node);
  }

  // Validate all nodes share the same parent
  const parents = new Set(nodes.map(n => n.parent ? n.parent.id : null));
  if (parents.size > 1) {
    throw new Error(
      `All nodes must share the same parent. Found ${parents.size} different parents. ` +
      `Move nodes into the same frame before performing boolean operations.`
    );
  }

  const parent = nodes[0].parent;
  if (!parent) {
    throw new Error("Nodes have no parent container");
  }

  let result;
  switch (operation) {
    case "UNION":
      result = figma.union(nodes, parent);
      break;
    case "SUBTRACT":
      result = figma.subtract(nodes, parent);
      break;
    case "INTERSECT":
      result = figma.intersect(nodes, parent);
      break;
    case "EXCLUDE":
      result = figma.exclude(nodes, parent);
      break;
    default:
      throw new Error(`Invalid operation: ${operation}. Use UNION, SUBTRACT, INTERSECT, or EXCLUDE.`);
  }

  if (name) {
    result.name = name;
  }

  return {
    id: result.id,
    name: result.name,
    type: result.type
  };
}

// SVG sanitization - strip scripts, event handlers, external resources
function sanitizeSvg(svgString) {
  let clean = svgString;
  // Strip <script> tags
  clean = clean.replace(/<script[\s\S]*?<\/script>/gi, '');
  // Strip event handlers (onclick, onload, etc.) — separate regexes per quote type to handle mixed quotes
  clean = clean.replace(/\bon\w+\s*=\s*"[^"]*"/gi, '');
  clean = clean.replace(/\bon\w+\s*=\s*'[^']*'/gi, '');
  // Strip external resource references
  clean = clean.replace(/xlink:href\s*=\s*["']https?:\/\/[^"']*["']/gi, '');
  clean = clean.replace(/href\s*=\s*["']https?:\/\/[^"']*["']/gi, '');
  // Strip data URIs that could be injection vectors
  clean = clean.replace(/href\s*=\s*["']data:text\/html[^"']*["']/gi, '');
  return clean;
}

// Import SVG string as vector node
async function setSvg(params) {
  const { svgString, x, y, name, parentId } = params || {};

  if (!svgString) {
    throw new Error("Missing svgString parameter");
  }

  // Validate SVG content
  if (!svgString.includes('<svg') && !svgString.includes('<?xml')) {
    throw new Error("Invalid SVG: string must contain an <svg> element");
  }

  // Sanitize the SVG
  const cleanSvg = sanitizeSvg(svgString);

  const node = figma.createNodeFromSvg(cleanSvg);

  if (x !== undefined) node.x = x;
  if (y !== undefined) node.y = y;
  if (name) node.name = name;

  // If parentId is provided, move into that parent
  if (parentId) {
    const parentNode = await getNodeByIdSafe(parentId);
    if (!parentNode) {
      throw new Error(`Parent node not found with ID: ${parentId}`);
    }
    if (!("appendChild" in parentNode)) {
      throw new Error(`Parent node does not support children: ${parentId}`);
    }
    parentNode.appendChild(node);
  }

  return {
    id: node.id,
    name: node.name,
    width: node.width,
    height: node.height,
    type: node.type
  };
}

// Export a node as SVG string
async function getSvg(params) {
  const { nodeId } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (!("exportAsync" in node)) {
    throw new Error(`Node type ${node.type} does not support export`);
  }

  const svgString = await afterTurn(function () { return node.exportAsync({ format: "SVG_STRING" }); });

  return {
    svgString: svgString,
    name: node.name,
    id: node.id
  };
}

// Set image fill on a node from base64-encoded image data
async function setImage(params) {
  const { nodeId, imageData, scaleMode, imageHash } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }
  if (imageHash) {
    if (imageData) {
      throw new Error("Pass either imageHash or imageData, not both");
    }
    return await applyImageByHash(nodeId, imageHash, scaleMode);
  }
  if (!imageData) {
    throw new Error("Missing imageData parameter (or imageHash)");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }
  if (!("fills" in node)) {
    throw new Error(`Node type ${node.type} does not support fills`);
  }

  // Validate base64 charset
  if (!/^[A-Za-z0-9+/=]+$/.test(imageData)) {
    throw new Error("Invalid base64 encoding. Ensure the string contains only valid base64 characters (no data URI prefix).");
  }

  // Decode base64 to Uint8Array (atob is not available in Figma plugin sandbox)
  const bytes = customBase64Decode(imageData);

  // Check decoded size limit (5MB)
  if (bytes.length > 5 * 1024 * 1024) {
    throw new Error("Image exceeds 5MB limit. Use a smaller image or compress it first.");
  }

  // Create image in Figma and set as fill
  const image = figma.createImage(bytes);
  node.fills = [{
    type: "IMAGE",
    imageHash: image.hash,
    scaleMode: scaleMode || "FILL",
    visible: true,
    opacity: 1
  }];

  return {
    id: node.id,
    name: node.name,
    imageHash: image.hash,
    scaleMode: scaleMode || "FILL"
  };
}

// Set layout grids on a frame node
async function setGrid(params) {
  const { nodeId, grids } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }
  if (!grids || !Array.isArray(grids)) {
    throw new Error("Missing or invalid grids parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }
  if (!("layoutGrids" in node)) {
    throw new Error(`Node type ${node.type} does not support layout grids. Use a frame node.`);
  }

  const layoutGrids = grids.map(grid => {
    const layoutGrid = {
      pattern: grid.pattern,
      visible: grid.visible !== undefined ? grid.visible : true
    };

    // Ensure required fields have defaults per pattern type to prevent Figma from hanging
    if (grid.pattern === "GRID") {
      layoutGrid.sectionSize = grid.sectionSize !== undefined ? grid.sectionSize : 10;
    } else {
      // COLUMNS and ROWS: alignment determines the variant
      // STRETCH: uses count, gutterSize, offset (evenly divided)
      // MIN/CENTER/MAX: uses sectionSize, count, offset (fixed-size cells)
      layoutGrid.alignment = grid.alignment !== undefined ? grid.alignment : "STRETCH";

      if (layoutGrid.alignment === "STRETCH") {
        layoutGrid.count = grid.count !== undefined ? grid.count : 5;
        layoutGrid.gutterSize = grid.gutterSize !== undefined ? grid.gutterSize : 10;
        layoutGrid.offset = grid.offset !== undefined ? grid.offset : 0;
      } else {
        // MIN/CENTER/MAX: fixed-size cells
        layoutGrid.sectionSize = grid.sectionSize !== undefined ? grid.sectionSize : 10;
        layoutGrid.count = grid.count !== undefined ? grid.count : 1;
        layoutGrid.gutterSize = grid.gutterSize !== undefined ? grid.gutterSize : 0;
        layoutGrid.offset = grid.offset !== undefined ? grid.offset : 0;
      }
    }

    if (grid.color) {
      layoutGrid.color = {
        r: grid.color.r,
        g: grid.color.g,
        b: grid.color.b,
        a: grid.color.a !== undefined ? grid.color.a : 0.1
      };
    }

    return layoutGrid;
  });

  node.layoutGrids = layoutGrids;

  return {
    id: node.id,
    name: node.name,
    gridCount: layoutGrids.length
  };
}

// Get layout grids from a frame node
async function getGrid(params) {
  const { nodeId } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }
  if (!("layoutGrids" in node)) {
    throw new Error(`Node type ${node.type} does not support layout grids. Use a frame node.`);
  }

  return {
    id: node.id,
    name: node.name,
    grids: node.layoutGrids.map(grid => ({
      pattern: grid.pattern,
      visible: grid.visible,
      sectionSize: grid.sectionSize,
      count: grid.count,
      gutterSize: grid.gutterSize,
      offset: grid.offset,
      alignment: grid.alignment,
      color: grid.color
    }))
  };
}

// Set guides on a page
async function setGuide(params) {
  const { pageId, guides } = params || {};

  if (!pageId) {
    throw new Error("Missing pageId parameter");
  }
  if (!guides || !Array.isArray(guides)) {
    throw new Error("Missing or invalid guides parameter");
  }

  const page = figma.root.children.find(p => p.id === pageId);
  if (!page) {
    throw new Error(`Page not found with ID: ${pageId}`);
  }

  page.guides = guides.map(guide => ({
    axis: guide.axis,
    offset: guide.offset
  }));

  return {
    id: page.id,
    name: page.name,
    guideCount: guides.length
  };
}

// Get guides from a page
async function getGuide(params) {
  const { pageId } = params || {};

  if (!pageId) {
    throw new Error("Missing pageId parameter");
  }

  const page = figma.root.children.find(p => p.id === pageId);
  if (!page) {
    throw new Error(`Page not found with ID: ${pageId}`);
  }

  return {
    id: page.id,
    name: page.name,
    guides: (page.guides || []).map(guide => ({
      axis: guide.axis,
      offset: guide.offset
    }))
  };
}

// Copy an annotation for rewriting: Figma rejects label + labelMarkdown together.
// When a read returns both, keep labelMarkdown (it loses no formatting).
function copyAnnotation(a) {
  const copy = JSON.parse(JSON.stringify(a));
  if (copy.labelMarkdown !== undefined && copy.labelMarkdown !== null) {
    delete copy.label;
  }
  return copy;
}

// The field an annotation is written with
function annotationField(a) {
  return a.labelMarkdown !== undefined && a.labelMarkdown !== null ? "labelMarkdown" : "label";
}

function annotationText(a) {
  return a ? a[annotationField(a)] : undefined;
}

// Labels given as strings or { label } objects
function annotationInputs(list) {
  if (!Array.isArray(list)) {
    throw new Error("annotations must be an array of labels");
  }
  return list.map(function (item, i) {
    const label = typeof item === "string" ? item : item && item.label;
    if (typeof label !== "string" || label === "") {
      throw new Error("annotations[" + i + "] needs a non-empty label");
    }
    return { label: label, properties: [] };
  });
}

// Set annotation on a node (proposed API). mode: append (default), replace, delete.
async function setAnnotation(params) {
  const { nodeId, label, annotations } = params || {};
  const mode = params && params.mode !== undefined ? params.mode : "append";
  const index = params && params.index !== undefined && params.index !== null ? params.index : undefined;

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }
  if (mode !== "append" && mode !== "replace" && mode !== "delete") {
    throw new Error("Invalid mode: " + mode + ". Use append, replace or delete");
  }
  if (index !== undefined && (!Number.isInteger(index) || index < 0)) {
    throw new Error("Invalid index: " + index + ". Use an integer 0 or more");
  }
  if (index !== undefined && mode === "append") {
    throw new Error("index only works with mode replace or delete");
  }
  if (mode === "delete" && (label !== undefined || annotations !== undefined)) {
    throw new Error("mode delete takes no label or annotations");
  }

  // Validate the input before touching the node
  let given = [];
  if (mode === "append") {
    if (annotations !== undefined && label) {
      throw new Error("Pass label or annotations, not both");
    }
    given = annotations !== undefined ? annotationInputs(annotations) : [];
    if (annotations === undefined) {
      if (!label) throw new Error("Missing label parameter");
      given = [{ label: label, properties: [] }];
    } else if (given.length === 0) {
      throw new Error("annotations is empty: nothing to append");
    }
  } else if (mode === "replace") {
    if (annotations !== undefined && label) {
      throw new Error("Pass label or annotations, not both");
    }
    if (annotations !== undefined) {
      given = annotationInputs(annotations);
    } else if (label) {
      given = [{ label: label, properties: [] }];
    } else {
      throw new Error("mode replace needs label or annotations (annotations: [] clears them all)");
    }
    if (index !== undefined && given.length !== 1) {
      throw new Error("mode replace with index needs exactly one label");
    }
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  // Feature detection for annotations API
  if (!("annotations" in node)) {
    throw new Error(
      "Annotations API is not available on this node type (" + node.type + "). " +
      "Supported types: Frame, Rectangle, Ellipse, Text, Component, Instance, etc."
    );
  }

  // node.annotations is ReadonlyArray — must create a new array with deep copies
  const existing = (node.annotations || []).map(copyAnnotation);
  if (index !== undefined && index >= existing.length) {
    throw new Error(
      "Index " + index + " is out of range: the node has " + existing.length + " annotation(s)" +
      (existing.length > 0 ? " (valid index 0 to " + (existing.length - 1) + ")" : "")
    );
  }

  let next;
  if (mode === "append") {
    next = existing.concat(given);
  } else if (mode === "replace") {
    if (index !== undefined) {
      next = existing.slice();
      next[index] = given[0];
    } else {
      next = given;
    }
  } else if (index !== undefined) {
    next = existing.filter(function (a, i) { return i !== index; });
  } else {
    next = [];
  }
  node.annotations = next;

  return {
    id: node.id,
    name: node.name,
    mode: mode,
    previousCount: existing.length,
    annotationCount: next.length,
    added: mode === "append" ? given.length : 0,
    labels: next.map(annotationText),
    fields: next.map(annotationField)
  };
}

// Get annotations from a node (proposed API)
async function getAnnotation(params) {
  const { nodeId } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  // Feature detection for proposed API
  if (!("annotations" in node)) {
    throw new Error(
      "Annotations API is not available in this Figma version. " +
      "Please update Figma Desktop to the latest version. " +
      "This feature requires the proposed API (enableProposedApi: true in manifest)."
    );
  }

  return {
    id: node.id,
    name: node.name,
    annotations: node.annotations || []
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Variables (design tokens): collections, modes, aliases, scopes, code syntax
// ─────────────────────────────────────────────────────────────────────────────

function assertVariablesApi() {
  if (!figma.variables) {
    throw new Error(
      "Variables API is not available. This feature requires Figma with Variables support. " +
      "Ensure enableProposedApi is true in the plugin manifest."
    );
  }
}

function isVariableAlias(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    value.type === "VARIABLE_ALIAS" &&
    typeof value.id === "string"
  );
}

// Valid values for Variable.scopes (Figma Plugin API VariableScope).
const VARIABLE_SCOPES = [
  "ALL_SCOPES", "TEXT_CONTENT", "CORNER_RADIUS", "WIDTH_HEIGHT", "GAP",
  "ALL_FILLS", "FRAME_FILL", "SHAPE_FILL", "TEXT_FILL", "STROKE_COLOR",
  "STROKE_FLOAT", "EFFECT_FLOAT", "EFFECT_COLOR", "OPACITY", "COLOR_OPACITY",
  "FONT_FAMILY", "FONT_STYLE", "FONT_WEIGHT", "FONT_SIZE", "LINE_HEIGHT",
  "LETTER_SPACING", "PARAGRAPH_SPACING", "PARAGRAPH_INDENT"
];

const CODE_SYNTAX_PLATFORMS = ["WEB", "ANDROID", "iOS"];

// Fields of a TextStyle (and text node) that accept a variable binding.
const TEXT_STYLE_BINDABLE_FIELDS = {
  fontFamily: ["STRING"],
  fontStyle: ["STRING"],
  fontWeight: ["FLOAT"],
  fontSize: ["FLOAT"],
  lineHeight: ["FLOAT"],
  letterSpacing: ["FLOAT"],
  paragraphSpacing: ["FLOAT"],
  paragraphIndent: ["FLOAT"]
};

// Node fields accepted by SceneNode.setBoundVariable, with the variable type they take.
const NODE_BINDABLE_FIELDS = {
  width: ["FLOAT"], height: ["FLOAT"],
  minWidth: ["FLOAT"], maxWidth: ["FLOAT"], minHeight: ["FLOAT"], maxHeight: ["FLOAT"],
  characters: ["STRING"],
  visible: ["BOOLEAN"],
  opacity: ["FLOAT"],
  itemSpacing: ["FLOAT"], counterAxisSpacing: ["FLOAT"],
  paddingLeft: ["FLOAT"], paddingRight: ["FLOAT"], paddingTop: ["FLOAT"], paddingBottom: ["FLOAT"],
  cornerRadius: ["FLOAT"],
  topLeftRadius: ["FLOAT"], topRightRadius: ["FLOAT"], bottomLeftRadius: ["FLOAT"], bottomRightRadius: ["FLOAT"],
  strokeWeight: ["FLOAT"], strokeTopWeight: ["FLOAT"], strokeRightWeight: ["FLOAT"],
  strokeBottomWeight: ["FLOAT"], strokeLeftWeight: ["FLOAT"],
  gridRowGap: ["FLOAT"], gridColumnGap: ["FLOAT"]
};

// Convenience fields that expand to several bindable fields.
const NODE_FIELD_SHORTHANDS = {
  padding: ["paddingLeft", "paddingRight", "paddingTop", "paddingBottom"],
  paddingHorizontal: ["paddingLeft", "paddingRight"],
  paddingVertical: ["paddingTop", "paddingBottom"]
};

// Resolve a collection from { collectionId } or { collectionName }.
async function findVariableCollection(collectionId, collectionName) {
  if (collectionId) {
    const byId = await figma.variables.getVariableCollectionByIdAsync(collectionId);
    if (!byId) throw new Error(`Variable collection not found: ${collectionId}`);
    return byId;
  }
  if (collectionName) {
    const collections = await figma.variables.getLocalVariableCollectionsAsync();
    const byName = collections.find((c) => c.name === collectionName);
    if (!byName) throw new Error(`Variable collection not found with name: ${collectionName}`);
    return byName;
  }
  throw new Error("Either collectionId or collectionName must be provided");
}

// Resolve a mode id in a collection from a modeId or a mode name. Defaults to the default mode.
function resolveModeId(collection, modeId, modeName) {
  if (modeId) {
    if (!collection.modes.some((m) => m.modeId === modeId)) {
      throw new Error(
        `Mode not found with ID: ${modeId} in collection "${collection.name}". ` +
        `Available modes: ${collection.modes.map((m) => `${m.name} (${m.modeId})`).join(", ")}`
      );
    }
    return modeId;
  }
  if (modeName) {
    const mode = collection.modes.find((m) => m.name === modeName);
    if (!mode) {
      throw new Error(
        `Mode not found with name: "${modeName}" in collection "${collection.name}". ` +
        `Available modes: ${collection.modes.map((m) => m.name).join(", ")}`
      );
    }
    return mode.modeId;
  }
  return collection.defaultModeId || collection.modes[0].modeId;
}

// Resolve a variable from an ID ("VariableID:…") or an exact name (optionally scoped to a collection).
async function resolveVariableRef(ref, collectionName) {
  if (!ref || typeof ref !== "string") {
    throw new Error("Missing variable reference (ID or name)");
  }
  const byId = await figma.variables.getVariableByIdAsync(ref);
  if (byId) return byId;

  const all = await figma.variables.getLocalVariablesAsync();
  let candidates = all.filter((v) => v.name === ref);
  if (collectionName) {
    const collections = await figma.variables.getLocalVariableCollectionsAsync();
    const collection = collections.find((c) => c.name === collectionName);
    if (!collection) throw new Error(`Variable collection not found with name: ${collectionName}`);
    candidates = candidates.filter((v) => v.variableCollectionId === collection.id);
  }
  if (candidates.length === 0) {
    throw new Error(`Variable not found: ${ref}${collectionName ? ` in collection "${collectionName}"` : ""}`);
  }
  if (candidates.length > 1) {
    throw new Error(
      `Variable name "${ref}" is ambiguous (${candidates.length} matches: ${candidates.map((v) => v.id).join(", ")}). ` +
      "Pass the variable ID or a collection name."
    );
  }
  return candidates[0];
}

// Add { name, collectionId, collectionName } to every { type: "VARIABLE_ALIAS", id } found in a value tree.
async function annotateVariableAliases(value, cache) {
  cache = cache || { variables: {}, collections: {} };
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) out.push(await annotateVariableAliases(item, cache));
    return out;
  }
  if (value === null || typeof value !== "object") return value;
  if (isVariableAlias(value)) {
    if (!(value.id in cache.variables)) {
      let info = null;
      try {
        const v = await figma.variables.getVariableByIdAsync(value.id);
        if (v) {
          let collectionName;
          if (!(v.variableCollectionId in cache.collections)) {
            const c = await figma.variables.getVariableCollectionByIdAsync(v.variableCollectionId);
            cache.collections[v.variableCollectionId] = c ? c.name : undefined;
          }
          collectionName = cache.collections[v.variableCollectionId];
          info = { name: v.name, collectionId: v.variableCollectionId, collectionName: collectionName, resolvedType: v.resolvedType };
        }
      } catch (e) {
        info = null;
      }
      cache.variables[value.id] = info;
    }
    const info = cache.variables[value.id];
    return info
      ? { type: "VARIABLE_ALIAS", id: value.id, name: info.name, collectionName: info.collectionName, resolvedType: info.resolvedType }
      : { type: "VARIABLE_ALIAS", id: value.id, missing: true };
  }
  const out = {};
  for (const key of Object.keys(value)) {
    out[key] = await annotateVariableAliases(value[key], cache);
  }
  return out;
}

function describeVariable(variable) {
  return {
    id: variable.id,
    name: variable.name,
    resolvedType: variable.resolvedType,
    description: variable.description || "",
    scopes: variable.scopes,
    hiddenFromPublishing: variable.hiddenFromPublishing === true,
    codeSyntax: variable.codeSyntax || {},
    valuesByMode: variable.valuesByMode
  };
}

// Get all variable collections and their variables (aliases annotated with the target's name)
async function getVariables(params) {
  assertVariablesApi();
  const { collectionId, collectionName } = params || {};

  let collections = await figma.variables.getLocalVariableCollectionsAsync();
  if (collectionId) collections = collections.filter((c) => c.id === collectionId);
  if (collectionName) collections = collections.filter((c) => c.name === collectionName);

  const cache = { variables: {}, collections: {} };
  const result = [];

  for (const collection of collections) {
    const variables = [];
    for (const variableId of collection.variableIds) {
      const variable = await figma.variables.getVariableByIdAsync(variableId);
      if (variable) {
        const described = describeVariable(variable);
        described.valuesByMode = await annotateVariableAliases(variable.valuesByMode, cache);
        variables.push(described);
      }
    }

    result.push({
      id: collection.id,
      name: collection.name,
      defaultModeId: collection.defaultModeId,
      modes: collection.modes,
      hiddenFromPublishing: collection.hiddenFromPublishing === true,
      variableIds: collection.variableIds,
      variables: variables
    });
  }

  return { collections: result };
}

// Coerce serialized values (MCP/WS sends strings sometimes) to the variable type.
function coerceVariableValue(value, resolvedType) {
  let finalValue = value;
  if (typeof value === "string") {
    if (value.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(value);
        if (isVariableAlias(parsed) || resolvedType === "COLOR") return parsed;
      } catch (e) {
        // keep original value
      }
    }
    if (resolvedType === "FLOAT") {
      const parsed = parseFloat(value);
      if (!isNaN(parsed)) finalValue = parsed;
    } else if (resolvedType === "BOOLEAN") {
      if (value.toLowerCase() === "true") finalValue = true;
      if (value.toLowerCase() === "false") finalValue = false;
    }
  }
  return finalValue;
}

function validateRawVariableValue(finalValue, resolvedType) {
  if (resolvedType === "COLOR") {
    if (typeof finalValue !== "object" || finalValue === null || finalValue.r === undefined) {
      throw new Error("Value does not match resolvedType. Expected COLOR object {r, g, b, a}, got " + typeof finalValue);
    }
  } else if (resolvedType === "FLOAT") {
    if (typeof finalValue !== "number") {
      throw new Error("Value does not match resolvedType. Expected FLOAT (number), got " + typeof finalValue);
    }
  } else if (resolvedType === "STRING") {
    if (typeof finalValue !== "string") {
      throw new Error("Value does not match resolvedType. Expected STRING, got " + typeof finalValue);
    }
  } else if (resolvedType === "BOOLEAN") {
    if (typeof finalValue !== "boolean") {
      throw new Error("Value does not match resolvedType. Expected BOOLEAN, got " + typeof finalValue);
    }
  }
}

// Walk alias chain starting at target to make sure it never comes back to `variable` (Figma rejects cycles).
async function assertNoAliasCycle(variable, target) {
  const seen = {};
  const queue = [target];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || seen[current.id]) continue;
    if (current.id === variable.id) {
      throw new Error(`Alias cycle: "${target.name}" already resolves to "${variable.name}"`);
    }
    seen[current.id] = true;
    const values = current.valuesByMode || {};
    for (const modeId of Object.keys(values)) {
      const v = values[modeId];
      if (isVariableAlias(v) && !seen[v.id]) {
        queue.push(await figma.variables.getVariableByIdAsync(v.id));
      }
    }
  }
}

// Apply description / scopes / hiddenFromPublishing / codeSyntax to a variable.
function applyVariableMetadata(variable, params) {
  const { description, scopes, hiddenFromPublishing, codeSyntax } = params;
  const changed = [];

  if (description !== undefined) {
    variable.description = String(description);
    changed.push("description");
  }

  if (scopes !== undefined) {
    if (!Array.isArray(scopes)) throw new Error("scopes must be an array");
    const invalid = scopes.filter((s) => VARIABLE_SCOPES.indexOf(s) === -1);
    if (invalid.length > 0) {
      throw new Error(`Invalid scopes: ${invalid.join(", ")}. Valid scopes: ${VARIABLE_SCOPES.join(", ")}`);
    }
    if (scopes.indexOf("ALL_SCOPES") !== -1 && scopes.length > 1) {
      throw new Error("ALL_SCOPES cannot be combined with other scopes");
    }
    if (scopes.indexOf("ALL_FILLS") !== -1 && scopes.some((s) => s === "FRAME_FILL" || s === "SHAPE_FILL" || s === "TEXT_FILL")) {
      throw new Error("ALL_FILLS cannot be combined with FRAME_FILL, SHAPE_FILL or TEXT_FILL");
    }
    if (variable.resolvedType === "BOOLEAN") {
      throw new Error("Scopes cannot be set on BOOLEAN variables");
    }
    variable.scopes = scopes;
    changed.push("scopes");
  }

  if (hiddenFromPublishing !== undefined) {
    variable.hiddenFromPublishing = hiddenFromPublishing === true || hiddenFromPublishing === "true";
    changed.push("hiddenFromPublishing");
  }

  if (codeSyntax !== undefined) {
    if (codeSyntax === null || typeof codeSyntax !== "object") {
      throw new Error("codeSyntax must be an object like { WEB: \"var(--color-surface)\" }");
    }
    for (const platform of Object.keys(codeSyntax)) {
      if (CODE_SYNTAX_PLATFORMS.indexOf(platform) === -1) {
        throw new Error(`Invalid codeSyntax platform: ${platform}. Valid platforms: ${CODE_SYNTAX_PLATFORMS.join(", ")}`);
      }
      const syntax = codeSyntax[platform];
      if (syntax === null || syntax === "") {
        variable.removeVariableCodeSyntax(platform);
      } else {
        variable.setVariableCodeSyntax(platform, String(syntax));
      }
    }
    changed.push("codeSyntax");
  }

  return changed;
}

// Create or update a variable: raw value or alias, per mode, plus metadata.
async function setVariable(params) {
  assertVariablesApi();
  const {
    variableId,
    collectionId,
    collectionName,
    name,
    value,
    modeId,
    modeName,
    aliasOf,
    aliasCollectionName
  } = params || {};
  let { resolvedType } = params || {};

  let collection;
  let variable = null;

  if (variableId) {
    variable = await figma.variables.getVariableByIdAsync(variableId);
    if (!variable) throw new Error(`Variable not found with ID: ${variableId}`);
    collection = await figma.variables.getVariableCollectionByIdAsync(variable.variableCollectionId);
  } else {
    if (!name) {
      throw new Error("Missing name parameter");
    }
    if (collectionId) {
      collection = await figma.variables.getVariableCollectionByIdAsync(collectionId);
      if (!collection) {
        throw new Error(`Variable collection not found: ${collectionId}`);
      }
    } else if (collectionName) {
      const collections = await figma.variables.getLocalVariableCollectionsAsync();
      collection = collections.find((c) => c.name === collectionName);
      if (!collection) {
        collection = figma.variables.createVariableCollection(collectionName);
      }
    } else {
      throw new Error("Either collectionId or collectionName must be provided");
    }

    for (const varId of collection.variableIds) {
      const v = await figma.variables.getVariableByIdAsync(varId);
      if (v && v.name === name) {
        variable = v;
        break;
      }
    }
  }

  // Work out the value to write: alias (aliasOf or {type:"VARIABLE_ALIAS"}) or a raw value.
  let aliasTarget = null;
  let finalValue = value === undefined || value === null ? undefined : coerceVariableValue(value, resolvedType || (variable && variable.resolvedType));
  if (aliasOf) {
    aliasTarget = await resolveVariableRef(aliasOf, aliasCollectionName);
  } else if (isVariableAlias(finalValue)) {
    aliasTarget = await figma.variables.getVariableByIdAsync(finalValue.id);
    if (!aliasTarget) throw new Error(`Alias target variable not found with ID: ${finalValue.id}`);
  }

  const hasMetadata =
    params.description !== undefined || params.scopes !== undefined ||
    params.hiddenFromPublishing !== undefined || params.codeSyntax !== undefined;

  const renames = Boolean(variableId && name && variable && name !== variable.name);
  if (!aliasTarget && finalValue === undefined && !(variable && (hasMetadata || renames))) {
    throw new Error("Missing value parameter (or aliasOf)");
  }

  if (!resolvedType) {
    resolvedType = variable ? variable.resolvedType : aliasTarget ? aliasTarget.resolvedType : undefined;
  }
  if (!resolvedType) {
    throw new Error("Missing resolvedType parameter");
  }
  if (variable && variable.resolvedType !== resolvedType) {
    throw new Error(`Variable "${variable.name}" is ${variable.resolvedType}, not ${resolvedType}`);
  }
  if (aliasTarget && aliasTarget.resolvedType !== resolvedType) {
    throw new Error(
      `Alias type mismatch: "${aliasTarget.name}" is ${aliasTarget.resolvedType} but the variable is ${resolvedType}`
    );
  }
  if (!aliasTarget && finalValue !== undefined) {
    validateRawVariableValue(finalValue, resolvedType);
  }

  const created = !variable;
  if (!variable) {
    variable = figma.variables.createVariable(name, collection, resolvedType);
  }

  const targetModeId = resolveModeId(collection, modeId, modeName);
  let writtenValue;

  if (aliasTarget) {
    if (aliasTarget.id === variable.id) {
      throw new Error("A variable cannot alias itself");
    }
    await assertNoAliasCycle(variable, aliasTarget);
    writtenValue = figma.variables.createVariableAlias(aliasTarget);
    variable.setValueForMode(targetModeId, writtenValue);
  } else if (finalValue !== undefined) {
    writtenValue = finalValue;
    variable.setValueForMode(targetModeId, finalValue);
  }

  const metadataChanged = applyVariableMetadata(variable, params);
  if (variableId && name && name !== variable.name) {
    variable.name = name;
    metadataChanged.push("name");
  }
  const mode = collection.modes.find((m) => m.modeId === targetModeId);

  return {
    variableId: variable.id,
    variableName: variable.name,
    collectionId: collection.id,
    collectionName: collection.name,
    resolvedType: variable.resolvedType,
    created: created,
    modeId: targetModeId,
    modeName: mode ? mode.name : undefined,
    value: writtenValue,
    aliasOf: aliasTarget ? { id: aliasTarget.id, name: aliasTarget.name } : undefined,
    metadataChanged: metadataChanged
  };
}

// Create a variable collection with named modes ("Mode 1" is renamed to the first name).
async function createVariableCollection(params) {
  assertVariablesApi();
  const { name, modes } = params || {};
  if (!name) throw new Error("Missing name parameter");

  const existing = (await figma.variables.getLocalVariableCollectionsAsync()).find((c) => c.name === name);
  if (existing) {
    throw new Error(`Variable collection "${name}" already exists (ID: ${existing.id}). Use set_variable_mode to change its modes.`);
  }

  const modeNames = Array.isArray(modes) ? modes.filter((m) => typeof m === "string" && m.length > 0) : [];
  const collection = figma.variables.createVariableCollection(name);

  if (modeNames.length > 0) {
    collection.renameMode(collection.modes[0].modeId, modeNames[0]);
    for (let i = 1; i < modeNames.length; i++) {
      try {
        collection.addMode(modeNames[i]);
      } catch (error) {
        throw new Error(
          `Created collection "${name}" (ID: ${collection.id}) but could not add mode "${modeNames[i]}": ` +
          `${error.message || error}. The number of modes per collection depends on the Figma plan.`
        );
      }
    }
  }

  return {
    id: collection.id,
    name: collection.name,
    defaultModeId: collection.defaultModeId,
    modes: collection.modes
  };
}

// Add, rename or remove a mode in a collection.
async function setVariableMode(params) {
  assertVariablesApi();
  const { collectionId, collectionName, action, modeId, modeName, newName } = params || {};
  if (!action) throw new Error("Missing action parameter (add, rename or remove)");

  const collection = await findVariableCollection(collectionId, collectionName);
  let affectedModeId;

  if (action === "add") {
    const nameToAdd = newName || modeName;
    if (!nameToAdd) throw new Error("Missing newName (or modeName) for the new mode");
    if (collection.modes.some((m) => m.name === nameToAdd)) {
      throw new Error(`Mode "${nameToAdd}" already exists in collection "${collection.name}"`);
    }
    try {
      affectedModeId = collection.addMode(nameToAdd);
    } catch (error) {
      throw new Error(
        `Could not add mode "${nameToAdd}" to "${collection.name}": ${error.message || error}. ` +
        "The number of modes per collection depends on the Figma plan."
      );
    }
  } else if (action === "rename") {
    if (!newName) throw new Error("Missing newName parameter");
    if (!modeId && !modeName) throw new Error("Missing modeId or modeName of the mode to rename");
    affectedModeId = resolveModeId(collection, modeId, modeName);
    collection.renameMode(affectedModeId, newName);
  } else if (action === "remove") {
    if (!modeId && !modeName) throw new Error("Missing modeId or modeName of the mode to remove");
    affectedModeId = resolveModeId(collection, modeId, modeName);
    if (collection.modes.length <= 1) {
      throw new Error(`Cannot remove the only mode of collection "${collection.name}"`);
    }
    collection.removeMode(affectedModeId);
  } else {
    throw new Error(`Invalid action: ${action}. Use add, rename or remove.`);
  }

  return {
    collectionId: collection.id,
    collectionName: collection.name,
    action: action,
    modeId: affectedModeId,
    defaultModeId: collection.defaultModeId,
    modes: collection.modes
  };
}

// ── delete_variables ────────────────────────────────────────────────────────
// WHY: the relay gives a command 120 s (90 s at least). The check and the read after it end before that, so an agent
// is not told that the command timed out while the plugin goes on and deletes.
const DELETE_VARIABLES_DEFAULT_SECONDS = 60;
const DELETE_VARIABLES_MAX_SECONDS = 75;
const DELETE_VARIABLES_REREAD_MS = 5000;
const DELETE_VARIABLES_FINAL_READS = 5;
const DELETE_VARIABLES_STORAGE_MS = 5000;
const DELETE_VARIABLES_STORAGE_LATE_MS = 100;
// Longest work without giving Figma back to the person.
const DELETE_VARIABLES_SLICE_MS = 30;
// Figma tells of a change about 0.1 s after it is in the document (local, remote and undo, live 2026-12-23), but up to
// a minute after when its tab is hidden (59 s, live 2026-12-24).
const DELETE_VARIABLES_EVENT_MS = 1000;
const DELETE_VARIABLES_LATE_EVENT_MS = 2000;
const DELETE_VARIABLES_MARK = "delete_variables";
const DELETE_VARIABLES_KEEP_MS = 15 * 60 * 1000;
const DELETE_VARIABLES_ROWS_BUDGET = 15000;
const DELETE_VARIABLES_USES_BUDGET = 20000;
const DELETE_VARIABLES_MAX_UNCHECKED = 20;
const DELETE_VARIABLES_NAME_MAX = 200;
// INVARIANT: every place where Figma can keep a variable, by type of layer or style. plugin-variable-places.test.ts
// works this out from Figma's typings and fails when it differs from this table.
const VARIABLE_SHAPE_PLACES = [
  "boundVariables", "fills", "strokes", "effects", "reactions", "animationStyles", "manualKeyframeTracks", "animations"
];
const VARIABLE_FRAME_PLACES = VARIABLE_SHAPE_PLACES.concat(["layoutGrids", "backgrounds"]);
const VARIABLE_MOTION_PLACES = ["boundVariables", "animationStyles", "manualKeyframeTracks", "animations"];
const VARIABLE_PLACES = {
  DOCUMENT: [],
  PAGE: ["backgrounds", "prototypeBackgrounds"],
  FRAME: VARIABLE_FRAME_PLACES,
  SLOT: VARIABLE_FRAME_PLACES,
  SLIDE: VARIABLE_FRAME_PLACES.filter(function (field) { return field !== "reactions"; }),
  COMPONENT: VARIABLE_FRAME_PLACES.concat(["componentPropertyDefinitions"]),
  COMPONENT_SET: VARIABLE_FRAME_PLACES.filter(function (field) { return field !== "reactions"; }).concat(["componentPropertyDefinitions"]),
  INSTANCE: VARIABLE_FRAME_PLACES.concat(["componentProperties"]),
  GROUP: VARIABLE_MOTION_PLACES.concat(["effects", "reactions", "backgrounds"]),
  TRANSFORM_GROUP: VARIABLE_MOTION_PLACES.concat(["effects", "reactions", "backgrounds"]),
  BOOLEAN_OPERATION: VARIABLE_SHAPE_PLACES,
  RECTANGLE: VARIABLE_SHAPE_PLACES,
  ELLIPSE: VARIABLE_SHAPE_PLACES,
  LINE: VARIABLE_SHAPE_PLACES,
  POLYGON: VARIABLE_SHAPE_PLACES,
  STAR: VARIABLE_SHAPE_PLACES,
  STAMP: VARIABLE_SHAPE_PLACES,
  WASHI_TAPE: VARIABLE_SHAPE_PLACES,
  VECTOR: VARIABLE_SHAPE_PLACES.concat(["vectorNetwork"]),
  HIGHLIGHT: VARIABLE_SHAPE_PLACES.concat(["vectorNetwork"]),
  TEXT_PATH: VARIABLE_SHAPE_PLACES.concat(["vectorNetwork"]),
  TEXT: VARIABLE_SHAPE_PLACES.concat(["textDecorationColor"]),
  SECTION: VARIABLE_MOTION_PLACES.concat(["fills", "strokes"]),
  TABLE: VARIABLE_MOTION_PLACES.concat(["fills"]),
  STICKY: VARIABLE_MOTION_PLACES.concat(["fills", "text"]),
  SHAPE_WITH_TEXT: VARIABLE_MOTION_PLACES.concat(["fills", "strokes", "text"]),
  CONNECTOR: VARIABLE_MOTION_PLACES.concat(["strokes", "text", "textBackground"]),
  SLICE: VARIABLE_MOTION_PLACES,
  CODE_BLOCK: VARIABLE_MOTION_PLACES,
  WIDGET: VARIABLE_MOTION_PLACES,
  EMBED: VARIABLE_MOTION_PLACES,
  LINK_UNFURL: VARIABLE_MOTION_PLACES,
  MEDIA: VARIABLE_MOTION_PLACES,
  SLIDE_ROW: VARIABLE_MOTION_PLACES,
  SLIDE_GRID: VARIABLE_MOTION_PLACES,
  INTERACTIVE_SLIDE_ELEMENT: VARIABLE_MOTION_PLACES
};
const VARIABLE_STYLE_PLACES = {
  PAINT: ["boundVariables", "paints"],
  TEXT: ["boundVariables"],
  EFFECT: ["boundVariables", "effects"],
  GRID: ["boundVariables", "layoutGrids"],
  CUSTOM_ANIMATION: ["animationEntries"]
};
// Parts of a layer that are not among its children.
const VARIABLE_PART_PLACES = {
  TEXT_SUBLAYER: ["fills", "textDecorationColor"],
  LABEL_SUBLAYER: ["fills"],
  TABLE_CELL: ["fills", "text"]
};
const VARIABLE_PARTS = { text: "TEXT_SUBLAYER", textBackground: "LABEL_SUBLAYER" };
const VARIABLE_TEXT_RANGE_FIELDS = ["fills", "boundVariables", "textDecorationColor"];
// Not read: "animations" is a copy of the keyframes with the variables already replaced by their values, and
// "backgrounds" is the old name of "fills". Checked live 2026-12-23. A group and a page have only backgrounds.
function isVariableCopy(field, places) {
  return field === "animations" || field === "backgrounds" && places.indexOf("fills") !== -1;
}
// INVARIANT: these change without a documentchange event (local or remote, live 2026-12-23), so what was read of them
// is never kept: they are read again in the last check. So is every property that this tool does not know.
const VARIABLE_SILENT_FIELDS = ["animationStyles", "manualKeyframeTracks"];
// Layers where each place was seen to give an event when a variable is bound, here or by somebody else. Any other
// type is read whole in the last check.
const VARIABLE_EVENT_TYPES = [
  "FRAME", "COMPONENT", "COMPONENT_SET", "INSTANCE", "SLOT", "GROUP", "SECTION", "BOOLEAN_OPERATION", "RECTANGLE",
  "ELLIPSE", "LINE", "POLYGON", "STAR", "VECTOR", "TEXT"
];
const VARIABLE_FIELD_LABELS = { textRangeFills: "fills", vectorNetwork: "fills" };
// Properties of a layer that cannot keep a variable (the inferred ones are Figma's suggestions). explicitVariableModes
// is read on its own, and variableConsumptionMap names what boundVariables names. A property that is in none of these lists, so newer than them, is read too.
const VARIABLE_FREE_FIELDS = (
  "absoluteBoundingBox absoluteRenderBounds absoluteTransform annotations arcData attachedConnectors authorName " +
  "authorVisible autoRename availableInferredVariables backgroundStyleId blendMode booleanOperation " +
  "bottomLeftRadius bottomRightRadius canUpgradeToNativeBidiSupport characters children clipsContent code " +
  "codeLanguage complexStrokeProperties componentPropertyReferences connectorEnd connectorEndStrokeCap " +
  "connectorLineType connectorStart connectorStartStrokeCap constrainProportions constraints cornerRadius " +
  "cornerSmoothing counterAxisAlignContent counterAxisAlignItems counterAxisSizingMode counterAxisSpacing " +
  "dashPattern defaultVariant description descriptionMarkdown detachedInfo devStatus documentColorProfile " +
  "documentationLinks effectStyleId embedData expanded explicitVariableModes exportSettings exposedInstances " +
  "fillGeometry fillStyleId flowStartingPoints focusedNode focusedSlide fontName fontSize fontWeight " +
  "gridAutoTracks gridChildHorizontalAlign gridChildVerticalAlign gridColumnAnchorIndex gridColumnCount " +
  "gridColumnGap gridColumnSizes gridColumnSizingCSS gridColumnSpan gridItemsPositioning gridRowAnchorIndex " +
  "gridRowCount gridRowGap gridRowSizes gridRowSizingCSS gridRowSpan gridStyleId guides handleMirroring " +
  "hangingList hangingPunctuation hasMissingFont height horizontalPadding hyperlink id inferredAutoLayout " +
  "inferredVariables innerRadius instances interactiveSlideElementType isAsset isExposedInstance isMask " +
  "isPageDivider isSkippedSlide isWideWidth itemReverseZIndex itemSpacing key layoutAlign layoutGrow layoutMode " +
  "layoutPositioning layoutSizingHorizontal layoutSizingVertical layoutWrap leadingTrim letterSpacing " +
  "limitViolations lineHeight linkUnfurlData listSpacing locked mainComponent maskType masterComponent " +
  "maxHeight maxLines maxWidth mediaData minHeight minWidth name numColumns numRows numberOfFixedChildren " +
  "opacity openTypeFeatures overflowDirection overlayBackground overlayBackgroundInteraction " +
  "overlayPositionType overrides paddingBottom paddingLeft paddingRight paddingTop paragraphIndent " +
  "paragraphSpacing parent playbackSettings pointCount primaryAxisAlignItems primaryAxisSizingMode " +
  "prototypeStartNode relativeTransform remote removed resolvedVariableModes rotation scaleFactor scene3d " +
  "sectionContentsHidden selectedTextRange selection shapeType strokeAlign strokeBottomWeight strokeCap " +
  "strokeGeometry strokeJoin strokeLeftWeight strokeMiterLimit strokeRightWeight strokeStyleId strokeTopWeight " +
  "strokeWeight strokesIncludedInLayout stuckNodes stuckTo targetAspectRatio textAlignHorizontal " +
  "textAlignVertical textAutoResize textCase textDecoration textDecorationOffset textDecorationSkipInk " +
  "textDecorationStyle textDecorationThickness textPathStartData textStyleId textTruncation textWrapStyle " +
  "timelines topLeftRadius topRightRadius transform3d transformModifiers transformOrigin type " +
  "variableConsumptionMap variableWidthStrokeProperties variantGroupProperties variantProperties vectorPaths verticalPadding visible " +
  "widgetId widgetSyncedState width x y"
).split(" ");

function shortName(name) {
  const text = String(name);
  return text.length > DELETE_VARIABLES_NAME_MAX ? text.slice(0, DELETE_VARIABLES_NAME_MAX) + "…" : text;
}

// Calls onRef(id) for every variable or collection named anywhere inside a value read from Figma, by its place
// ("variableId") or by how its id looks. Throws at a value it cannot look into: not understood is not unused.
function eachVariableRef(value, onRef) {
  const kind = typeof value;
  if (value === null || kind === "undefined" || kind === "number" || kind === "boolean") return;
  if (kind === "string") {
    if (/^Variable(Collection)?I[Dd]:/.test(value)) onRef(value);
    return;
  }
  if (kind !== "object") throw new Error(kind === "symbol" ? "mixed values" : "a " + kind + ", which this tool does not know");
  if (Array.isArray(value)) {
    value.forEach(function (item) { eachVariableRef(item, onRef); });
    return;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && Object.getPrototypeOf(proto) !== null) throw new Error("an object that is not plain data, which this tool does not know");
  if (value.type === "VARIABLE_ALIAS") {
    if (typeof value.id !== "string") throw new Error("a variable without an id");
    onRef(value.id);
    return;
  }
  Object.keys(value).forEach(function (key) {
    const inner = value[key];
    eachVariableRef(key, onRef);
    if ((key === "variableId" || key === "variableCollectionId") && typeof inner === "string") onRef(inner);
    else eachVariableRef(inner, onRef);
  });
}

function requestedTargets(list, param) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new Error("Invalid " + param + " parameter: pass a list of {id, name}");
  return list.map(function (item, i) {
    if (!item || typeof item.id !== "string" || !item.id || typeof item.name !== "string" || !item.name) {
      throw new Error("Missing id or name in " + param + "[" + i + "]: both are needed. Nothing was deleted");
    }
    return item;
  });
}

async function readLocalVariables(ms) {
  const read = await withinTime(Promise.all([
    figma.variables.getLocalVariableCollectionsAsync(), figma.variables.getLocalVariablesAsync()
  ]), ms, "reading the variables of the file");
  return { collections: read[0].slice(), variables: read[1].slice() };
}

// What was asked for, found by id in this file and with the name it has here. Any mismatch refuses everything.
async function matchTargets(wanted, local, deadline) {
  const problems = [];
  const describe = async function (kind, item) {
    const get = kind === "collection" ? "getVariableCollectionByIdAsync" : "getVariableByIdAsync";
    let found = null;
    try {
      found = await withinTime(figma.variables[get](item.id), deadline - Date.now(), kind + " " + item.id);
    } catch (error) {
      found = null;
    }
    return found && found.remote
      ? `${kind} ${item.id} ("${shortName(found.name)}") comes from a library: delete it in the library's own file`
      : `${kind} ${item.id} ("${shortName(item.name)}") is not in this file`;
  };
  const match = async function (kind, list, all) {
    const found = [];
    for (const item of list) {
      const target = all.filter(function (one) { return one.id === item.id; })[0];
      if (!target) problems.push(await describe(kind, item));
      else if (target.remote) problems.push(`${kind} ${item.id} comes from a library: delete it in the library's own file`);
      else if (target.name !== item.name) {
        problems.push(`${kind} ${item.id} is named "${shortName(target.name)}" here, not "${shortName(item.name)}"`);
      } else if (found.indexOf(target) === -1) found.push(target);
    }
    return found;
  };
  const collections = await match("collection", wanted.collections, local.collections);
  const listed = await match("variable", wanted.variables, local.variables);
  collections.forEach(function (collection) {
    if (collection.isExtension) problems.push(`collection ${collection.id} ("${shortName(collection.name)}") extends another collection: this tool does not delete extended collections`);
    local.collections.forEach(function (other) {
      if (other.id !== collection.id && (other.parentVariableCollectionId === collection.id || other.rootVariableCollectionId === collection.id)) {
        problems.push(`collection ${collection.id} ("${shortName(collection.name)}") is extended by "${shortName(other.name)}" (${other.id})`);
      }
    });
  });
  if (problems.length) throw new Error("NOT_MATCHED: nothing was deleted. " + problems.join("; "));
  const whole = collections.map(function (collection) { return collection.id; });
  const variables = local.variables.filter(function (variable) {
    return whole.indexOf(variable.variableCollectionId) !== -1 || listed.indexOf(variable) !== -1;
  });
  return {
    collections: collections,
    listed: listed.filter(function (variable) { return whole.indexOf(variable.variableCollectionId) === -1; }),
    variables: variables
  };
}

// EXTERNAL: what comes back from a library names a variable of this file by its key ("VariableID:<key>/1:2"), not by its id.
function targetLookup(targets) {
  const byId = {};
  const byKey = {};
  targets.forEach(function (target) {
    byId[target.id] = target;
    if (target.key) byKey[target.key] = target;
  });
  return function (id) {
    if (Object.prototype.hasOwnProperty.call(byId, id)) return byId[id];
    const key = /^[A-Za-z]+:([^/]+)\//.exec(id);
    return key && Object.prototype.hasOwnProperty.call(byKey, key[1]) ? byKey[key[1]] : null;
  };
}

// Calls onRef(field, target) for what is named inside a value and find() knows.
function createRefReader(find, onRef) {
  const value = function (field, read) {
    eachVariableRef(read, function (id) {
      const target = find(id);
      if (target) onRef(VARIABLE_FIELD_LABELS[field] || field, target);
    });
  };
  return {
    value: value,
    // One entry per bound field, under the field's own name.
    bound: function (bindings) {
      Object.keys(bindings || {}).forEach(function (key) { value(key, bindings[key]); });
    }
  };
}

function targetFinder(targets) {
  const variableOf = targetLookup(targets.variables);
  const collectionOf = targetLookup(targets.collections);
  return function (id) { return variableOf(id) || collectionOf(id); };
}

function createUsageReport(targets) {
  const collectionOf = targetLookup(targets.collections);
  const report = {
    find: targetFinder(targets),
    totals: { layers: 0, pages: 0, styles: 0, variables: 0, collections: 0 },
    uses: [], usesOmitted: 0, usersOf: {}, fieldsOfUser: {}, // fieldsOfUser: also the uses that do not fit in the list
    checked: { pages: 0, pagesInFile: figma.root.children.length, layers: 0, styles: 0, variables: 0 },
    notChecked: [], notCheckedCount: 0
  };
  let chars = 0;
  report.missed = function (what, error) {
    report.notCheckedCount++;
    if (report.notChecked.length < DELETE_VARIABLES_MAX_UNCHECKED) {
      report.notChecked.push(what + ": " + (typeof error === "string" ? error : errorText(error)));
    }
  };
  report.inUse = function () { return Object.keys(report.totals).some(function (kind) { return report.totals[kind] > 0; }); };
  // Collects the uses of one layer, style, variable or collection, and counts it once.
  report.user = function (total, about) {
    const uses = [];
    const seen = {};
    const add = function (field, target, mode) {
      const id = field + " " + target.id;
      if (seen[id]) return;
      seen[id] = true;
      if (!seen[target.id]) report.usersOf[target.id] = (report.usersOf[target.id] || 0) + 1;
      seen[target.id] = true;
      const use = { field: field };
      use[collectionOf(target.id) === target ? "collection" : "variable"] = shortName(target.name);
      if (mode) use.mode = mode;
      uses.push(use);
    };
    const reader = createRefReader(report.find, function (field, target) { add(field, target); });
    return {
      value: reader.value,
      bound: reader.bound,
      // What readKeptPlaces found before: [[field, id of the target]].
      again: function (refs) {
        refs.forEach(function (ref) {
          const target = report.find(ref[1]);
          if (target) add(ref[0], target);
        });
      },
      modes: function (modes) {
        Object.keys(modes || {}).forEach(function (id) {
          const collection = collectionOf(id);
          if (!collection) return;
          const mode = collection.modes.filter(function (m) { return m.modeId === modes[id]; })[0];
          add("explicitVariableModes", collection, mode ? mode.name : modes[id]);
        });
      },
      end: function () {
        if (!uses.length) return;
        report.totals[total]++;
        const row = Object.assign({}, about(), { uses: uses });
        report.fieldsOfUser[row.id] = seen;
        const size = JSON.stringify(row).length + 1;
        if (report.uses.length && chars + size > DELETE_VARIABLES_USES_BUDGET) report.usesOmitted++;
        else {
          chars += size;
          report.uses.push(row);
        }
      }
    };
  };
  return report;
}

// The places of the table: kept (Figma tells when they change) and silent; and any property Figma has that no list
// here knows. Its names come from the prototype.
const variableFieldsOfType = {};
function variableFieldsOf(object, type) {
  const cached = variableFieldsOfType[type];
  if (cached) return cached;
  const known = Object.prototype.hasOwnProperty.call(VARIABLE_PLACES, type);
  const places = known ? VARIABLE_PLACES[type] : [];
  const extra = [];
  let proto = Object.getPrototypeOf(object);
  while (proto && Object.getPrototypeOf(proto)) {
    Object.getOwnPropertyNames(proto).forEach(function (name) {
      const property = Object.getOwnPropertyDescriptor(proto, name);
      if (!property.get && typeof property.value === "function") return;
      if (places.indexOf(name) === -1 && VARIABLE_FREE_FIELDS.indexOf(name) === -1 && extra.indexOf(name) === -1) extra.push(name);
    });
    proto = Object.getPrototypeOf(proto);
  }
  const fields = {
    known: known,
    events: VARIABLE_EVENT_TYPES.indexOf(type) !== -1,
    kept: places.filter(function (field) { return VARIABLE_SILENT_FIELDS.indexOf(field) === -1 && !isVariableCopy(field, places); }),
    silent: places.filter(function (field) { return VARIABLE_SILENT_FIELDS.indexOf(field) !== -1; }),
    extra: extra
  };
  fields.unused = { fields: fields, refs: [] };
  variableFieldsOfType[type] = fields;
  return fields;
}

// read(field, work) runs work and reports the field as not checked if it throws. The caller reads apart (skip).
function readVariablePlaces(object, places, user, read, skip) {
  const hasRanges = typeof object.getStyledTextSegments === "function";
  places.forEach(function (field) {
    if (field === skip) return;
    read(field, function () {
      if (!(field in object)) return;
      const value = object[field];
      if (typeof value === "symbol" && (hasRanges && VARIABLE_TEXT_RANGE_FIELDS.indexOf(field) !== -1 ||
        field === "fills" && places.indexOf("vectorNetwork") !== -1)) return;
      if (field === "boundVariables") user.bound(value);
      else if (!VARIABLE_PARTS[field]) user.value(field, value);
      else if (value) readVariablePlaces(value, VARIABLE_PART_PLACES[VARIABLE_PARTS[field]], user, read);
    });
  });
  if (!hasRanges) return;
  read("text ranges", function () {
    object.getStyledTextSegments(VARIABLE_TEXT_RANGE_FIELDS).forEach(function (segment) {
      user.value("fills", segment.fills);
      user.value("textDecorationColor", segment.textDecorationColor);
      user.bound(segment.boundVariables);
    });
  });
}

function isVariant(node, type) {
  return type === "COMPONENT" && node.parent && node.parent.type === "COMPONENT_SET";
}

// The places whose changes Figma tells of. withOutline: also the regions of a vector, slow to read for a big drawing.
function readKeptPlaces(node, type, fields, user, read, withOutline) {
  // EXTERNAL: a variant throws when its definitions are read; its set has them.
  const variant = isVariant(node, type);
  readVariablePlaces(node, fields.kept.filter(function (field) {
    return !(variant && field === "componentPropertyDefinitions");
  }), user, read, withOutline ? null : "vectorNetwork");
  if (type === "TABLE") {
    read("cells", function () {
      for (let row = 0; row < node.numRows; row++) {
        for (let column = 0; column < node.numColumns; column++) {
          readVariablePlaces(node.cellAt(row, column), VARIABLE_PART_PLACES.TABLE_CELL, user, read);
        }
      }
    });
  }
}

// ── What a check keeps from one call to the next ──
// known: id of a layer → { fields of its type, refs: [[field, id of the target]] found in its kept places }.
// INVARIANT: only layers read whole, without an error, of a type in VARIABLE_EVENT_TYPES, and that Figma has not said
// to have changed since. All the rest is read in the last check. Lives in memory: closing the plugin throws it away.
let variableCheck = null;

function dropVariableCheck() {
  if (!variableCheck) return;
  variableCheck.dropped = true;
  figma.off("documentchange", variableCheck.onChange);
  variableCheck = null;
}

// INVARIANT: true only when Figma has told of every change made before this call. No wait of a fixed time proves it, so it
// leaves a mark of its own in the file, that nobody sees, and waits until Figma tells of it. Only for a real delete.
// The caller clears the mark at the end: cleared between two marks, Figma's word of the clearing would pass for the second.
async function hearEveryChange(check, deadline, stillWanted, progress) {
  const before = check.marksHeard;
  const markedAt = Date.now();
  // WHY: goes on as soon as the mark is heard. A turn can take up to a minute if the UI does not answer.
  const heard = new Promise(function (resolve) { check.onMark = resolve; });
  progress.marks = (progress.marks || 0) + 1;
  figma.root.setPluginData(DELETE_VARIABLES_MARK, Date.now() + " " + progress.marks);
  while (check.marksHeard === before) {
    if (Date.now() - markedAt >= DELETE_VARIABLES_LATE_EVENT_MS) lateTimerAt = Date.now();
    if (Date.now() >= deadline) return false;
    // giveTurn and nothing more: the turn left behind ends later, and may not touch the check then
    await Promise.race([heard, giveTurn()]);
    stillWanted();
  }
  return true;
}

function layerOfId(id) {
  return id.slice(id.lastIndexOf(";") + 1);
}

// Needs every page loaded: without that Figma does not tell of changes.
function variableCheckFor(key) {
  if (variableCheck && (variableCheck.key !== key || Date.now() - variableCheck.usedAt > DELETE_VARIABLES_KEEP_MS)) dropVariableCheck();
  if (!variableCheck) {
    const check = { key: key, usedAt: 0, dropped: false, calls: 0, spentMs: 0, known: new Map(), changes: 0, changed: new Map(), marksHeard: 0, onMark: null, lastCheckMs: 0 };
    check.onChange = function (event) {
      if (Date.now() - check.usedAt > DELETE_VARIABLES_KEEP_MS && variableCheck === check) return dropVariableCheck();
      check.changes++;
      // Changes of styles come too, without a layer: styles are read in every last check.
      event.documentChanges.forEach(function (change) {
        if (change.id === figma.root.id) check.marksHeard++;
        else if (change.node) check.changed.set(change.id, change.node);
      });
      if (check.onMark && event.documentChanges.some(function (change) { return change.id === figma.root.id; })) check.onMark();
    };
    figma.on("documentchange", check.onChange);
    variableCheck = check;
  }
  variableCheck.usedAt = Date.now();
  return variableCheck;
}

// Forgets what changed. A layer inside an instance ("I1:2;5:5") follows the instance and the layer it comes from, and
// Figma does not always name it: it is forgotten when any of the layers in its id changed.
function forgetChanged(check) {
  if (!check.changed.size) return;
  const layers = new Set();
  check.changed.forEach(function (node, id) {
    check.known.delete(id);
    layers.add(layerOfId(id));
  });
  check.changed.clear();
  check.known.forEach(function (kept, id) {
    if (id.charAt(0) !== "I") return;
    if (id.slice(1).split(";").some(function (part) { return layers.has(part); })) check.known.delete(id);
  });
}

// WHY: vectorNetwork builds every point of the drawing (58 ms for 3,000, live 2026-12-23). Figma's JSON of the layer
// lists only the regions with a fill of their own (1 ms). Copies in instances are read one by one: Figma's API refuses
// to change the regions of a copy, but that nobody can do it from the editor is not proven.
async function readOutline(node, user, deadline) {
  let regions = null;
  if (typeof node.exportAsync === "function") {
    try {
      const json = await withinTime(node.exportAsync({ format: "JSON_REST_V1" }), deadline - Date.now(), "regions");
      const layer = json.document;
      if (layer.id === node.id && layer.type === "VECTOR" && (layer.fillOverrideTable || typeof node.fills !== "symbol")) {
        regions = layer.fillOverrideTable || {};
      }
    } catch (error) {
      if (Date.now() >= deadline) throw error;
    }
  }
  user.value("vectorNetwork", regions || node.vectorNetwork);
}

// The long part: reads the layers that are not known yet, with pauses. False when time ran out first.
async function readLayersToKeep(check, find, deadline, turn, at) {
  const pages = figma.root.children.slice();
  let sliceEnd = Date.now() + DELETE_VARIABLES_SLICE_MS;
  for (at.pages = 0; at.pages < pages.length; at.pages++) {
    let nodes = [];
    try {
      nodes = pages[at.pages].findAll(function () { return true; });
    } catch (error) {
      continue; // the last check reads it again, and says so
    }
    for (const node of nodes) {
      const now = Date.now();
      if (now >= deadline) return false;
      if (now >= sliceEnd) {
        await turn();
        sliceEnd = Date.now() + DELETE_VARIABLES_SLICE_MS;
      }
      try {
        const id = node.id;
        if (check.known.has(id)) continue;
        const type = node.type;
        const fields = variableFieldsOf(node, type);
        if (!fields.events) continue;
        const refs = [];
        const user = createRefReader(find, function (field, target) { refs.push([field, target.id]); });
        const changes = check.changes;
        readKeptPlaces(node, type, fields, user, function (field, work) { work(); }, false);
        if (fields.kept.indexOf("vectorNetwork") !== -1) await readOutline(node, user, deadline);
        if (check.changes === changes) check.known.set(id, refs.length ? { fields: fields, refs: refs } : fields.unused);
      } catch (error) {
        // Not kept: the last check reads it again, and says what could not be read.
      }
    }
  }
  return Date.now() < deadline;
}

function isEmptyValue(value) {
  if (value === null || value === undefined) return true;
  if (typeof value !== "object") return false;
  if (Array.isArray(value)) return value.length === 0;
  for (const key in value) return false;
  return true;
}

// WHY: the last check before a delete stops Figma, and nearly every layer has nothing to say in it.
function hasNothingNew(node, kept, withModes) {
  const fields = kept.fields;
  if (kept.refs.length || fields.extra.length) return false;
  for (let i = 0; i < fields.silent.length; i++) {
    if (!isEmptyValue(node[fields.silent[i]])) return false;
  }
  return !withModes || isEmptyValue(node.explicitVariableModes);
}

function readLayerNow(node, page, report, check, withModes) {
  const kept = check.known.get(node.id);
  if (kept && hasNothingNew(node, kept, withModes)) return;
  const type = node.type;
  const isPage = type === "PAGE";
  const where = function () { return `${type} ${node.id} on page "${shortName(page.name)}"`; };
  const user = report.user(isPage ? "pages" : "layers", function () {
    const about = { kind: isPage ? "page" : "layer", id: node.id, name: shortName(node.name) };
    if (!isPage) Object.assign(about, { type: type, page: shortName(page.name) });
    return about;
  });
  const read = function (field, work) {
    try {
      work();
    } catch (error) {
      report.missed(`${field} of ${where()}`, error);
    }
  };
  const fields = variableFieldsOf(node, type);
  if (!fields.known) report.missed(where(), "a type of layer this tool does not know");
  if (kept) user.again(kept.refs);
  else readKeptPlaces(node, type, fields, user, read, true);
  fields.silent.concat(fields.extra).forEach(function (field) {
    read(field, function () { user.value(field, node[field]); });
  });
  if (withModes) read("explicitVariableModes", function () { user.modes(node.explicitVariableModes); });
  user.end();
}

// Everything that can use the targets, as it is now. turn === null reads without giving control back, so nothing in the
// file can change until the caller goes on. False when time ran out first.
async function readVariableUses(report, targets, local, styles, check, deadline, turn, times) {
  let startedAt = Date.now();
  const own = {};
  targets.variables.concat(targets.collections).forEach(function (target) { own[target.id] = true; });

  styles.forEach(function (style) {
    const user = report.user("styles", function () { return { kind: "style", id: style.id, name: shortName(style.name), type: style.type }; });
    const known = Object.prototype.hasOwnProperty.call(VARIABLE_STYLE_PLACES, style.type);
    if (!known) report.missed(`style ${style.id}`, `${style.type}, a type of style this tool does not know`);
    else {
      readVariablePlaces(style, VARIABLE_STYLE_PLACES[style.type], user, function (field, work) {
        try {
          work();
        } catch (error) {
          report.missed(`${field} of style ${style.id}`, error);
        }
      });
      report.checked.styles++;
    }
    user.end();
  });
  times.styles = Date.now() - startedAt;
  startedAt = Date.now();

  const collectionName = {};
  local.collections.forEach(function (collection) { collectionName[collection.id] = shortName(collection.name); });
  local.variables.forEach(function (variable) {
    if (own[variable.id]) return;
    const user = report.user("variables", function () {
      return { kind: "variable", id: variable.id, name: shortName(variable.name), collection: collectionName[variable.variableCollectionId] };
    });
    try {
      user.value("alias", variable.valuesByMode);
      report.checked.variables++;
    } catch (error) {
      report.missed(`variable ${variable.id}`, error);
    }
    user.end();
  });
  local.collections.forEach(function (collection) {
    if (own[collection.id]) return;
    const user = report.user("collections", function () { return { kind: "collection", id: collection.id, name: shortName(collection.name) }; });
    try {
      const overrides = collection.variableOverrides || {};
      Object.keys(overrides).forEach(function (id) {
        user.value("variableOverrides", { variableId: id });
        user.value("variableOverrides", overrides[id]);
      });
    } catch (error) {
      report.missed(`collection ${collection.id}`, error);
    }
    user.end();
  });
  targets.collections.forEach(function (collection) {
    const missing = collection.variableIds.filter(function (id) { return !own[id]; });
    if (missing.length) report.missed(`collection ${collection.id}`, "it lists variables that Figma does not return: " + missing.slice(0, 5).join(", ") + (missing.length > 5 ? ` and ${missing.length - 5} more` : ""));
  });
  times.variables = Date.now() - startedAt;
  startedAt = Date.now();

  const withModes = targets.collections.length > 0;
  const pages = figma.root.children.slice();
  report.checked.pagesInFile = pages.length;
  let sliceEnd = Date.now() + DELETE_VARIABLES_SLICE_MS;
  let paused = false;
  for (const page of pages) {
    let nodes;
    try {
      readLayerNow(page, page, report, check, withModes);
      nodes = page.findAll(function () { return true; });
    } catch (error) {
      report.missed(`page "${shortName(page.name)}" (${page.id})`, error);
      continue;
    }
    for (const node of nodes) {
      const now = Date.now();
      if (now >= deadline) return false;
      if (turn && now >= sliceEnd) {
        await turn();
        paused = true;
        sliceEnd = Date.now() + DELETE_VARIABLES_SLICE_MS;
      }
      try {
        // WHY: only a pause lets somebody remove a layer. Without one, a layer that can't be read was not checked.
        if (paused && node.removed === true) continue;
        readLayerNow(node, page, report, check, withModes);
        report.checked.layers++;
      } catch (error) {
        report.missed(`a layer on page "${shortName(page.name)}" (${page.id})`, error);
      }
    }
    report.checked.pages++;
  }
  times.lastLayers = Date.now() - startedAt;
  return Date.now() < deadline;
}

async function loadPagesForVariables(deadline) {
  const unloaded = {};
  for (const page of figma.root.children.slice()) {
    const left = deadline - Date.now();
    if (left <= 0) {
      unloaded[page.id] = "not loaded: time limit reached";
      continue;
    }
    try {
      await withinTime(Promise.resolve(loadIfPage(page)), left, "loading it");
    } catch (error) {
      unloaded[page.id] = "not loaded: " + errorText(error);
    }
  }
  return unloaded;
}

// Styles, variables and collections as they are at one moment. Read one after the other, a style made in between would
// be missed. EXTERNAL: Figma answers all of these in the same turn, before an answer of its storage asked first; if that
// one comes before, it did not, and `together` is false (also in a hidden tab, live 2026-12-24). A turn of the UI can't
// take its place: how long it takes next to these reads was not measured.
// INVARIANT: it does not wait for the storage: what is made after the reads and before the delete would not be seen.
async function readStylesAndVariables(deadline) {
  const getters = ["getLocalPaintStylesAsync", "getLocalTextStylesAsync", "getLocalEffectStylesAsync", "getLocalGridStylesAsync"];
  if (typeof figma.getLocalCustomAnimationStylesAsync === "function") getters.push("getLocalCustomAnimationStylesAsync");
  const state = { styles: [], unread: [], local: null, together: true, storage: null };
  let reading = true;
  const waited = function () { if (reading) state.together = false; };
  state.storage = figma.clientStorage.getAsync(DELETE_VARIABLES_MARK);
  state.storage.then(waited, waited);
  const read = await withinTime(Promise.all([readLocalVariables(deadline - Date.now())].concat(getters.map(function (getter) {
    return figma[getter]().then(null, function (error) { return { error: error }; });
  }))), deadline - Date.now(), "reading the styles of the file");
  reading = false;
  state.local = read[0];
  getters.forEach(function (getter, k) {
    const styles = read[k + 1];
    if (Array.isArray(styles)) styles.forEach(function (style) { state.styles.push(style); });
    else state.unread.push([getter.slice("getLocal".length, -"Async".length), styles.error]);
  });
  return state;
}

const NOT_THE_SAME_MOMENT = "Figma did not give the styles and the variables at the same moment, so one could have changed in between. Call again when nobody is changing the file";

// A read only to know if `together` can be trusted now: the storage does not answer at times, or late, and then its silence
// proves nothing. It can wait, because what it reads is not used. Gives the reason if it can't be trusted, or null.
async function whyMomentIsUnknown(deadline) {
  let why = null;
  for (let i = 0; i < DELETE_VARIABLES_FINAL_READS; i++) {
    const state = await readStylesAndVariables(deadline);
    const readAt = Date.now();
    try {
      await withinTime(state.storage, Math.min(DELETE_VARIABLES_STORAGE_MS, deadline - readAt), "storage");
    } catch (error) {
      if (Date.now() >= deadline) throw new Error("reading the styles of the file: time limit reached");
      return "Figma's storage does not answer, so it can't be known if styles and variables are read at the same moment. Call again, with the file's tab in front if it goes on";
    }
    if (state.together && Date.now() - readAt <= DELETE_VARIABLES_STORAGE_LATE_MS) return null;
    why = state.together
      ? "Figma's storage answers too late, so it can't be known if styles and variables are read at the same moment. Call again, with the file's tab in front if it goes on"
      : NOT_THE_SAME_MOMENT;
  }
  return why;
}

async function publishStatusOf(collection, deadline) {
  try {
    return await withinTime(collection.getPublishStatusAsync(), Math.min(5000, deadline - Date.now()), "publish status");
  } catch (error) {
    return "unknown";
  }
}

function describeTargets(targets, usersOf, statuses) {
  const rows = [];
  let chars = 0;
  let omitted = 0;
  targets.variables.forEach(function (variable) {
    const row = [variable.id, shortName(variable.name), variable.resolvedType, variable.variableCollectionId, usersOf[variable.id] || 0];
    const size = JSON.stringify(row).length + 1;
    if (rows.length && chars + size > DELETE_VARIABLES_ROWS_BUDGET) omitted++;
    else {
      chars += size;
      rows.push(row);
    }
  });
  const out = {
    collections: targets.collections.map(function (collection) {
      return {
        id: collection.id, name: shortName(collection.name),
        modes: collection.modes.map(function (mode) { return { modeId: mode.modeId, name: mode.name }; }),
        variables: targets.variables.filter(function (variable) { return variable.variableCollectionId === collection.id; }).length,
        publishStatus: statuses[collection.id]
      };
    }),
    variableCount: targets.variables.length,
    variableColumns: ["id", "name", "type", "collectionId", "users"],
    variables: rows
  };
  if (omitted) out.variablesOmitted = omitted;
  return out;
}

function localCounts(local) {
  return { collections: local.collections.length, variables: local.variables.length };
}

// What is really gone, from a new read of the file.
function deletedOf(targets, local) {
  const here = {};
  local.collections.concat(local.variables).forEach(function (one) { here[one.id] = true; });
  const split = function (list) {
    const row = function (one) { return { id: one.id, name: one.name }; };
    return {
      gone: list.filter(function (one) { return !here[one.id]; }).map(row),
      left: list.filter(function (one) { return here[one.id]; }).map(row)
    };
  };
  return { collections: split(targets.collections), variables: split(targets.variables) };
}

// The connection the commands come in and the answers go out by. The UI says when it is lost.
let connectionLosses = 0;

function connectionLost() {
  connectionLosses++;
  dropVariableCheck();
}

const DELETE_VARIABLES_CODE = /^(WRONG_FILE|NOT_MATCHED|NOT_CHECKED|IN_USE|CALLER_GONE|NOT_DELETED|PARTLY_DELETED|NOT_CONFIRMED|Missing |Invalid )/;

// INVARIANT: every error starts with one of the codes above. The MCP tool takes any other for one of the connection,
// and says that it does not know if the delete happened.
async function deleteVariables(params) {
  const progress = { deleting: false };
  try {
    return await runDeleteVariables(params, progress);
  } catch (error) {
    const text = errorText(error);
    if (DELETE_VARIABLES_CODE.test(text)) throw error;
    throw new Error((progress.deleting ? "NOT_CONFIRMED: something may have been deleted. " : "NOT_CHECKED: nothing was deleted. ") + text);
  }
}

async function runDeleteVariables(params, progress) {
  assertVariablesApi();
  const p = params || {};
  if (!p.fileKey) throw new Error("Missing fileKey parameter: say in which file to delete");
  checkExpectedFile({ expectedFileKey: p.fileKey });
  const wanted = { collections: requestedTargets(p.collections, "collections"), variables: requestedTargets(p.variables, "variables") };
  if (!wanted.collections.length && !wanted.variables.length) {
    throw new Error("Missing collections or variables parameter: pass what to delete as a list of {id, name}");
  }
  // WHY: hidden layers inside instances count too, in every read of this command.
  const previousSkip = figma.skipInvisibleInstanceChildren;
  figma.skipInvisibleInstanceChildren = false;
  try {
    return await checkAndDeleteVariables(p, wanted, progress);
  } finally {
    figma.skipInvisibleInstanceChildren = previousSkip;
    if (progress.marks) figma.root.setPluginData(DELETE_VARIABLES_MARK, "");
  }
}

function variableCheckKey(targets) {
  return JSON.stringify([targets.collections, targets.variables].map(function (list) {
    return list.map(function (one) { return one.id; }).sort();
  }));
}

async function checkAndDeleteVariables(p, wanted, progress) {
  const dryRun = p.dryRun !== false;
  const allowInUse = p.allowInUse === true;
  const seconds = Math.min(Math.max(Number(p.timeLimitSeconds) || DELETE_VARIABLES_DEFAULT_SECONDS, 1), DELETE_VARIABLES_MAX_SECONDS);
  const startedAt = Date.now();
  const deadline = startedAt + seconds * 1000;
  const lossesAtStart = connectionLosses;
  const times = {};
  let stageAt = startedAt;
  const stage = function (name) {
    const now = Date.now();
    times[name] = (times[name] || 0) + now - stageAt;
    stageAt = now;
  };
  let check = null;
  const stillWanted = function () {
    if (connectionLosses !== lossesAtStart) {
      throw new Error("CALLER_GONE: nothing was deleted. The plugin lost its connection during the check, so nobody would get the answer");
    }
    if (check && check.dropped) throw new Error("NOT_CHECKED: nothing was deleted. Another check took the place of this one: call again");
  };
  // Lets Figma attend the person and tell what changed.
  let waitedMs = 0;
  const turn = async function () {
    const waitStart = Date.now();
    await giveTurn();
    waitedMs += Date.now() - waitStart;
    stillWanted();
    if (check) forgetChanged(check);
  };

  // Before loading any page: a wrong id or name should fail at once.
  const initial = await readLocalVariables(deadline - Date.now());
  const found = await matchTargets(wanted, initial, deadline);
  const owners = found.collections.map(function (collection) { return collection.id; })
    .concat(found.listed.map(function (variable) { return variable.variableCollectionId; }));
  const statuses = {};
  for (const collection of initial.collections) {
    if (owners.indexOf(collection.id) !== -1) statuses[collection.id] = await publishStatusOf(collection, deadline);
  }
  stage("findTargets");
  const published = Object.keys(statuses).filter(function (id) { return statuses[id] !== "UNPUBLISHED"; });
  const answerFor = function (targets, report, complete) {
    return {
      dryRun: dryRun,
      file: { fileKey: figma.fileKey, name: figma.root.name },
      target: describeTargets(targets, report.usersOf, statuses),
      inUse: report.inUse(),
      users: report.totals,
      uses: report.uses,
      complete: complete,
      checked: report.checked,
      notVisible: "This only sees the open file. Other files and branches that use these variables from a library are not checked" +
        (published.length ? `; publish status here: ${published.map(function (id) { return id + " " + statuses[id]; }).join(", ")}, so other files may use them` : "; Figma says these collections are not published") + ".",
      scanMs: Date.now() - startedAt,
      timesMs: times,
      figmaHidden: timersAreLate()
        ? "Figma's tab is hidden behind another. Figma then tells of changes up to a minute late, so " + (dryRun
          ? "a change of the last minute may be missing here; the real delete waits until it has heard of all of them"
          : "a real delete can take a minute more") + ". With the file in front it is faster"
        : undefined
    };
  };
  const refuse = function (refusal, answer, local) {
    if (dryRun) return Object.assign(answer, { canDelete: false, refusedBecause: refusal, before: localCounts(local) });
    throw new Error(refusal + ". Nothing was deleted. " + JSON.stringify(answer));
  };
  // Time ran out. What was checked stays for the next call.
  const outOfTime = `: time limit reached (${seconds} s)`;
  const unfinished = function (targets, local, at, why) {
    const report = createUsageReport(targets);
    let layersInUse = 0;
    if (check) {
      check.spentMs += Date.now() - startedAt;
      check.known.forEach(function (kept) { if (kept.refs.length) layersInUse++; });
    }
    const progressNow = { calls: check ? check.calls : 0, pages: at, pagesInFile: figma.root.children.length, layersKept: check ? check.known.size : 0, layersInUseSoFar: layersInUse };
    return refuse(`NOT_CHECKED: the check is not finished, ${why}. Call again with the same parameters: it goes on from here`,
      Object.assign(answerFor(targets, report, false), { unfinished: true, inUse: layersInUse > 0, checked: progressNow }), local);
  };

  const unloaded = await loadPagesForVariables(deadline);
  await turn(); // lets a lost connection be heard of
  const notLoaded = Object.keys(unloaded);
  if (notLoaded.length) {
    const report = createUsageReport(found);
    figma.root.children.forEach(function (page) {
      if (unloaded[page.id]) report.missed(`page "${shortName(page.name)}" (${page.id})`, unloaded[page.id]);
      else report.checked.pages++;
    });
    stage("loadPages");
    if (Date.now() >= deadline) return unfinished(found, initial, 0, `${notLoaded.length} page(s) not loaded${outOfTime}`);
    return refuse(`NOT_CHECKED: ${notLoaded.length} page(s) could not be loaded, and not checked is not unused`,
      Object.assign(answerFor(found, report, false), { notChecked: report.notChecked, notCheckedCount: report.notCheckedCount }), initial);
  }
  await withinTime(figma.loadAllPagesAsync(), deadline - Date.now(), "loading the pages");
  stage("loadPages");

  check = variableCheckFor(variableCheckKey(found));
  check.calls++;
  forgetChanged(check);
  const at = { pages: 0 };
  const read = await readLayersToKeep(check, targetFinder(found), deadline, turn, at);
  check.usedAt = Date.now();
  stage("layers");
  if (!read) return unfinished(found, initial, at.pages, `${at.pages} of ${figma.root.children.length} pages read${outOfTime}`);

  const unknownMoment = await whyMomentIsUnknown(deadline);
  stage("listStylesAndVariables");
  if (unknownMoment && !dryRun) return refuse("NOT_CHECKED: " + unknownMoment, answerFor(found, createUsageReport(found), false), initial);

  if (dryRun) {
    const eventsUntil = Math.min(Date.now() + DELETE_VARIABLES_EVENT_MS + LATE_TIMER_MS, deadline);
    let waited = false;
    setTimeout(function () { waited = true; }, DELETE_VARIABLES_EVENT_MS);
    while (!waited && !timersAreLate() && Date.now() < eventsUntil) await turn();
    if (!waited && Date.now() < deadline) lateTimerAt = Date.now();
    stage("events");
  }
  // INVARIANT: when deleting, nothing waits from the mark on but this read, and a read that has to be repeated repeats the
  // mark too: Figma may not have told of what was bound during the first.
  let state = null;
  for (let i = 0; i < DELETE_VARIABLES_FINAL_READS && !(state && state.together); i++) {
    if (!dryRun) {
      // WHY: gives up in time for the last check. Started without time enough, it would stop Figma for nothing.
      const heard = await hearEveryChange(check, deadline - check.lastCheckMs, stillWanted, progress);
      stage("events");
      if (!heard) {
        return unfinished(found, initial, at.pages, `every layer was read, but Figma has not told yet what changed since, and there is no time left in this call for the last check${check.lastCheckMs ? ` (about ${Math.ceil(check.lastCheckMs / 1000)} s)` : ""}`);
      }
    }
    state = await readStylesAndVariables(deadline);
  }
  const momentDoubt = unknownMoment || (state.together ? null : NOT_THE_SAME_MOMENT);
  if (momentDoubt) state.unread.push(["styles and variables", momentDoubt]);
  stillWanted();
  forgetChanged(check);
  const local = state.local;
  const targets = await matchTargets(wanted, local, deadline);
  if (variableCheckKey(targets) !== check.key) {
    dropVariableCheck();
    return refuse("NOT_CHECKED: the variables to delete changed during the check. Call again", answerFor(targets, createUsageReport(targets), false), local);
  }
  stage("listStylesAndVariables");

  // INVARIANT: when deleting, there is no real wait from here to the last remove(): nobody can bind a variable in between.
  const report = createUsageReport(targets);
  state.unread.forEach(function (one) { report.missed(one[0], one[1]); });
  waitedMs = 0;
  const finished = await readVariableUses(report, targets, local, state.styles, check, deadline, dryRun ? turn : null, times);
  stage("lastCheck");
  check.usedAt = Date.now();
  check.lastCheckMs = times.lastCheck - waitedMs;
  if (!finished) {
    return unfinished(targets, local, at.pages, "every layer was read once but not the last check, which has to be done in one go" + outOfTime +
      (seconds < DELETE_VARIABLES_MAX_SECONDS ? ` (allow more time: timeLimitSeconds up to ${DELETE_VARIABLES_MAX_SECONDS})` : ""));
  }

  const complete = report.notCheckedCount === 0;
  const refusal = !complete
    ? `NOT_CHECKED: ${report.notCheckedCount} thing(s) could not be checked, and not checked is not unused`
    : report.inUse() && !allowInUse
      ? "IN_USE: " + Object.keys(report.totals).filter(function (kind) { return report.totals[kind]; })
        .map(function (kind) { return report.totals[kind] + " " + kind; }).join(", ") + " use what would be deleted (allowInUse deletes anyway)"
      : null;
  const answer = answerFor(targets, report, complete);
  check.spentMs += Date.now() - startedAt;
  answer.checked.calls = check.calls;
  answer.checked.totalMs = check.spentMs;
  if (report.usesOmitted) answer.usesOmitted = report.usesOmitted;
  if (!complete) Object.assign(answer, { notChecked: report.notChecked, notCheckedCount: report.notCheckedCount });
  if (dryRun) {
    const stopSeconds = Math.max(1, Math.ceil(check.lastCheckMs / 1000));
    answer.deleteStopsFigma = { seconds: stopSeconds, note: `The real delete stops Figma in the window where the plugin runs, for about ${stopSeconds} s: it checks once more without pausing, so that nothing changes before it deletes. It is an estimate from this dry run` };
  }
  if (refusal) return refuse(refusal, answer, local);
  if (dryRun) return Object.assign(answer, { canDelete: true, refusedBecause: null, before: localCounts(local) });

  const before = localCounts(local);
  // Plain copies: a removed variable can no longer be read.
  const copy = function (one) { return { id: one.id, name: one.name }; };
  const plain = { collections: targets.collections.map(copy), variables: targets.variables.map(copy) };
  const withKeys = function (list) { return list.map(function (one) { return { id: one.id, name: one.name, key: one.key }; }); };
  const findDeleted = targetFinder({ collections: withKeys(targets.collections), variables: withKeys(targets.variables) });
  const removed = [];
  let failure = null;
  progress.deleting = true;
  for (const target of targets.collections.concat(targets.listed)) {
    const row = plain.collections.concat(plain.variables).filter(function (one) { return one.id === target.id; })[0];
    try {
      target.remove();
      removed.push(row);
    } catch (error) {
      failure = `${row.id} ("${row.name}"): ${errorText(error)}`;
      break;
    }
  }

  // What somebody bound in the last moment before the check, which Figma tells only now.
  const heardLate = await hearEveryChange(check, Date.now() + DELETE_VARIABLES_LATE_EVENT_MS, function () {}, progress);
  const late = await usesInChanged(check, findDeleted, report.fieldsOfUser);
  if (!heardLate) late.lastMomentNotChecked = "Figma has not told yet what changed in the last moment before the delete, so a layer bound then would not be named here";
  dropVariableCheck();
  let after;
  try {
    after = await readLocalVariables(DELETE_VARIABLES_REREAD_MS);
  } catch (error) {
    throw new Error("NOT_CONFIRMED: the file could not be read again after deleting (" + errorText(error) + "). " + JSON.stringify(Object.assign({
      figmaAcceptedDeleting: removed, failedAt: failure, before: before, users: report.totals, uses: report.uses, usesOmitted: report.usesOmitted
    }, late)));
  }
  const result = deletedOf(plain, after);
  const leftOver = result.collections.left.concat(result.variables.left);
  if (failure || leftOver.length) {
    const any = result.collections.gone.length + result.variables.gone.length > 0;
    throw new Error((any ? "PARTLY_DELETED" : "NOT_DELETED: nothing was deleted") + ": " + (failure ? "failed at " + failure : "Figma kept some of it") + ". " + JSON.stringify(Object.assign({
      deleted: { collections: result.collections.gone, variables: result.variables.gone },
      stillThere: { collections: result.collections.left, variables: result.variables.left },
      before: before, after: localCounts(after), users: report.totals, uses: report.uses, usesOmitted: report.usesOmitted
    }, late)));
  }
  Object.assign(answer, {
    deleted: { collections: result.collections.gone.length, variables: result.variables.gone.length },
    before: before, after: localCounts(after)
  });
  answer.leftWithoutVariable = answer.uses;
  delete answer.uses;
  Object.assign(answer, late);
  return answer;
}

// Layers bound to what was deleted that the last check did not see bound: only among the ones Figma said to have changed,
// and only the fields that were not already in use.
async function usesInChanged(check, find, fieldsOfUser) {
  const changed = Array.from(check.changed);
  const deadline = Date.now() + DELETE_VARIABLES_REREAD_MS;
  const rows = [];
  let total = 0;
  let unread = 0;
  let sliceEnd = Date.now() + DELETE_VARIABLES_SLICE_MS;
  for (let i = 0; i < changed.length; i++) {
    if (Date.now() >= deadline) {
      unread += changed.length - i;
      break;
    }
    if (Date.now() >= sliceEnd) {
      await giveTurn();
      sliceEnd = Date.now() + DELETE_VARIABLES_SLICE_MS;
    }
    const id = changed[i][0];
    const node = changed[i][1];
    try {
      if (node.removed) continue;
      const type = node.type;
      const before = fieldsOfUser[id] || {};
      const uses = [];
      const user = createRefReader(find, function (field, target) {
        const key = field + " " + target.id;
        if (!before[key] && !uses.some(function (use) { return use.key === key; })) uses.push({ key: key, field: field, name: shortName(target.name) });
      });
      readKeptPlaces(node, type, variableFieldsOf(node, type), user, function (field, work) { work(); }, true);
      if (!uses.length) continue;
      total++;
      if (rows.length < DELETE_VARIABLES_MAX_UNCHECKED) {
        rows.push({ id: id, name: shortName(node.name), type: type, uses: uses.map(function (use) { return { field: use.field, name: use.name }; }) });
      }
    } catch (error) {
      unread++;
    }
  }
  const late = {};
  if (total) Object.assign(late, { boundMeanwhile: rows, boundMeanwhileTotal: total });
  if (total > rows.length) late.boundMeanwhileOmitted = total - rows.length;
  if (unread) late.changedNotRead = unread;
  return late;
}

// Apply a variable binding to a node property
async function applyVariableToNode(params) {
  assertVariablesApi();
  const { nodeId, variableId, field } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }
  if (!variableId) {
    throw new Error("Missing variableId parameter");
  }
  if (!field) {
    throw new Error("Missing field parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  const variable = await resolveVariableRef(variableId);

  // Apply the variable binding
  if (!("setBoundVariable" in node)) {
    throw new Error(`Node type ${node.type} does not support variable bindings`);
  }

  // Handle paint-level bindings (fills/N/color, strokes/N/color)
  const paintMatch = field.match(/^(fills|strokes)\/(\d+)\/color$/);
  let boundFields = [field];
  if (paintMatch) {
    if (variable.resolvedType !== "COLOR") {
      throw new Error(`Field "${field}" needs a COLOR variable, "${variable.name}" is ${variable.resolvedType}`);
    }
    const paintProp = paintMatch[1];
    const paintIndex = parseInt(paintMatch[2], 10);

    if (!(paintProp in node)) {
      throw new Error(`Node does not have ${paintProp} property`);
    }
    const paints = [...node[paintProp]];
    if (paintIndex >= paints.length) {
      throw new Error(`${paintProp} index ${paintIndex} out of range (node has ${paints.length} ${paintProp})`);
    }
    if (figma.variables.setBoundVariableForPaint) {
      paints[paintIndex] = figma.variables.setBoundVariableForPaint(paints[paintIndex], "color", variable);
    } else {
      const paint = Object.assign({}, paints[paintIndex]);
      paint.boundVariables = Object.assign({}, paint.boundVariables || {});
      paint.boundVariables.color = { type: "VARIABLE_ALIAS", id: variable.id };
      paints[paintIndex] = paint;
    }
    node[paintProp] = paints;
  } else {
    boundFields = NODE_FIELD_SHORTHANDS[field] || [field];
    const isTextField = node.type === "TEXT" && field in TEXT_STYLE_BINDABLE_FIELDS;
    const accepted = isTextField ? TEXT_STYLE_BINDABLE_FIELDS[field] : NODE_BINDABLE_FIELDS[boundFields[0]];
    if (!accepted) {
      throw new Error(
        `Field "${field}" cannot be bound to a variable. Bindable fields: fills/N/color, strokes/N/color, ` +
        `${Object.keys(NODE_BINDABLE_FIELDS).concat(Object.keys(NODE_FIELD_SHORTHANDS)).join(", ")}` +
        `, and on text nodes ${Object.keys(TEXT_STYLE_BINDABLE_FIELDS).join(", ")}`
      );
    }
    if (accepted.indexOf(variable.resolvedType) === -1) {
      throw new Error(`Field "${field}" needs a ${accepted.join(" or ")} variable, "${variable.name}" is ${variable.resolvedType}`);
    }
    if (isTextField && node.fontName !== figma.mixed) {
      await loadFont(node.fontName);
    }
    for (const f of boundFields) {
      if (!isTextField && !(f in node)) {
        throw new Error(`Node type ${node.type} does not have field "${f}"`);
      }
      node.setBoundVariable(f, variable);
    }
  }

  return {
    nodeId: node.id,
    nodeName: node.name,
    variableId: variable.id,
    variableName: variable.name,
    field: field,
    boundFields: boundFields
  };
}

// Switch variable mode on a node for a collection
async function switchVariableMode(params) {
  assertVariablesApi();
  const { nodeId, collectionId, modeId } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }
  if (!collectionId) {
    throw new Error("Missing collectionId parameter");
  }
  if (!modeId) {
    throw new Error("Missing modeId parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (!("setExplicitVariableModeForCollection" in node)) {
    throw new Error(`Node type ${node.type} does not support variable mode switching`);
  }

  const collection = await figma.variables.getVariableCollectionByIdAsync(collectionId);
  if (!collection) {
    throw new Error(`Variable collection not found: ${collectionId}`);
  }

  const mode = collection.modes.find(m => m.modeId === modeId);
  if (!mode) {
    throw new Error(`Mode not found with ID: ${modeId} in collection "${collection.name}"`);
  }

  node.setExplicitVariableModeForCollection(collection, mode.modeId);

  return {
    nodeId: node.id,
    nodeName: node.name,
    collectionId: collection.id,
    collectionName: collection.name,
    modeId: mode.modeId,
    modeName: mode.name
  };
}

// Find a local text style by ID or exact name.
async function findTextStyle(styleId, styleName) {
  if (styleId) {
    const style = await figma.getStyleByIdAsync(styleId);
    if (!style || style.type !== "TEXT") throw new Error(`Text style not found with ID: ${styleId}`);
    return style;
  }
  if (styleName) {
    const styles = await figma.getLocalTextStylesAsync();
    const style = styles.find((s) => s.name === styleName);
    if (!style) throw new Error(`Text style not found with name: ${styleName}`);
    return style;
  }
  throw new Error("Either styleId or styleName must be provided");
}

// Every value a variable can resolve to, following aliases (one level per hop, all modes).
async function collectResolvedVariableValues(variable, depth) {
  depth = depth || 0;
  if (!variable || depth > 10) return [];
  const out = [];
  const values = variable.valuesByMode || {};
  for (const modeId of Object.keys(values)) {
    const v = values[modeId];
    if (isVariableAlias(v)) {
      const target = await figma.variables.getVariableByIdAsync(v.id);
      const nested = await collectResolvedVariableValues(target, depth + 1);
      for (const n of nested) out.push(n);
    } else {
      out.push(v);
    }
  }
  return out;
}

function fontWeightToStyle(weight) {
  const map = { 100: "Thin", 200: "ExtraLight", 300: "Light", 400: "Regular", 500: "Medium", 600: "SemiBold", 700: "Bold", 800: "ExtraBold", 900: "Black" };
  return map[Math.round(Number(weight) / 100) * 100];
}

// Load every font the style may resolve to once the bindings are applied. Figma needs
// the font loaded before a text style's font properties can change.
async function loadFontsForTextStyleBindings(style, bindings) {
  const families = [];
  const styles = [];
  const warnings = [];
  const current = style.fontName;
  if (current && current !== figma.mixed) {
    families.push(current.family);
    styles.push(current.style);
  }
  for (const field of Object.keys(bindings)) {
    const variable = bindings[field];
    if (!variable) continue;
    const values = await collectResolvedVariableValues(variable);
    for (const value of values) {
      if (field === "fontFamily" && typeof value === "string") families.push(value);
      if (field === "fontStyle" && typeof value === "string") styles.push(value);
      if (field === "fontWeight") {
        const s = fontWeightToStyle(value);
        if (s) styles.push(s);
      }
    }
  }
  const tried = {};
  for (const family of families) {
    for (const fontStyle of styles) {
      const key = family + "|" + fontStyle;
      if (tried[key]) continue;
      tried[key] = true;
      try {
        await loadFont({ family: family, style: fontStyle });
      } catch (error) {
        // Only the current font is mandatory; other combinations may legitimately not exist.
        if (current && current !== figma.mixed && family === current.family && fontStyle === current.style) {
          throw new Error(`Could not load font ${family} ${fontStyle}: ${error.message || error}`);
        }
        warnings.push(`Font not available: ${family} ${fontStyle}`);
      }
    }
  }
  return warnings;
}

// Bind (or unbind with null) variables to a text style's typography fields.
async function applyTextStyleBindings(style, rawBindings, collectionName) {
  if (!rawBindings || typeof rawBindings !== "object") {
    throw new Error("bindings must be an object like { fontSize: \"VariableID:1:2\" }");
  }
  const bindings = {};
  for (const field of Object.keys(rawBindings)) {
    const accepted = TEXT_STYLE_BINDABLE_FIELDS[field];
    if (!accepted) {
      throw new Error(`Field "${field}" cannot be bound on a text style. Bindable fields: ${Object.keys(TEXT_STYLE_BINDABLE_FIELDS).join(", ")}`);
    }
    const ref = rawBindings[field];
    if (ref === null || ref === "") {
      bindings[field] = null;
      continue;
    }
    const variable = await resolveVariableRef(ref, collectionName);
    if (accepted.indexOf(variable.resolvedType) === -1) {
      throw new Error(`Field "${field}" needs a ${accepted.join(" or ")} variable, "${variable.name}" is ${variable.resolvedType}`);
    }
    bindings[field] = variable;
  }

  const warnings = await loadFontsForTextStyleBindings(style, bindings);

  // Bind family before style/weight so the resolved font exists when the style is applied.
  const order = ["fontFamily", "fontStyle", "fontWeight", "fontSize", "lineHeight", "letterSpacing", "paragraphSpacing", "paragraphIndent"];
  const bound = [];
  for (const field of order) {
    if (!(field in bindings)) continue;
    style.setBoundVariable(field, bindings[field]);
    bound.push({ field: field, variableId: bindings[field] ? bindings[field].id : null, variableName: bindings[field] ? bindings[field].name : null });
  }
  return { bound: bound, warnings: warnings };
}

async function bindTextStyleVariables(params) {
  assertVariablesApi();
  const { styleId, styleName, bindings, collectionName } = params || {};
  const style = await findTextStyle(styleId, styleName);
  const result = await applyTextStyleBindings(style, bindings, collectionName);
  return {
    styleId: style.id,
    styleName: style.name,
    bound: result.bound,
    warnings: result.warnings,
    boundVariables: await annotateVariableAliases(style.boundVariables || {})
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// FigJam-specific command implementations
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Map a colour name to an RGBA fill paint object.
 * These match the default colour palette shown in FigJam.
 */
function stickyColorToFill(color) {
  // Values stored as arrays to avoid passing const-object references into
  // Figma's paint normaliser, which may try to extend the color object and
  // throw "object is not extensible" in the plugin sandbox.
  // Values sampled from native FigJam stickies via the plugin API.
  var palette = {
    yellow:  [1.000, 0.886, 0.600],
    pink:    [1.000, 0.659, 0.859],
    green:   [0.702, 0.937, 0.741],
    blue:    [0.659, 0.855, 1.000],
    purple:  [0.827, 0.741, 1.000],
    red:     [1.000, 0.686, 0.639],
    orange:  [1.000, 0.827, 0.659],
    teal:    [0.702, 0.957, 0.937],
    gray:    [0.902, 0.902, 0.902],
    white:   [1.000, 1.000, 1.000],
  };

  var rgb = palette[color] || palette["yellow"];
  // Always construct a fresh color object so Figma can freely extend it.
  return [{ type: "SOLID", color: { r: rgb[0], g: rgb[1], b: rgb[2] }, opacity: 1, visible: true, blendMode: "NORMAL" }];
}

/**
 * Collect all FigJam-specific nodes on the current page.
 * Walks the full node tree and returns stickies, connectors,
 * shapes-with-text, sections and stamps.
 */
async function getFigJamElements() {
  await figma.currentPage.loadAsync();

  const figjamTypes = new Set(["STICKY", "CONNECTOR", "SHAPE_WITH_TEXT", "SECTION", "STAMP"]);
  const results = { stickies: [], connectors: [], shapesWithText: [], sections: [], stamps: [] };

  function walk(node) {
    if (figjamTypes.has(node.type)) {
      const base = { id: node.id, name: node.name, type: node.type, x: node.x, y: node.y };

      switch (node.type) {
        case "STICKY":
          results.stickies.push(Object.assign({}, base, {
            width: node.width,
            height: node.height,
            text: node.text ? node.text.characters : "",
            fills: node.fills,
            isWide: node.isWide,
            authorName: node.authorName,
          }));
          break;

        case "CONNECTOR":
          results.connectors.push(Object.assign({}, base, {
            connectorStart: node.connectorStart,
            connectorEnd: node.connectorEnd,
            connectorLineType: node.connectorLineType,
            connectorStartStrokeCap: node.connectorStartStrokeCap,
            connectorEndStrokeCap: node.connectorEndStrokeCap,
            strokeWeight: node.strokeWeight,
            strokes: node.strokes,
          }));
          break;

        case "SHAPE_WITH_TEXT":
          results.shapesWithText.push(Object.assign({}, base, {
            width: node.width,
            height: node.height,
            shapeType: node.shapeType,
            text: node.text ? node.text.characters : "",
            fills: node.fills,
          }));
          break;

        case "SECTION":
          results.sections.push(Object.assign({}, base, {
            width: node.width,
            height: node.height,
            fills: node.fills,
            childCount: "children" in node ? node.children.length : 0,
          }));
          break;

        case "STAMP":
          results.stamps.push(Object.assign({}, base, {
            width: node.width,
            height: node.height,
            authorName: node.authorName,
          }));
          break;
      }
    }

    // Recurse into children (sections, frames, groups, etc.)
    if ("children" in node) {
      for (const child of node.children) {
        walk(child);
      }
    }
  }

  for (const child of figma.currentPage.children) {
    walk(child);
  }

  return {
    pageId: figma.currentPage.id,
    pageName: figma.currentPage.name,
    totalElements:
      results.stickies.length +
      results.connectors.length +
      results.shapesWithText.length +
      results.sections.length +
      results.stamps.length,
    stickies: results.stickies,
    connectors: results.connectors,
    shapesWithText: results.shapesWithText,
    sections: results.sections,
    stamps: results.stamps,
  };
}

/**
 * Create a sticky note in FigJam.
 */
async function createSticky(params) {
  const {
    x = 0,
    y = 0,
    text = "",
    color = "yellow",
    isWide = false,
    name,
    parentId,
  } = params || {};

  if (!figma.createSticky) {
    throw new Error("createSticky is not available. This command requires a FigJam document.");
  }

  const sticky = figma.createSticky();
  // figma.createSticky() auto-appends to figma.currentPage — no explicit
  // appendChild needed for the default case.  If a specific parent was
  // requested, move the sticky into it (this re-parents, not double-appends).
  if (parentId) {
    const parentNode = await getNodeByIdSafe(parentId);
    if (!parentNode) {
      throw new Error("Parent node not found with ID: " + parentId);
    }
    if (!("appendChild" in parentNode)) {
      throw new Error("Parent node does not support children: " + parentId);
    }
    parentNode.appendChild(sticky);
  }

  try {
    sticky.x = x;
    sticky.y = y;
    try { sticky.isWide = isWide; } catch (e) { /* isWide may not be settable in all FigJam versions */ }
    if (name) { sticky.name = name; }
    try {
      // Prefer the native NodeColor API (uses FigJam's exact palette colours).
      // Fall back to manual fills if the property isn't settable.
      sticky.color = color.toUpperCase();
    } catch (e) {
      try {
        sticky.fills = stickyColorToFill(color);
      } catch (fillErr) {
        console.warn("create_sticky: could not apply color '" + color + "':", fillErr);
      }
    }
    if (text) {
      await loadFont(sticky.text.fontName);
      sticky.text.characters = text;
    }
  } catch (propErr) {
    throw new Error("create_sticky failed: " + propErr.message);
  }

  var resultFills;
  try { resultFills = sticky.fills; } catch (e) { resultFills = []; }

  return {
    id: sticky.id,
    name: sticky.name,
    type: sticky.type,
    x: sticky.x,
    y: sticky.y,
    width: sticky.width,
    height: sticky.height,
    text: sticky.text ? sticky.text.characters : "",
    isWide: sticky.isWide,
    fills: resultFills,
    parentId: sticky.parent ? sticky.parent.id : undefined,
  };
}

/**
 * Update the text on an existing sticky note.
 */
async function setStickyText(params) {
  const { nodeId, text } = params || {};

  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }
  if (text === undefined || text === null) {
    throw new Error("Missing text parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }
  if (node.type !== "STICKY") {
    throw new Error(`Node ${nodeId} is not a sticky note (type: ${node.type})`);
  }

  await loadFont(node.text.fontName);
  node.text.characters = text;

  return {
    id: node.id,
    name: node.name,
    type: node.type,
    text: node.text.characters,
  };
}

/**
 * Create a FigJam shape with text.
 */
async function createShapeWithText(params) {
  const {
    x = 0,
    y = 0,
    width = 200,
    height = 200,
    shapeType = "ROUNDED_RECTANGLE",
    text = "",
    fillColor,
    name,
    parentId,
  } = params || {};

  if (!figma.createShapeWithText) {
    throw new Error("createShapeWithText is not available. This command requires a FigJam document.");
  }

  const shape = figma.createShapeWithText();
  shape.x = x;
  shape.y = y;
  shape.resize(width, height);
  shape.shapeType = shapeType;

  if (name) {
    shape.name = name;
  }

  // Set fill color if provided
  if (fillColor) {
    shape.fills = [
      {
        type: "SOLID",
        color: {
          r: parseFloat(fillColor.r) || 0,
          g: parseFloat(fillColor.g) || 0,
          b: parseFloat(fillColor.b) || 0,
        },
        opacity: fillColor.a !== undefined ? parseFloat(fillColor.a) : 1,
      },
    ];
  }

  // Set text via the text sub-layer
  if (text) {
    await loadFont(shape.text.fontName);
    shape.text.characters = text;
  }

  if (parentId) {
    const parentNode = await getNodeByIdSafe(parentId);
    if (!parentNode) {
      throw new Error(`Parent node not found with ID: ${parentId}`);
    }
    if (!("appendChild" in parentNode)) {
      throw new Error(`Parent node does not support children: ${parentId}`);
    }
    parentNode.appendChild(shape);
  } else {
    figma.currentPage.appendChild(shape);
  }

  return {
    id: shape.id,
    name: shape.name,
    type: shape.type,
    shapeType: shape.shapeType,
    x: shape.x,
    y: shape.y,
    width: shape.width,
    height: shape.height,
    text: shape.text.characters,
    fills: shape.fills,
    parentId: shape.parent ? shape.parent.id : undefined,
  };
}

/**
 * Create a connector (arrow/line) between two nodes or canvas positions.
 *
 * The Figma plugin API requires connectorStart / connectorEnd to be one of:
 *   - { endpointNodeId, magnet } when connecting to an existing node
 *   - { position: { x, y } }   when connecting to a canvas position
 */
async function createConnector(params) {
  const {
    startNodeId,
    startX,
    startY,
    endNodeId,
    endX,
    endY,
    connectorLineType = "ELBOWED",
    startStrokeCap = "NONE",
    endStrokeCap = "ARROW",
    strokeColor,
    strokeWeight,
    name,
    parentId,
  } = params || {};

  if (!figma.createConnector) {
    throw new Error("createConnector is not available. This command requires a FigJam document.");
  }

  const connector = figma.createConnector();

  // ── Start endpoint ────────────────────────────────────────────────────────
  if (startNodeId) {
    const startNode = await getNodeByIdSafe(startNodeId);
    if (!startNode) {
      throw new Error(`Start node not found with ID: ${startNodeId}`);
    }
    connector.connectorStart = { endpointNodeId: startNodeId, magnet: "AUTO" };
  } else if (startX !== undefined && startY !== undefined) {
    connector.connectorStart = { position: { x: startX, y: startY } };
  } else {
    throw new Error("Either startNodeId or both startX and startY must be provided");
  }

  // ── End endpoint ──────────────────────────────────────────────────────────
  if (endNodeId) {
    const endNode = await getNodeByIdSafe(endNodeId);
    if (!endNode) {
      throw new Error(`End node not found with ID: ${endNodeId}`);
    }
    connector.connectorEnd = { endpointNodeId: endNodeId, magnet: "AUTO" };
  } else if (endX !== undefined && endY !== undefined) {
    connector.connectorEnd = { position: { x: endX, y: endY } };
  } else {
    throw new Error("Either endNodeId or both endX and endY must be provided");
  }

  connector.connectorLineType = connectorLineType;
  connector.connectorStartStrokeCap = startStrokeCap;
  connector.connectorEndStrokeCap = endStrokeCap;

  if (strokeColor) {
    connector.strokes = [
      {
        type: "SOLID",
        color: {
          r: parseFloat(strokeColor.r) || 0,
          g: parseFloat(strokeColor.g) || 0,
          b: parseFloat(strokeColor.b) || 0,
        },
        opacity: strokeColor.a !== undefined ? parseFloat(strokeColor.a) : 1,
      },
    ];
  }

  if (strokeWeight !== undefined) {
    connector.strokeWeight = strokeWeight;
  }

  if (name) {
    connector.name = name;
  }

  if (parentId) {
    const parentNode = await getNodeByIdSafe(parentId);
    if (!parentNode) {
      throw new Error("Parent node not found with ID: " + parentId);
    }
    if (!("appendChild" in parentNode)) {
      throw new Error("Parent node does not support children: " + parentId);
    }
    parentNode.appendChild(connector);
  } else {
    figma.currentPage.appendChild(connector);
  }

  return {
    id: connector.id,
    name: connector.name,
    type: connector.type,
    connectorStart: connector.connectorStart,
    connectorEnd: connector.connectorEnd,
    connectorLineType: connector.connectorLineType,
    connectorStartStrokeCap: connector.connectorStartStrokeCap,
    connectorEndStrokeCap: connector.connectorEndStrokeCap,
    strokeWeight: connector.strokeWeight,
    strokes: connector.strokes,
  };
}

/**
 * Create a FigJam section.
 */
async function createSection(params) {
  const {
    x = 0,
    y = 0,
    width = 800,
    height = 600,
    name = "Section",
    fillColor,
    parentId,
  } = params || {};

  if (!figma.createSection) {
    throw new Error("createSection is not available. This command requires a FigJam document.");
  }

  const section = figma.createSection();
  section.x = x;
  section.y = y;
  section.resizeWithoutConstraints(width, height);
  section.name = name;

  if (fillColor) {
    section.fills = [
      {
        type: "SOLID",
        color: {
          r: parseFloat(fillColor.r) || 0,
          g: parseFloat(fillColor.g) || 0,
          b: parseFloat(fillColor.b) || 0,
        },
        opacity: fillColor.a !== undefined ? parseFloat(fillColor.a) : 1,
      },
    ];
  }

  if (parentId) {
    const parentNode = await getNodeByIdSafe(parentId);
    if (!parentNode) {
      throw new Error("Parent node not found with ID: " + parentId);
    }
    if (!("appendChild" in parentNode)) {
      throw new Error("Parent node does not support children: " + parentId);
    }
    parentNode.appendChild(section);
  } else {
    figma.currentPage.appendChild(section);
  }

  return {
    id: section.id,
    name: section.name,
    type: section.type,
    x: section.x,
    y: section.y,
    width: section.width,
    height: section.height,
    fills: section.fills,
  };
}

// Set prototype reactions (interactions) on a node
async function setReactions(params) {
  if (!params || !params.nodeId) {
    throw new Error("Missing nodeId parameter");
  }
  if (!params.reactions || !Array.isArray(params.reactions)) {
    throw new Error("Missing or invalid reactions parameter");
  }

  const node = await getNodeByIdSafe(params.nodeId);
  if (!node) {
    throw new Error(`Node not found: ${params.nodeId}`);
  }

  // Set overlayPositionType on destination nodes for OVERLAY actions
  const overlayDebug = [];
  for (const r of params.reactions) {
    if (r.actions && Array.isArray(r.actions)) {
      for (const a of r.actions) {
        if (a.type === "NODE" && a.navigation === "OVERLAY" && a.destinationId) {
          try {
            const destNode = await getNodeByIdSafe(a.destinationId);
            const info = { destId: a.destinationId, type: destNode ? destNode.type : "not found" };
            if (destNode) {
              // For instances, set overlay properties on the main component
              let targetNode = destNode;
              if (destNode.type === "INSTANCE") {
                const mainComp = await destNode.getMainComponentAsync();
                if (mainComp) {
                  targetNode = mainComp;
                  info.usingMainComponent = targetNode.id;
                }
              }
              info.targetType = targetNode.type;
              info.hasOverlayPositionType = "overlayPositionType" in targetNode;
              info.beforePositionType = targetNode.overlayPositionType;
              info.beforeBgInteraction = targetNode.overlayBackgroundInteraction;
              try {
                targetNode.overlayPositionType = a.overlayPositionType || "CENTER";
                info.afterPositionType = targetNode.overlayPositionType;
              } catch (e) {
                info.positionTypeError = e.message || String(e);
              }
              try {
                targetNode.overlayBackgroundInteraction = a.overlayBackgroundInteraction || "CLOSE_ON_CLICK_OUTSIDE";
                info.afterBgInteraction = targetNode.overlayBackgroundInteraction;
              } catch (e) {
                info.bgInteractionError = e.message || String(e);
              }
            }
            overlayDebug.push(info);
          } catch (e) {
            overlayDebug.push({ destId: a.destinationId, error: e.message || String(e) });
          }
        }
      }
    }
  }

  // Build reactions array for the Figma API
  const reactions = params.reactions.map((r) => {
    const reaction = {};

    // Set trigger
    if (r.trigger) {
      reaction.trigger = { type: r.trigger.type };
      if (r.trigger.delay !== undefined) {
        reaction.trigger.delay = r.trigger.delay;
      }
    }

    // Build transition object helper
    const buildTransition = (t) => {
      if (!t) return null;
      return {
        type: t.type || "DISSOLVE",
        easing: t.easing || { type: "EASE_IN_AND_OUT" },
        duration: t.duration !== undefined ? t.duration : 0.2,
      };
    };

    // Set actions - support both "actions" (array, new API) and "action" (single, old API)
    if (r.actions && Array.isArray(r.actions)) {
      const mappedActions = r.actions.map((a) => {
        if (a.type === "NODE") {
          const nav = a.navigation || "NAVIGATE";
          const nodeAction = {
            type: "NODE",
            destinationId: a.destinationId || null,
            navigation: nav,
            transition: buildTransition(a.transition),
            preserveScrollPosition: a.preserveScrollPosition || false,
            resetVideoPosition: a.resetVideoPosition || false,
            resetScrollPosition: a.resetScrollPosition || false,
            resetInteractiveComponents: a.resetInteractiveComponents || false,
          };
          if (nav === "OVERLAY" && a.overlayRelativePosition) {
            nodeAction.overlayRelativePosition = a.overlayRelativePosition;
          }
          return nodeAction;
        } else if (a.type === "BACK") {
          return { type: "BACK", transition: buildTransition(a.transition) };
        } else if (a.type === "CLOSE") {
          return { type: "CLOSE" };
        } else if (a.type === "URL") {
          return { type: "URL", url: a.url || "" };
        }
        return { type: a.type };
      });

      reaction.actions = mappedActions;
    }

    return reaction;
  });

  // Debug: log the exact reactions being set
  const debugJson = JSON.stringify(reactions, null, 2);
  console.log("setReactionsAsync input:", debugJson);

  try {
    await node.setReactionsAsync(reactions);
  } catch (e) {
    // Try with singular "action" format (older Figma API)
    try {
      const reactionsOldFormat = reactions.map((r) => ({
        trigger: r.trigger,
        action: r.actions ? r.actions[0] : r.action,
      }));
      await node.setReactionsAsync(reactionsOldFormat);
    } catch (e2) {
      const errStr = e ? (e.message || e.toString() || JSON.stringify(e)) : "unknown";
      const errStr2 = e2 ? (e2.message || e2.toString() || JSON.stringify(e2)) : "unknown";
      throw new Error(`setReactionsAsync failed.\nNew API error: ${errStr}\nOld API error: ${errStr2}\nInput: ${debugJson}`);
    }
  }

  // Verify what was actually set by reading back
  const actualReactions = node.reactions;
  const actualCount = actualReactions ? actualReactions.length : 0;
  const actualJson = JSON.stringify(actualReactions, null, 2);

  return {
    id: node.id,
    name: node.name,
    reactionsCount: reactions.length,
    actualReactionsCount: actualCount,
    sentToFigma: debugJson,
    readBackFromFigma: actualJson,
    overlayDebug: overlayDebug.length > 0 ? overlayDebug : undefined,
    message: `Set ${reactions.length} reaction(s) on node "${node.name}" (verified: ${actualCount} persisted)`,
  };
}

async function getReactions(params) {
  if (!params || !params.nodeId) {
    throw new Error("Missing nodeId parameter");
  }
  const node = await getNodeByIdSafe(params.nodeId);
  if (!node) {
    throw new Error(`Node not found: ${params.nodeId}`);
  }
  const reactions = node.reactions;
  return {
    id: node.id,
    name: node.name,
    type: node.type,
    reactionsCount: reactions ? reactions.length : 0,
    reactions: reactions ? JSON.parse(JSON.stringify(reactions)) : [],
  };
}

/**
 * Detach a component instance
 */
async function detachInstance(params) {
  const { nodeId } = params || {};
  if (!nodeId) {
    throw new Error("Missing nodeId parameter");
  }

  const node = await getNodeByIdSafe(nodeId);
  if (!node) {
    throw new Error(`Node not found with ID: ${nodeId}`);
  }

  if (node.type !== "INSTANCE") {
    throw new Error(`Node with ID ${nodeId} is not a component INSTANCE`);
  }

  const detachedFrame = node.detachInstance();

  return {
    success: true,
    frameId: detachedFrame.id,
    frameName: detachedFrame.name,
    frameType: detachedFrame.type,
  };
}

/**
 * Create a reusable text style in Figma
 */
async function createTextStyle(params) {
  const {
    name,
    fontFamily,
    fontStyle = "Regular",
    fontSize,
    letterSpacing,
    letterSpacingUnit = "PIXELS",
    lineHeight,
    lineHeightUnit = "PIXELS",
    textCase = "ORIGINAL",
    textDecoration = "NONE",
    paragraphSpacing,
    variables,
  } = params || {};

  const style = figma.createTextStyle();
  style.name = name;

  // Load and apply font
  await loadFont({ family: fontFamily, style: fontStyle });
  style.fontName = { family: fontFamily, style: fontStyle };
  style.fontSize = fontSize;

  if (letterSpacing !== undefined) {
    style.letterSpacing = { value: letterSpacing, unit: letterSpacingUnit };
  }

  if (lineHeight !== undefined) {
    if (lineHeightUnit === "AUTO") {
      style.lineHeight = { unit: "AUTO" };
    } else {
      style.lineHeight = { value: lineHeight, unit: lineHeightUnit };
    }
  }

  if (paragraphSpacing !== undefined) {
    style.paragraphSpacing = paragraphSpacing;
  }

  style.textCase = textCase;
  style.textDecoration = textDecoration;

  if (variables && Object.keys(variables).length > 0) {
    assertVariablesApi();
    const result = await applyTextStyleBindings(style, variables);
    return {
      id: style.id,
      name: style.name,
      key: style.key,
      bound: result.bound,
      warnings: result.warnings,
    };
  }

  return { id: style.id, name: style.name, key: style.key };
}

/**
 * Create a reusable solid paint style in Figma
 */
async function createPaintStyle(params) {
  const { name, r, g, b, a = 1 } = params || {};

  const style = figma.createPaintStyle();
  style.name = name;
  style.paints = [
    {
      type: "SOLID",
      color: { r, g, b },
      opacity: a,
    },
  ];

  return { id: style.id, name: style.name, key: style.key };
}

/**
 * Create a reusable effect style in Figma
 */
async function createEffectStyle(params) {
  const { name, effects, collectionName } = params || {};
  if (typeof name !== "string" || !name) throw new Error("Missing name parameter");
  const requested = effects || [];
  const built = await buildEffects(requested, STYLE_EFFECT_DEFAULTS, collectionName, []);

  const style = figma.createEffectStyle();
  try {
    style.name = name;
    if (style.name !== name) {
      throw notAppliedError("create_effect_style", style.id, [["name", name, style.name]], "Figma did not keep the style name. The new style was removed.");
    }
    await assignEffects("create_effect_style", style, built, requested, async function () {});
  } catch (error) {
    try {
      style.remove();
    } catch (removal) {
      const failure = new Error(`${error.message}. The new style ${style.id} could not be removed: ${removal.message}`);
      failure.leftoverStyleId = style.id;
      throw failure;
    }
    throw error;
  }

  return {
    id: style.id,
    name: style.name,
    key: style.key,
    effectCount: style.effects.length,
    bindings: built.bindings,
  };
}



async function renameStyle(params) {
  const { styleId, name } = params || {};
  if (!styleId) throw new Error("Missing styleId parameter");
  if (!name) throw new Error("Missing name parameter");
  const style = await figma.getStyleByIdAsync(styleId);
  if (!style) throw new Error(`Style not found with ID: ${styleId}`);
  const oldName = style.name;
  style.name = name;
  return { id: style.id, oldName, name: style.name, type: style.type };
}

async function getStyleConsumers(params) {
  const { styleId, limit = 200 } = params || {};
  if (!styleId) throw new Error("Missing styleId parameter");
  const style = await figma.getStyleByIdAsync(styleId);
  if (!style) throw new Error(`Style not found with ID: ${styleId}`);
  const consumers = await style.getStyleConsumersAsync();
  const pageOf = (n) => { let p = n; while (p && p.type !== "PAGE") p = p.parent; return p ? { id: p.id, name: p.name } : null; };
  return {
    id: style.id,
    name: style.name,
    count: consumers.length,
    consumers: consumers.slice(0, limit).map((c) => ({ id: c.node.id, name: c.node.name, type: c.node.type, page: pageOf(c.node), fields: c.fields })),
  };
}
