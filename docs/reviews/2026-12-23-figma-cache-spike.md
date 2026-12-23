# Spike: a local cache of the Figma file (2026-12-23)

**Recommendation: do it smaller.** Add one general read, the outline of the file, scanned when someone asks. Don't keep a stored copy that changes edit it. The time a cache would save is small; what costs is the number of calls and the size of the answers, and a compact outline fixes both.

The question was whether to keep a simple tree of the file (pages, sections, frames), updated by every change that passes through the MCP, so agents know what is in Figma without reading it again.

## What to build, in order

1. **`get_outline`**: one call, scanned live. Pages, sections and what sits directly inside them, in compact rows, with filters (page, parent, type, name) and the time of the scan.
2. **Outline and changes for external consumers**, read-only over HTTP: [outline-subscription.md](../outline-subscription.md). Build it when the first consumer is ready to use it. It touches protected paths.
3. **Not now**: a stored tree edited change by change, a copy on disk, or a stored index of texts, components and annotations.

Layout checks (overlaps, loose frames, names) need only the outline. Naming rules belong to whoever defines them, outside the plugin.

## What it costs today

From local agent transcripts, 2026-12-02 to 2026-12-23. Tokens are estimated as characters / 4 throughout.

| | |
|---|---|
| Figma calls | 9,290 calls, 2.06 M tokens returned |
| Typical (median) time of a read | about 0.1 s |
| Reads of the document, a page or a section | 298 calls, 183 k tokens (9%): roughly what an outline can replace |
| Identical reads repeated on the same day, by any session | 290 calls, 200 k tokens |
| One real inventory of a file, 979 boxes | 58 calls, 41 k tokens read, and about 20 k more written by the agent to copy the answers to files |

## Outline against today's reads

Test page: 26,047 nodes, 1,022 of them in the outline.

| | Today | Outline |
|---|---|---|
| Whole page | 22 calls, 0.2 s in the plugin, 33.6 k tokens | 1 call, 0.12 s, 17.2 k tokens |
| Only the sections | same calls | 378 tokens |
| Real file of 979 boxes (calculated from its data) | 66 calls, 39.7 k tokens | 1 call, 22.6 k tokens; sections only, 1.3 k |
| Read by a script | not available without the agent | 0 agent tokens |

- The 0.2 s has no agent in between. With one, each call is also a model turn: the real inventory took almost 4 minutes, including writing the files.
- A stored copy answers in 14 ms and a live scan in 122 ms. Nobody notices 0.1 s, and this is why storing it is not worth it.
- Scans were slower right after the plugin started and with the screen locked: 1 s for the same page, 2.7 s for the largest page of the test file, 3.8 s for the whole file.
- Texts, components and annotations of that page: 2.2 s to walk and 383 KB (about 96 k tokens). Better searched when needed (`find_nodes`) than stored.

## How often a stored copy was wrong

Edits made outside the MCP path (rename, move, delete, group, undo, main components and more), each compared with a fresh scan.

| Way of keeping the copy | Wrong about 1 s after the edit |
|---|---|
| Updated only by what passes through the MCP (the original idea) | 40 of 40 |
| Edited in place by each Figma page event | 14 of 40 |
| Page event means "scan again" | 4 of 40, all on main components |
| Document event means "scan again" (second run) | 0 of 21 |

- **Events arrive late**: about 0.2 to 1.3 s after the edit. Until then even the last row is wrong (21 of 21 right after the edit). A live scan has no such gap.
- **Page events have a hole**: the `nodechange` of the page never reported a change to a component on that page. It also said nothing when other pages were created, renamed or deleted. `documentchange` reported all of them.
- **Instances**: when a main component was resized, its instances on the same page changed size too, without an event of their own. Instances on other pages were not measured.
- **Cost of listening**: moving about 1,100 nodes at once produced one event. Marking "scan again" costs nothing noticeable; editing the copy in place took 0.2 to 0.4 s.

## The questions of the task

| Question | Answer |
|---|---|
| Can the plugin hear changes made by hand? | Expected, with `documentchange`, while it is open; tested only with edits made by code inside the plugin. It needs all pages loaded first |
| Changes while the plugin was closed? | Figma's plugin API has no way to ask. When it opens, scan again and compare two outlines |
| Where does it live? | In the plugin's memory: one plugin per file serves every agent. The relay would keep only recent changes, for external consumers |
| How does an answer say how fresh it is? | It carries the time of its scan. `get_outline` always scans, so there is nothing to force |
| Can approvals rely on it? | **No.** Use it to find and plan. Read the node live before writing and when verifying |
| Can it feed the Figma map of another repo? | Yes. The outline has all the data; the conversion and the update script live in that repo |

Freshness for that map: after a change with the plugin open, through the MCP or by hand, up to date at the next read, because it scans. The notice that something changed takes about a second. With the plugin closed nothing can be read; when it opens, the consumer is told to read everything again.

## What was not tested

- **Edits with the mouse or keyboard.** The edits were made by code inside the plugin, bypassing the cache's MCP path. The screen was locked when the test through Figma's menus was due.
- **Edits by another person** in the same file.
- **Instances on other pages** than their main component.
- **Loading a large file cold.** The test file's pages loaded at once. On a large file `loadAllPagesAsync` can take seconds; measure it before turning on `documentchange` there.
- **The HTTP routes.** Only the plugin side of the changes contract ran in Figma: a restart of the plugin answered `resync: true, reason: "plugin_restarted"`.

Prototype, scripts and raw results: branch [`spike/figma-outline`](https://github.com/0xFrann/claude-talk-to-figma-mcp/tree/spike/figma-outline/spike/figma-outline); its README says which file backs each figure. The real file and the agent transcripts are private: only their totals are there. It is throwaway and is not to be merged.
