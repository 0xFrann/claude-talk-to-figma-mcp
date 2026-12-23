# Spike: outline of a Figma file (throwaway, not to be merged)

Prototype and raw results behind `docs/reviews/2026-12-23-figma-cache-spike.md`. The probe plugin has its own port (3999) and works only in a throwaway file.

| Figures in the document | Where |
|---|---|
| What it costs today | `usage-2026-12-02-to-23.txt`, totals printed by `transcript-stats.py --until 2026-12-23T13:43:26.462Z` over local transcripts |
| One real inventory, and the file of 979 boxes | `other-output-2026-12-23.json` (`realInventory`, `realFile979`) |
| Outline against today's reads, stored copy with page events | `page-events-2026-12-23.json` |
| Stored copy with document events | `document-events-2026-12-23.json` |
| Slow scans, plugin restart, events of components and pages | `other-output-2026-12-23.json` |

`opsz.mjs` belongs to another task and shares the probe. The widths reported for it were measured with a different text, which is not published; the script uses a neutral one and gives other widths.
