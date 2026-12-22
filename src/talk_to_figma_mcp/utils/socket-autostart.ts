import net from "net";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { logger } from "./logger";
import { serverUrl, defaultPort } from "../config/config";

/**
 * Ensures the WebSocket relay (dist/socket.js) is running on localhost.
 *
 * The Figma plugin runs sandboxed and can't start processes, so after a reboot
 * nothing is listening on the port. The MCP server is started by Claude, so it
 * starts the relay itself (detached, outlives this process) when the port is free.
 *
 * Disable with FIGMA_SOCKET_AUTOSTART=0. Only applies to --server=localhost.
 */
export async function ensureSocketServer(port: number = defaultPort): Promise<void> {
  if (serverUrl !== "localhost" || process.env.FIGMA_SOCKET_AUTOSTART === "0") return;
  if (await isListening(port)) return;

  const socketScript = findSocketScript();
  if (!socketScript) {
    logger.warn("Socket autostart: socket.js not found next to the MCP server build");
    return;
  }
  const bun = findBun();
  if (!bun) {
    logger.warn("Socket autostart: bun not found (socket server needs Bun). Run `bun socket` manually.");
    return;
  }

  const logFile = path.join(os.tmpdir(), "claude-talk-to-figma-socket.log");
  const out = fs.openSync(logFile, "a");
  const child = spawn(bun, ["run", socketScript], {
    detached: true,
    stdio: ["ignore", out, out],
    cwd: path.dirname(socketScript),
  });
  child.unref();
  logger.info(`Socket autostart: started relay (pid ${child.pid}) on port ${port}, log: ${logFile}`);

  // Give it a moment so the first connect attempt usually succeeds;
  // connectToFigma retries on its own anyway.
  for (let i = 0; i < 20; i++) {
    if (await isListening(port)) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  logger.warn("Socket autostart: relay did not start listening in time");
}

function isListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(500, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

function findSocketScript(): string | null {
  // MCP entry is dist/talk_to_figma_mcp/server.js → relay is dist/socket.js
  const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
  const candidates = [
    process.env.FIGMA_SOCKET_SCRIPT || "", // set by the session keeper
    path.resolve(path.dirname(entry), "../socket.js"),
    path.resolve(path.dirname(entry), "../socket.cjs"),
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

function findBun(): string | null {
  const candidates = [
    process.env.BUN_INSTALL ? path.join(process.env.BUN_INSTALL, "bin", "bun") : "",
    path.join(os.homedir(), ".bun", "bin", "bun"),
    "/opt/homebrew/bin/bun",
    "/usr/local/bin/bun",
    ...(process.env.PATH || "").split(path.delimiter).map((d) => path.join(d, "bun")),
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}
