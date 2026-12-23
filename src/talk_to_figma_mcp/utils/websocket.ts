import WebSocket from "ws";
import { v4 as uuidv4 } from "uuid";
import { logger } from "./logger";
import { serverUrl, defaultPort, WS_URL, reconnectInterval } from "../config/config";
import { FigmaCommand, FigmaResponse, CommandProgressUpdate, PendingRequest, ProgressMessage } from "../types";
import { FileInfo, ScreenLockedError, getRememberedFile, rememberFile, isPluginMissingError, autolaunchEnabled } from "./plugin-autolaunch";
import { ensurePluginInFile, openWhenUnlocked } from "./connect-file";
import { inheritedChannel, tellKeeper } from "./keeper-link";

// WebSocket connection and request tracking
let ws: WebSocket | null = null;
let currentChannel: string | null = null;
let lastJoinedChannel: string | null = inheritedChannel;

// The file this session joined. It goes with every command, and the plugin refuses a command meant for
// another file. Null when Figma gave no key.
let joinedFileKey: string | null = (inheritedChannel && getRememberedFile(inheritedChannel)?.fileKey) || null;

// Stable session ID for this MCP process — survives reconnections.
// Sent in join messages so the server can deduplicate reconnecting agents
// (e.g., after context compaction) instead of counting them as separate agents.
const SESSION_ID = `mcp_${process.pid}_${Date.now()}`;

// Map of pending requests for promise tracking
const pendingRequests = new Map<string, PendingRequest>();

/**
 * Connects to the Figma server via WebSocket.
 * @param port - Optional port for the connection (defaults to defaultPort from config)
 */
export function connectToFigma(port: number = defaultPort) {
  // If already connected, do nothing
  if (ws && ws.readyState === WebSocket.OPEN) {
    logger.info('Already connected to Figma');
    return;
  }

  // If connection is in progress (CONNECTING state), wait
  if (ws && ws.readyState === WebSocket.CONNECTING) {
    logger.info('Connection to Figma is already in progress');
    return;
  }

  // If there's an existing socket in a closing state, clean it up
  if (ws && (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED)) {
    ws.removeAllListeners();
    ws = null;
  }

  const wsUrl = serverUrl === 'localhost' ? `${WS_URL}:${port}` : WS_URL;
  logger.info(`Connecting to Figma socket server at ${wsUrl}...`);
  
  try {
    ws = new WebSocket(wsUrl);
    
    // Add connection timeout
    const connectionTimeout = setTimeout(() => {
      if (ws && ws.readyState === WebSocket.CONNECTING) {
        logger.error('Connection to Figma timed out');
        ws.terminate();
      }
    }, 10000); // 10 second connection timeout
    
    ws.on('open', () => {
      clearTimeout(connectionTimeout);
      logger.info('Connected to Figma socket server');
      // Reset channel on new connection
      currentChannel = null;
      if (lastJoinedChannel) rejoinChannel(lastJoinedChannel);
      else tellKeeper({ ready: true });
    });

    ws.on("message", (data: any) => {
      try {
        const json = JSON.parse(data) as ProgressMessage;

        // Handle queue position updates from server-side command queue
        if ((json as any).type === 'queue_position') {
          const queueRequestId = (json as any).id;
          if (queueRequestId && pendingRequests.has(queueRequestId)) {
            const request = pendingRequests.get(queueRequestId)!;
            request.lastActivity = Date.now();
            // Reset timeout — command is queued and will be processed eventually
            clearTimeout(request.timeout);
            request.timeout = setTimeout(() => {
              if (pendingRequests.has(queueRequestId)) {
                logger.error(`Request ${queueRequestId} timed out while queued`);
                pendingRequests.delete(queueRequestId);
                request.reject(new Error('Request to Figma timed out while queued'));
              }
            }, 300000); // 5 min timeout while queued
          }
          return;
        }

        // Handle progress updates
        if (json.type === 'progress_update') {
          const progressData = json.message.data as CommandProgressUpdate;
          const requestId = json.id || '';

          if (requestId && pendingRequests.has(requestId)) {
            const request = pendingRequests.get(requestId)!;

            // Update last activity timestamp
            request.lastActivity = Date.now();

            // Reset the timeout to prevent timeouts during long-running operations
            clearTimeout(request.timeout);

            // Create a new timeout with extended time for long operations
            request.timeout = setTimeout(() => {
              if (pendingRequests.has(requestId)) {
                logger.error(`Request ${requestId} timed out after extended period of inactivity`);
                pendingRequests.delete(requestId);
                request.reject(new Error('Request to Figma timed out'));
              }
            }, 120000); // 120 second timeout for inactivity during progress updates

            // Log progress
            logger.info(`Progress update for ${progressData.commandType}: ${progressData.progress}% - ${progressData.message}`);

            // For completed updates, we could resolve the request early if desired
            if (progressData.status === 'completed' && progressData.progress === 100) {
              // Optionally resolve early with partial data
              // request.resolve(progressData.payload);
              // pendingRequests.delete(requestId);

              // Instead, just log the completion, wait for final result from Figma
              logger.info(`Operation ${progressData.commandType} completed, waiting for final result`);
            }
          }
          return;
        }

        // Handle regular responses
        const myResponse = json.message;
        logger.debug(`Received message: ${JSON.stringify(myResponse)}`);

        // Skip command echoes (own messages broadcast back to sender)
        if (myResponse.command) {
          return;
        }

        // Handle response to a request (success or error)
        if (
          myResponse.id &&
          pendingRequests.has(myResponse.id)
        ) {
          const request = pendingRequests.get(myResponse.id)!;
          clearTimeout(request.timeout);

          // Check for error at root level or nested inside result
          const error = myResponse.error ?? (myResponse.result && myResponse.result.error);

          if (error) {
            logger.error(`Error from Figma: ${error}`);
            request.reject(new Error(String(error)));
          } else {
            request.resolve(myResponse.result ?? myResponse);
          }

          pendingRequests.delete(myResponse.id);
        } else {
          // Handle broadcast messages or events
          logger.info(`Received broadcast message: ${JSON.stringify(myResponse)}`);
        }
      } catch (error) {
        logger.error(`Error parsing message: ${error instanceof Error ? error.message : String(error)}`);
      }
    });

    ws.on('error', (error) => {
      logger.error(`Socket error: ${error}`);
      // Don't attempt to reconnect here, let the close handler do it
    });

    ws.on('close', (code, reason) => {
      clearTimeout(connectionTimeout);
      logger.info(`Disconnected from Figma socket server with code ${code} and reason: ${reason || 'No reason provided'}`);
      ws = null;

      // Reject all pending requests
      for (const [id, request] of pendingRequests.entries()) {
        clearTimeout(request.timeout);
        request.reject(new Error(`Connection closed with code ${code}: ${reason || 'No reason provided'}`));
        pendingRequests.delete(id);
      }

      // Attempt to reconnect with exponential backoff
      const backoff = Math.min(30000, reconnectInterval * Math.pow(1.5, Math.floor(Math.random() * 5))); // Max 30s
      logger.info(`Attempting to reconnect in ${backoff/1000} seconds...`);
      setTimeout(() => connectToFigma(port), backoff);
    });
    
  } catch (error) {
    logger.error(`Failed to create WebSocket connection: ${error instanceof Error ? error.message : String(error)}`);
    // Attempt to reconnect after a delay
    setTimeout(() => connectToFigma(port), reconnectInterval);
  }
}

/**
 * Join a specific channel in Figma. From then on every command is for the file the plugin reports here.
 * @param channelName - Name of the channel to join
 * @param fileKey - The file that must be on that channel; with another one there the join fails
 * @returns The file on that channel, as the plugin reports it
 */
export async function joinChannel(channelName: string, fileKey?: string): Promise<FileInfo> {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    throw new Error("Not connected to Figma");
  }

  try {
    await sendRaw("join", { channel: channelName });
    currentChannel = channelName;
    joinedFileKey = fileKey || null;

    try {
      const file = ((await sendCommandToFigma("ping", {}, 12000)) || {}) as FileInfo;
      if (currentChannel !== channelName) throw new Error("this session joined another channel meanwhile");
      if (fileKey && file.fileKey !== fileKey) {
        throw new Error(`the plugin there is in file ${file.fileKey || "without a key"}, not ${fileKey}`);
      }
      joinedFileKey = file.fileKey || null;
      lastJoinedChannel = channelName;
      tellKeeper({ channel: channelName });
      logger.info(`Joined channel: ${channelName}`);
      return file;
    } catch (verificationError) {
      if (currentChannel === channelName) leaveChannel();
      const errorMsg = verificationError instanceof Error
        ? verificationError.message
        : String(verificationError);
      logger.error(`Failed to verify channel ${channelName}: ${errorMsg}`);
      throw new Error(`Failed to verify connection to channel "${channelName}": ${errorMsg}`);
    }
  } catch (error) {
    logger.error(`Failed to join channel: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

/** Stop sending commands anywhere until the next join. */
export function leaveChannel(): void {
  currentChannel = null;
  lastJoinedChannel = null;
  joinedFileKey = null;
  tellKeeper({ channel: null });
}

function rejoinChannel(channelName: string): void {
  sendRaw("join", { channel: channelName }, 10000)
    .then(() => {
      if (!currentChannel && lastJoinedChannel === channelName) currentChannel = channelName;
      logger.info(`Rejoined channel ${channelName} after reconnecting`);
    })
    .catch((error) => {
      logger.warn(`Could not rejoin channel ${channelName}: ${error instanceof Error ? error.message : String(error)}`);
    })
    .finally(() => tellKeeper({ ready: true }));
}

/**
 * Get the current channel the connection is joined to.
 * @returns The current channel name or null if not connected to any channel
 */
export function getCurrentChannel(): string | null {
  return currentChannel;
}

/**
 * Send a command to Figma via WebSocket.
 * @param command - The command to send
 * @param params - Additional parameters for the command
 * @param timeoutMs - Timeout in milliseconds before failing
 * @returns A promise that resolves with the Figma response
 */
export async function sendCommandToFigma(
  command: FigmaCommand,
  params: unknown = {},
  timeoutMs: number = 300000
): Promise<unknown> {
  // The file this command is for. The session may join another one while the plugin is being opened.
  const channel = currentChannel;
  const fileKey = joinedFileKey;
  const send = async () => {
    const result = await sendRaw(command, params, timeoutMs);
    if (command === "ping" && channel) rememberFile(channel, result);
    return result;
  };
  try {
    return await send();
  } catch (error) {
    if (command === "join" || !channel || !isPluginMissingError(error) || !autolaunchEnabled()) {
      throw error;
    }
    await ensurePlugin(channel, fileKey, error as Error);
    if (currentChannel !== channel || joinedFileKey !== fileKey) {
      throw new Error(`${command} was not run: this session moved from channel "${channel}" to another one while its plugin was being opened`);
    }
    return send();
  }
}

// Concurrent commands for a channel wait on the same attempt.
const pluginLaunches = new Map<string, Promise<void>>();

/**
 * The plugin isn't on the channel (e.g. Figma restarted overnight): open it in the channel's file.
 * With the screen locked that can't be done, so it is left to happen on the unlock.
 */
function ensurePlugin(channel: string, joinedKey: string | null, original: Error): Promise<void> {
  let launch = pluginLaunches.get(channel);
  if (!launch) {
    launch = (async () => {
      const fileKey = joinedKey || getRememberedFile(channel)?.fileKey;
      if (!fileKey) {
        throw new Error(`${original.message}. No Figma file is known for channel "${channel}": use connect_file with the file's link.`);
      }
      let opened: string;
      try {
        opened = await ensurePluginInFile(fileKey);
      } catch (e) {
        if (e instanceof ScreenLockedError) {
          openWhenUnlocked(fileKey);
          throw new Error(`${original.message}, and ${e.message}. Try again when the screen is unlocked.`);
        }
        throw new Error(
          `${original.message}. Tried to open the Figma plugin in file ${fileKey} but failed: ` +
            `${e instanceof Error ? e.message : String(e)}. Open the plugin in Figma manually.`
        );
      }
      if (opened !== channel) {
        throw new Error(`${original.message}. File ${fileKey} is on channel "${opened}" now: join it with connect_file or join_channel.`);
      }
      logger.info(`Plugin autolaunch: plugin is back on channel ${channel}`);
    })().finally(() => {
      pluginLaunches.delete(channel);
    });
    pluginLaunches.set(channel, launch);
  }
  return launch;
}

function sendRaw(
  command: FigmaCommand,
  params: unknown = {},
  timeoutMs: number = 300000
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    // If not connected, try to connect first
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      connectToFigma();
      reject(new Error("Not connected to Figma. Attempting to connect..."));
      return;
    }

    // Check if we need a channel for this command
    const requiresChannel = command !== "join";
    if (requiresChannel && !currentChannel) {
      reject(new Error("Must join a channel before sending commands"));
      return;
    }

    const id = uuidv4();
    const request = {
      id,
      type: command === "join" ? "join" : "message",
      ...(command === "join"
        ? { channel: (params as any).channel, sessionId: SESSION_ID }
        : { channel: currentChannel }),
      message: {
        id,
        command,
        params: {
          ...(params as any),
          commandId: id, // Include the command ID in params
          ...(command !== "join" && joinedFileKey ? { expectedFileKey: joinedFileKey } : {}),
        },
      },
    };

    // Set timeout for request
    const timeout = setTimeout(() => {
      if (pendingRequests.has(id)) {
        pendingRequests.delete(id);
        logger.error(`Request ${id} to Figma timed out after ${timeoutMs / 1000} seconds`);
        reject(new Error('Request to Figma timed out'));
      }
    }, timeoutMs);

    // Store the promise callbacks to resolve/reject later
    pendingRequests.set(id, {
      resolve,
      reject,
      timeout,
      lastActivity: Date.now()
    });

    // Send the request
    logger.info(`Sending command to Figma: ${command}`);
    logger.debug(`Request details: ${JSON.stringify(request)}`);
    ws.send(JSON.stringify(request));
  });
}