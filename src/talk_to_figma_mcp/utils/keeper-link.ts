/**
 * What the server tells the session keeper that started it (session-keeper.ts), so that the next
 * version takes over on the same channel. Does nothing when the server runs on its own.
 */

const linked = process.env.FIGMA_KEEPER_CHILD === "1" && typeof process.send === "function";

/** The channel the version before this one was on. */
export const inheritedChannel: string | null = (linked && process.env.FIGMA_KEEPER_CHANNEL) || null;

export function tellKeeper(message: { channel?: string | null; ready?: true }): void {
  if (linked && process.connected) process.send!(message);
}

// If the keeper is killed, nobody is left to stop this process.
if (linked) process.on("disconnect", () => process.exit(0));
