import fs from "fs";
import os from "os";
import path from "path";
import { execFile } from "child_process";
import { logger } from "./logger";
import { sleep } from "./sleep";

/**
 * Opens the Figma plugin in a file, by the file's key (macOS only).
 *
 * Figma never reopens plugins after it restarts, and no API starts them, so this drives the desktop app:
 *
 *   1. `open figma://file/<fileKey>` opens the file's tab, or brings it to the front. The key is the only
 *      thing that says which file: names repeat ("Untitled").
 *   2. Click Plugins → Development → <plugin name>, only after seeing the front tab change: in any other
 *      file the click would restart the plugin and cut another agent's command.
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

export async function screenLocked(): Promise<boolean> {
  const out = await run("ioreg", ["-n", "Root", "-d1", "-a"]);
  return /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(out);
}

async function hasWindow(): Promise<boolean> {
  return Number(await inFigma("get count of windows").catch(() => "0")) > 0;
}

/** The title of the tab in front: the Window menu ends with the open windows, also with the screen locked. */
async function frontTitle(): Promise<string | null> {
  return inFigma('get name of last menu item of menu 1 of menu bar item "Window" of menu bar 1').catch(() => null);
}

/** The title once it is no longer `title`, or null if it stays. */
async function titleAfter(title: string | null, tries: number): Promise<string | null> {
  for (let i = 0; i < tries; i++) {
    const now = await frontTitle();
    if (now && now !== title) return now;
    await sleep(250);
  }
  return null;
}

/**
 * Bring the file's tab to the front, and throw unless the front tab changed because of it.
 * Figma tells outside which tab is in front only by its name, and two files can have the same one, so
 * this goes through Figma's home: from there, opening any file changes the title.
 */
async function showFile(fileKey: string): Promise<string> {
  const before = await frontTitle();
  await run("open", ["figma://files/recents-and-sharing"]);
  const home = (await titleAfter(before, 12)) || before; // unchanged when it already was at home
  await run("open", [`figma://file/${fileKey}`]);
  const title = await titleAfter(home, 40);
  if (!title) throw new Error("Figma did not bring that file to the front, so its plugin menu was not touched");
  return title;
}

/**
 * Open the file's tab and click the plugin's menu item once. Clicking it where the plugin already runs
 * restarts it. Resolves with what was done; it does not know if the plugin started.
 */
export async function openPlugin(fileKey: string): Promise<string> {
  if (!autolaunchEnabled()) throw new Error("plugin autolaunch is disabled or this is not macOS");
  if (await screenLocked()) throw new ScreenLockedError();

  await run("open", ["-a", "Figma"]);
  for (let i = 0; i < 60 && !(await hasWindow()); i++) await sleep(500);
  const title = await showFile(fileKey);
  await sleep(1000);

  if (await screenLocked()) throw new ScreenLockedError();
  if (!(await hasWindow())) throw new Error("Figma has no open window");
  if ((await frontTitle()) !== title) throw new Error("another tab came to the front in Figma, so its plugin menu was not touched");
  await inFigma(
    `click menu item "${PLUGIN_MENU_NAME}" of menu 1 of menu item "Development" of menu 1 of menu bar item "Plugins" of menu bar 1`
  );
  const summary = `opened figma://file/${fileKey} and ran "${PLUGIN_MENU_NAME}"`;
  logger.info(`Plugin autolaunch: ${summary}`);
  return summary;
}

function lockHolder(file: string): { pid: number; alive: boolean } | null {
  let pid: number;
  try {
    pid = Number(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  try {
    process.kill(pid, 0); // pid 0 (a lock still being written) counts as alive
    return { pid, alive: true };
  } catch (e) {
    return { pid, alive: (e as NodeJS.ErrnoException).code === "EPERM" };
  }
}

/** Remove the lock a dead process left. If another process replaced it meanwhile, put that one back. */
function clearDeadLock(pid: number): void {
  const taken = `${LAUNCH_LOCK}.${process.pid}`;
  try {
    fs.renameSync(LAUNCH_LOCK, taken);
    if (lockHolder(taken)?.pid !== pid) fs.linkSync(taken, LAUNCH_LOCK);
  } catch {
    // another process cleared it first
  } finally {
    fs.rmSync(taken, { force: true });
  }
}

/**
 * Only one process at a time may drive Figma's window: with two, one opens its tab between the other's
 * tab and click, and the plugin starts in the wrong file. Every session has its own MCP server.
 */
export async function withLaunchLock<T>(work: () => Promise<T>, waitMs = 120_000): Promise<T> {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      fs.writeFileSync(LAUNCH_LOCK, String(process.pid), { flag: "wx" });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const holder = lockHolder(LAUNCH_LOCK);
    if (holder && !holder.alive) clearDeadLock(holder.pid);
    else if (Date.now() >= until) throw new Error("another session is still opening a Figma file; try again in a minute");
    else await sleep(500);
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
