# Memory of the standing sample (A-9955, D496)

Question: does the host's memory grow with the number of pages `approval standing-discard sample` reads? In 0.4.0 one
call read every page and the container was killed (exit 137) at about 2700 open proposals.

```sh
pnpm eval:standing-sample                                  # 45 sources × 60 proposals, one page per call, the loop turns between calls
pnpm eval:standing-sample -- --no-yield                    # the same without the turn: the control
pnpm eval:standing-sample -- --sources 15 --per-source 60  # 900 open proposals
```

- **Set** (`run.ts`): an invented scope of mail sources, each with first versions of the extraction beyond the bound,
  so from the 31st on each proposal goes as `volume` and `volume-any` hits; mode `autonomous`, so the dry run adopts
  the first ones and the lexical index gets written and rolled back.
- **Run**: `standingSamplePage` page by page with `gc()` after each, one JSON line per page with `heapUsed`,
  `heapTotal`, `external`, `rss` and `maxRss` in MB. Compare ratios, not absolute MB.
- **Result** (2026-12-11, 2700 open, 14 pages): 0.4.0 in one call RSS 289 → 1423 MB, heap flat at 65 to 68 MB;
  one page per call with the loop turning between calls RSS 457 → 461 MB; without the turn (`--no-yield`) 302 → 1622
  MB. `temp_store = FILE` and `PRAGMA shrink_memory` per page changed nothing.
