# One MCP server version per computer

Since 2026-12-21, open Claude sessions move to the new MCP server when a deploy finishes. Nobody reconnects anything.

## How it works

```
Claude ──stdio──► session keeper ──stdio──► server, version N        (one pair per session)
                  dist/…/server.js          .figma-live/versions/<id>/server.js
```

- Claude starts `dist/talk_to_figma_mcp/server.js`, as always. That file is now the **session keeper** (`src/talk_to_figma_mcp/session-keeper.ts`): it runs the real server (`server.ts`, built as `tools-server.js`) as a child and passes messages through.
- A deploy that finished well copies `tools-server.js` to `.figma-live/versions/<id>/` in the live checkout and then replaces `.figma-live/current.json` in one step. Keepers read only that file, every 2 s, never `dist/`. A failed deploy does not touch it. The id is the content, so a deploy that does not change the server restarts nothing.
- To swap, a keeper waits until the session has no call in flight, holds new messages, starts the new server, repeats `initialize`, lets it rejoin the session's channel (without a `ping`), stops the old one, sends `tools/list_changed` and releases the held messages.
- If the new server does not start, the session stays on the old one. It tries again after 30 s and 5 min, and says why in its log and in `sessions`.
- A call written for a tool that changed or no longer exists answers an error with the current definition, and nothing is sent to Figma.
- In a worktree or a package install nothing is published, so the keeper runs the server next to it in its own process, as before.

`node scripts/figma-restart.mjs sessions` (reads only) says which version each open session runs, its channel and folder, and which ones still need a restart by hand.

## Limits

- The keeper itself does not update in open sessions: a change to `session-keeper.ts` reaches the sessions opened after it. Keep it small, and keep `current.json` readable by older keepers.
- What Claude reads once, in `initialize` (server name, capabilities, instructions), stays as it was when the session opened. New kinds of capability, such as resources, need a new session.
- The swap needs the client to send `initialize`. If an SDK update drops that step, sessions stay behind and `sessions` shows it.
- The published server uses the checkout's `node_modules`.
- A server that starts well and dies within 10 s of a swap ends the session's connection.

## Why this and not one shared HTTP server

Tried on 2026-12-21 with the installed Claude Code (2.1.348), a temporary config and a scripted stand-in for the model API, so the client was real and the model was not.

| | A. Keeper per session (chosen) | B. One HTTP server for all |
|---|---|---|
| Changed tools in an open session | Yes: added, changed and removed tools were right on the next turn | After a restart of the server, known tools worked, but the list was still the old one for the turns tried and new tools failed |
| Server away for 6 s | Not possible: the old one serves until the new one is ready | Calls fail: `MCP server "fig" is not connected` |
| Call in flight | Finishes on the old version | Cut, unless the HTTP server also swaps children, which is A plus a network service |
| Session state (channel) | One process per session, as today | The server keeps one channel per process: needs a rewrite of `websocket.ts` |
| Who starts it | Claude | Something new, such as a launchd service |
| Security | No port | Loopback only, plus `Origin` and `Host` checks and a token |
| Claude configuration | No change | Changes from `command` to `url` |
| Distance from upstream | One new file, one small helper, a few lines in `websocket.ts` and `socket-autostart.ts` | Large |
| Memory, 9 sessions | 672 MB (497 MB before; about 19 MB more per session) | Not measured with the real server; one process is about 55 MB |

Other measurements of A: nine sessions changed version between 0.7 and 1.2 s after the publish, and a keeper uses no measurable CPU while idle (20 s).

Checked in Claude Code in the streaming mode that the SDK uses, with the real server and relay on another port and a fake plugin: two sessions on two channels, a deploy during a 5 s call, an added, a renamed and a removed tool, and a version that does not start. Not checked: the interactive terminal, a session with a real model, and the real Figma plugin.
