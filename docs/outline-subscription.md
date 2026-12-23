# Outline and change subscription (proposal)

Status: **the outline read is built for agents as the tool `get_outline`** ([COMMANDS.md](../COMMANDS.md)); the changes and the HTTP routes are a **proposal from a spike, not built**. The measurements and the recommendation are in [reviews/2026-12-23-figma-cache-spike.md](reviews/2026-12-23-figma-cache-spike.md). The prototype is on the branch [`spike/figma-outline`](https://github.com/0xFrann/claude-talk-to-figma-mcp/tree/spike/figma-outline/spike/figma-outline).

The plugin is a product of its own. It offers a general contract about a Figma file and knows nothing about who reads it: no consumer's files, names, statuses or repos. What a consumer does with the data lives in the consumer's repo.

## What it offers

Two reads, the same for everyone:

- **Outline**: a snapshot of pages, sections and what sits directly inside them (`id`, `name`, `type`, `parent`, position, size, number of children).
- **Changes**: what changed in that outline after a cursor.

## Options compared

| | Subscribe over the relay WebSocket (push) | Change log on disk with a cursor | Read changes since a cursor |
|---|---|---|---|
| Consumer that was offline | misses events, needs a second mechanism | catches up | catches up, or is told to resync |
| Plugin closed | silence looks like "no changes" | the file just stops growing, same problem | answers `plugin_closed`, then `resync` |
| Several consumers | yes | yes | yes, each keeps its own cursor; nothing is stored per consumer |
| Read-only | no: today any client that joins a channel can send every command | yes | yes, over HTTP `GET` (below) |
| To maintain | roles and permissions in the protocol | rotation, locks, a second copy that can go stale | one route in the relay |

**Recommended: read changes since a cursor, over HTTP `GET` on the relay.** Push can be added later as a hint ("there is something new, ask"), without changing what a consumer has to do to be correct.

```
GET http://127.0.0.1:3055/v1/files/<fileKey>/outline
GET http://127.0.0.1:3055/v1/files/<fileKey>/changes?cursor=<cursor>&limit=200
```

## What a consumer receives

```json
{
  "contract": "1.0",
  "fileKey": "abc123",
  "resync": false,
  "watched": ["0:1"],
  "changes": [
    { "seq": 41, "at": 1798035000065, "page": "0:1", "id": "1:2", "name": "Checkout", "change": "changed", "fields": ["name", "x"] },
    { "seq": 42, "at": 1798035000066, "page": "0:1", "id": "1:4", "name": "Old", "change": "deleted" }
  ],
  "cursor": "my07m58g.42",
  "more": false
}
```

- `change` is `created`, `changed` (with `fields`) or `deleted`. `at` is when the plugin noticed, not when the person edited.
- The cursor is opaque to the consumer. Inside it has the run of the plugin (epoch) and a number.
- The outline also returns a `cursor`, so nothing is lost between reading it and asking for changes.
- `watched` says which pages are followed. A change on any other page is not reported, and this is how a consumer knows.
- Changes are for knowing what to refresh. They don't replace a live read before writing or approving.

## When changes were missed

Never silence. The answer is one of these:

| Situation | Answer | What the consumer does |
|---|---|---|
| Plugin closed, or Figma closed | `503 { "error": "plugin_closed" }` | keeps its copy, marks it as old, tries later |
| Plugin was closed and is back | `resync: true, reason: "plugin_restarted"` | reads the outline again and compares it with its own copy |
| Offline for too long, the change left the log | `resync: true, reason: "cursor_too_old"` | the same |
| First time | `resync: true, reason: "no_cursor"` | reads the outline |

The plugin keeps the log in memory only. Figma's plugin API offers no way to ask what changed while the plugin was closed, so a log on disk could not fill that gap either: comparing two outlines is the way in both cases.

## Rules for building it

- **Listen with `documentchange`, not with the page's `nodechange`.** Measured on 2026-12-23: a page's `nodechange` never reported a change to a component on it, and said nothing when other pages were created, renamed or deleted; `documentchange` reported all of them. It needs every page loaded first (`loadAllPagesAsync`).
- **An event only means "something changed, scan again".** Resizing a main component also resized its instances on the same page, and Figma sent no event for them. Instances on other pages were not measured; assume the same. So one event makes every page due for a scan, and the changes come from comparing two scans, never from the event itself.
- **Read-only by construction.** Only `GET`, and the relay turns each route into one fixed read command. No parameter can name a command. The subscriber never joins the channel.
- **Only this Mac, and not web pages.** These routes don't send `Access-Control-Allow-Origin` and check the `Host` header; `/status` sends `*` today, and copying that would let any open web page read the file's outline. This does not separate programs on the same Mac: any of them can already join a channel on the WebSocket and write.
- **Asking for changes must not count as work.** `figma-restart.mjs` waits until no command has run for 2 minutes, so a consumer that polls through the command queue would block every deploy. The plugin sends its changes to the relay, the relay keeps the recent ones in memory and answers from there. Only the outline goes through the queue. If the relay restarts, the consumer gets a `resync`.
- **Versioning.** `/v1` in the route and `contract` in the answer. Within v1 fields are only added and consumers ignore what they don't know. Removing or changing a field is `/v2`, served next to `/v1` until the consumers move.

It touches protected paths (`src/socket.ts`, `ui.html`), so it needs the stricter review.

## The boundary, in one example

Someone renames a section in Figma. The product emits this, and its job ends there:

```json
{ "seq": 43, "page": "0:1", "id": "9:1", "name": "Checkout v2", "change": "changed", "fields": ["name"] }
```

A script in the consumer's repo (for example landing-factory) does the rest:

```js
const state = readJson("figma-state.json");                    // its copy and its cursor
const res = await get(`/v1/files/${KEY}/changes?cursor=${state.cursor}`);
if (res.resync || res.changes.length) {
  const outline = await get(`/v1/files/${KEY}/outline`);
  writeJson("boxes.json", toMyShape(outline));                 // its shape, its rules
  generateMap();                                               // status, links, specs: the product never sees this
  writeJson("figma-state.json", { cursor: outline.cursor });
}
```

Who runs that script, and when, is also the consumer's decision (a schedule, a hook, by hand).
