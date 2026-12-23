import fs from "fs";
import os from "os";
import path from "path";
import { execFile } from "child_process";
import { logger } from "./logger";

/**
 * Opens the Figma plugin in a file, by the file's key (macOS only).
 *
 * Figma never reopens plugins after it restarts, and no API starts them, so this drives the desktop app:
 *
 *   1. `open figma://file/<fileKey>` opens the file's tab, or brings it to the front. The key is the only
 *      thing that says which file: names repeat ("Untitled").
 *   2. Click Plugins → Development → <plugin name>.
 *
 * Step 1 works with the screen locked; step 2 does not. macOS delivers the click, but Figma hands a plugin
 * menu action to its focused window, and a locked Mac has none, so Figma drops it without an error.
 * Nothing here gets around the lock: callers wait for the unlock (connect-file.ts).
 *
 * Which file the plugin really opened in is checked by the caller, with the fileKey the plugin reports.
 *
 * Needs Accessibility permission for the app running the MCP server (System Settings → Privacy & Security).
 * Disable with FIGMA_PLUGIN_AUTOLAUNCH=0. Plugin menu name: FIGMA_PLUGIN_MENU_NAME.
 */

export interface FileInfo {
  fileKey?: string;
  fileName?: string;
  updatedAt?: string;
}

const STATE_DIR = path.join(os.homedir(), ".claude-talk-to-figma");
const STATE_FILE = path.join(STATE_DIR, "files.json");
const LAUNCH_LOCK = path.join(STATE_DIR, "launch.lock");
const LAUNCH_LOCK_WAIT_MS = 120_000;
const PLUGIN_MENU_NAME = process.env.FIGMA_PLUGIN_MENU_NAME || "Claude Talk to Figma Plugin";

export class ScreenLockedError extends Error {
  constructor() {
    super("the Mac's screen is locked, and Figma only starts a plugin from its menu with the screen unlocked");
    this.name = "ScreenLockedError";
  }
}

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
    const fileKey = i.fileKey || undefined;
    if (prev && prev.fileKey === fileKey && prev.fileName === i.fileName) return;
    state[channel] = { fileKey, fileName: i.fileName, updatedAt: new Date().toISOString() };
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
const inFigma = (what: string) => osa(`tell application "System Events" to tell process "Figma" to ${what}`);
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function screenLocked(): Promise<boolean> {
  const out = await run("ioreg", ["-n", "Root", "-d1", "-a"]);
  return /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(out);
}

async function hasWindow(): Promise<boolean> {
  return Number(await inFigma("get count of windows").catch(() => "0")) > 0;
}

/**
 * Open the file's tab and click the plugin's menu item once. Clicking it where the plugin already runs
 * restarts it. Resolves with what was done; it does not know if the plugin started.
 */
export async function openPlugin(fileKey: string): Promise<string> {
  if (!autolaunchEnabled()) throw new Error("plugin autolaunch is disabled or this is not macOS");
  if (await screenLocked()) throw new ScreenLockedError();

  await run("open", [`figma://file/${fileKey}`]);
  await osa('tell application "Figma" to activate');
  for (let i = 0; i < 60 && !(await hasWindow()); i++) await sleep(500);
  await sleep(1500);

  if (await screenLocked()) throw new ScreenLockedError();
  if (!(await hasWindow())) throw new Error("Figma has no open window");
  await inFigma(
    `click menu item "${PLUGIN_MENU_NAME}" of menu 1 of menu item "Development" of menu 1 of menu bar item "Plugins" of menu bar 1`
  );
  const summary = `opened figma://file/${fileKey} and ran "${PLUGIN_MENU_NAME}"`;
  logger.info(`Plugin autolaunch: ${summary}`);
  return summary;
}

function lockHolderAlive(): boolean {
  try {
    process.kill(Number(fs.readFileSync(LAUNCH_LOCK, "utf8")), 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Only one process at a time may drive Figma's window: with two, one opens its tab between the other's
 * tab and click, and the plugin starts in the wrong file. Every session has its own MCP server.
 */
export async function withLaunchLock<T>(work: () => Promise<T>): Promise<T> {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const until = Date.now() + LAUNCH_LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.writeFileSync(LAUNCH_LOCK, String(process.pid), { flag: "wx" });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    if (!lockHolderAlive()) {
      fs.rmSync(LAUNCH_LOCK, { force: true });
      continue;
    }
    if (Date.now() >= until) throw new Error("another session is still opening a Figma file; try again in a minute");
    await sleep(500);
  }
  try {
    return await work();
  } finally {
    fs.rmSync(LAUNCH_LOCK, { force: true });
  }
}

/** Errors that mean "nobody is on the channel" (safe to relaunch and retry). */
export function isPluginMissingError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /No Figma plugin connected/i.test(msg);
}
