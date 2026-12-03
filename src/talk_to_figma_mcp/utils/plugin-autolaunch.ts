import fs from "fs";
import os from "os";
import path from "path";
import { execFile } from "child_process";
import { logger } from "./logger";

/**
 * Reopens the Figma plugin when it is not connected (macOS only).
 *
 * Figma never reopens plugins after it restarts (e.g. a macOS update reboots the
 * Mac overnight), so an agent dispatched later finds nobody on the channel.
 * Plugins can't be started through any API, so this drives the Figma desktop UI:
 *
 *   1. Start Figma if it isn't running.
 *   2. Focus the right file: `open figma://file/<fileKey>` (the plugin reports
 *      its fileKey/fileName on ping; we remember them per channel on disk).
 *      Then check the window title (= active tab name) matches the file name;
 *      if not (or no fileKey yet), cycle Window → Select Next Tab until it does.
 *   3. Click Plugins → Development → <plugin name> (fallback: Run last plugin).
 *
 * The plugin keeps one channel per file, so once it opens it rejoins the same
 * channel by itself. Needs Accessibility permission for the app running the MCP
 * server (System Settings → Privacy & Security → Accessibility).
 *
 * Disable with FIGMA_PLUGIN_AUTOLAUNCH=0. Plugin menu name: FIGMA_PLUGIN_MENU_NAME.
 */

export interface FileInfo {
  fileKey?: string;
  fileName?: string;
  updatedAt?: string;
}

const STATE_DIR = path.join(os.homedir(), ".claude-talk-to-figma");
const STATE_FILE = path.join(STATE_DIR, "files.json");
const PLUGIN_MENU_NAME = process.env.FIGMA_PLUGIN_MENU_NAME || "Claude Talk to Figma Plugin";
const THROTTLE_MS = 60_000;

let lastAttempt = 0;

export function autolaunchEnabled(): boolean {
  return process.platform === "darwin" && process.env.FIGMA_PLUGIN_AUTOLAUNCH !== "0";
}

function readState(): Record<string, FileInfo> {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) || {};
  } catch {
    return {};
  }
}

/** Remember which Figma file a channel belongs to (from the plugin's ping reply). */
export function rememberFile(channel: string, info: unknown): void {
  const i = info as Partial<FileInfo> | null;
  if (!channel || !i || (!i.fileKey && !i.fileName)) return;
  try {
    const state = readState();
    const prev = state[channel];
    if (prev && prev.fileKey === i.fileKey && prev.fileName === i.fileName) return;
    state[channel] = {
      fileKey: i.fileKey || prev?.fileKey,
      fileName: i.fileName || prev?.fileName,
      updatedAt: new Date().toISOString(),
    };
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (e) {
    logger.warn(`Plugin autolaunch: could not save file info: ${e}`);
  }
}

export function getRememberedFile(channel: string): FileInfo | null {
  return readState()[channel] || null;
}

function run(cmd: string, args: string[], timeoutMs = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).toString().trim()));
      else resolve(stdout.toString().trim());
    });
  });
}

const osa = (script: string) => run("osascript", ["-e", script]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function figmaRunning(): Promise<boolean> {
  const out = await osa('application "Figma" is running').catch(() => "false");
  return out === "true";
}

async function frontWindowTitle(): Promise<string | null> {
  return osa(
    'tell application "System Events" to tell process "Figma" to get name of front window'
  ).catch(() => null);
}

/** "Untitled – Figma" / "Untitled" → compare loosely against the file name. */
function titleMatches(title: string | null, fileName: string): boolean {
  if (!title) return false;
  const t = title.trim();
  return t === fileName || t.startsWith(fileName + " ") || t.startsWith(fileName + " –");
}

async function waitForTitle(fileName: string, tries: number): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (titleMatches(await frontWindowTitle(), fileName)) return true;
    await sleep(500);
  }
  return false;
}

const NEXT_TAB = `tell application "Figma" to activate
tell application "System Events" to tell process "Figma" to click menu item "Select Next Tab" of menu 1 of menu bar item "Window" of menu bar 1`;

async function focusFile(file: FileInfo | null): Promise<string> {
  if (!file) return "file unknown for this channel; using the active Figma tab";
  if (file.fileKey) {
    await run("open", [`figma://file/${file.fileKey}`]);
    if (!file.fileName) {
      await sleep(3000);
      return `opened figma://file/${file.fileKey}`;
    }
    if (await waitForTitle(file.fileName, 20)) return `focused tab "${file.fileName}" via fileKey`;
  }
  if (!file.fileName) throw new Error("no file name to look for");
  if (await waitForTitle(file.fileName, 1)) return `tab "${file.fileName}" already active`;
  // Cycle through the open tabs looking for the file by name.
  const first = await frontWindowTitle();
  for (let i = 0; i < 30; i++) {
    await osa(NEXT_TAB);
    await sleep(700);
    const title = await frontWindowTitle();
    if (titleMatches(title, file.fileName)) return `switched to tab "${file.fileName}"`;
    if (title === first) break; // went all the way around
  }
  throw new Error(
    `could not find an open Figma tab named "${file.fileName}" (front tab is "${await frontWindowTitle()}")`
  );
}

async function clickPluginMenu(): Promise<string> {
  const dev = `menu item "${PLUGIN_MENU_NAME}" of menu 1 of menu item "Development" of menu 1 of menu bar item "Plugins" of menu bar 1`;
  const last = `menu item "Run last plugin" of menu 1 of menu bar item "Plugins" of menu bar 1`;
  try {
    await osa(`tell application "Figma" to activate
tell application "System Events" to tell process "Figma" to click ${dev}`);
    return `ran "${PLUGIN_MENU_NAME}"`;
  } catch (e) {
    logger.warn(`Plugin autolaunch: development menu item failed (${e}); trying "Run last plugin"`);
    await osa(`tell application "Figma" to activate
tell application "System Events" to tell process "Figma" to click ${last}`);
    return `ran "Run last plugin"`;
  }
}

/**
 * Try to bring the plugin up in the file for `channel`. Resolves with a short
 * description of what was done; throws if it couldn't. Throttled to once a minute.
 */
export async function launchPlugin(channel: string | null): Promise<string> {
  if (!autolaunchEnabled()) throw new Error("plugin autolaunch disabled or not on macOS");
  const now = Date.now();
  if (now - lastAttempt < THROTTLE_MS) throw new Error("plugin autolaunch already attempted in the last minute");
  lastAttempt = now;

  const steps: string[] = [];
  if (!(await figmaRunning())) {
    await run("open", ["-a", "Figma"]);
    for (let i = 0; i < 60 && !(await frontWindowTitle()); i++) await sleep(500);
    await sleep(3000); // let the restored tabs load
    steps.push("started Figma");
  }
  steps.push(await focusFile(channel ? getRememberedFile(channel) : null));
  await sleep(1000);
  steps.push(await clickPluginMenu());
  const summary = steps.join(", ");
  logger.info(`Plugin autolaunch: ${summary}`);
  return summary;
}

/** Errors that mean "nobody is on the channel" (safe to relaunch and retry). */
export function isPluginMissingError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /No Figma plugin connected/i.test(msg);
}
