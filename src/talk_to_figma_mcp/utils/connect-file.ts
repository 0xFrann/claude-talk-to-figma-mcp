import WebSocket from "ws";
import { randomUUID } from "crypto";
import { defaultPort, serverUrl, WS_URL } from "../config/config";
import { logger } from "./logger";
import {
  FileInfo, ScreenLockedError, autolaunchEnabled, getRememberedFile, openPlugin, rememberFile, screenLocked, withLaunchLock,
} from "./plugin-autolaunch";
import { sleep } from "./sleep";

/** Finds, or opens, the plugin of one Figma file. A file is always its fileKey, never its name. */

const PING_TIMEOUT_MS = 4000;
const LAUNCH_ATTEMPTS = 3;
const ANSWER_TRIES = 12; // one a second
const UNLOCK_POLL_MS = 3000;
const UNLOCK_WAIT_MS = 24 * 60 * 60 * 1000;

const KEY = "[0-9a-zA-Z]{22,128}";

/** The fileKey in a Figma link (the branch's own key in a link to a branch), or the key itself. */
export function parseFileKey(input: string): string {
  const text = input.trim();
  if (new RegExp(`^${KEY}$`).test(text)) return text;
  const link = new RegExp(
    `^(?:https?://(?:www\\.)?figma\\.com|figma:/)/(?:file|design|board|proto)/(${KEY})(?:/branch/(${KEY}))?(?:[/?#]|$)`
  ).exec(text);
  if (!link) throw new Error(`"${text}" is not a link to a Figma design or FigJam file, nor a fileKey`);
  return link[2] || link[1];
}

type PluginInfo = FileInfo & { startedAt?: string };

interface RelayStatus {
  queue: { channels: { channel: string; queueDepth: number; isProcessing: boolean }[] };
  channels: { channel: string; plugins: number }[];
}

const wsBase = serverUrl === "localhost" ? `${WS_URL}:${defaultPort}` : WS_URL;

async function relayStatus(): Promise<RelayStatus> {
  const response = await fetch(`${wsBase.replace(/^ws/, "http")}/status`, { signal: AbortSignal.timeout(PING_TIMEOUT_MS) }).catch(() => {
    throw new Error(`the relay does not answer at ${wsBase}`);
  });
  return (await response.json()) as RelayStatus;
}

/** Ping a channel on its own connection, without joining this session to it. Null when it does not answer. */
function pingChannel(channel: string): Promise<PluginInfo | null> {
  return new Promise((resolve) => {
    const socket = new WebSocket(wsBase);
    const joinId = randomUUID();
    const pingId = randomUUID();
    const done = (info: PluginInfo | null) => {
      clearTimeout(timer);
      socket.close();
      resolve(info);
    };
    const timer = setTimeout(() => done(null), PING_TIMEOUT_MS);
    socket.on("error", () => done(null));
    socket.on("open", () => socket.send(JSON.stringify({ id: joinId, type: "join", channel, sessionId: `find_${pingId}` })));
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()).message;
      if (message?.id === joinId) {
        socket.send(JSON.stringify({ id: pingId, type: "message", channel, message: { id: pingId, command: "ping", params: { commandId: pingId } } }));
      } else if (message?.id === pingId && !message.command) {
        done(message.error || message.result?.error ? null : message.result);
      }
    });
  });
}

interface FoundPlugin {
  channel: string;
  answered: boolean;
  fileKey?: string;
  startedAt?: string;
}

/** Every connected plugin. One that is busy or does not answer counts as in the file it had last time. */
async function connectedPlugins(): Promise<FoundPlugin[]> {
  const status = await relayStatus();
  const busy = new Set(status.queue.channels.filter((q) => q.isProcessing || q.queueDepth > 0).map((q) => q.channel));
  const plugins = status.channels.filter((c) => c.plugins > 0).map((c) => c.channel);
  return Promise.all(plugins.map(async (channel) => {
    const info = busy.has(channel) ? null : await pingChannel(channel);
    if (!info) return { channel, answered: false, fileKey: getRememberedFile(channel)?.fileKey };
    rememberFile(channel, info);
    return { channel, answered: true, fileKey: info.fileKey, startedAt: info.startedAt };
  }));
}

/**
 * The channel whose plugin says it is in this file, or null. Throws if a plugin that does not answer could be in it:
 * opening the plugin again would cut its command.
 */
export async function findChannel(fileKey: string): Promise<string | null> {
  return channelOf(await connectedPlugins(), fileKey);
}

function channelOf(found: FoundPlugin[], fileKey: string): string | null {
  const match = found.find((f) => f.fileKey === fileKey && f.answered) || found.find((f) => f.fileKey === fileKey);
  if (match) return match.channel;
  const unknown = found.filter((f) => !f.answered && !f.fileKey);
  if (unknown.length) {
    throw new Error(`the plugin on channel ${unknown.map((f) => f.channel).join(", ")} is busy and may be this file; try again in a moment`);
  }
  return null;
}

/**
 * The plugin that (re)started somewhere else since `before`: the click landed in its file. One that was
 * busy then gave no startedAt to compare, so its start is compared with the time of the first click.
 */
function startedElsewhere(before: FoundPlugin[], now: FoundPlugin[], clickedAt: number): FoundPlugin | undefined {
  return now.find((plugin) => {
    if (!plugin.answered) return false;
    const old = before.find((b) => b.channel === plugin.channel);
    if (!old) return true;
    return old.answered ? old.startedAt !== plugin.startedAt : Date.parse(plugin.startedAt || "") >= clickedAt;
  });
}

/** The channel of the plugin in this file, opening the plugin first if it is not running. */
export function ensurePluginInFile(fileKey: string): Promise<string> {
  return withLaunchLock(async () => {
    let problem = "";
    const before = await connectedPlugins();
    const running = channelOf(before, fileKey);
    if (running) return running;
    const clickedAt = Date.now(); // a moment before, and the same clock as the plugin's startedAt
    for (let attempt = 0; attempt < LAUNCH_ATTEMPTS; attempt++) {
      try {
        await openPlugin(fileKey);
        problem = "Figma did not start the plugin in that file (is the file accessible with the account open in Figma?)";
      } catch (e) {
        if (e instanceof ScreenLockedError || !autolaunchEnabled()) throw e;
        problem = e instanceof Error ? e.message : String(e); // the tab may still be loading
        await sleep(2000);
        continue;
      }
      for (let i = 0; i < ANSWER_TRIES; i++) {
        await sleep(1000);
        const now = await connectedPlugins().catch(() => []);
        const started = now.find((plugin) => plugin.answered && plugin.fileKey === fileKey);
        if (started) return started.channel;
        const other = startedElsewhere(before, now, clickedAt);
        if (other) throw new Error(`the plugin started in file ${other.fileKey || "without a key"} (channel ${other.channel}) instead; it was not tried again`);
      }
    }
    throw new Error(problem);
  });
}

const waiting = new Set<string>();

/** Open the plugin in this file as soon as the screen is unlocked, while this process lives. */
export function openWhenUnlocked(fileKey: string): void {
  if (waiting.has(fileKey)) return;
  waiting.add(fileKey);
  const until = Date.now() + UNLOCK_WAIT_MS;
  (async () => {
    while (Date.now() < until) {
      await sleep(UNLOCK_POLL_MS);
      if (await screenLocked().catch(() => true)) continue;
      try {
        logger.info(`Screen unlocked: file ${fileKey} is on channel ${await ensurePluginInFile(fileKey)}`);
        return;
      } catch (e) {
        if (e instanceof ScreenLockedError) continue;
        logger.warn(`Screen unlocked, but the plugin did not open in ${fileKey}: ${e instanceof Error ? e.message : e}`);
        return;
      }
    }
  })().finally(() => waiting.delete(fileKey));
}
