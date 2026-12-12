# Memory of the standing sample (A-9955, D496) and of the standing dry run (P-13386)

Question: does the host's memory grow with the number of pages `approval standing-discard sample` reads? In 0.4.0 one
call read every page and the container was killed (exit 137) at about 2700 open proposals. The same holds for the dry
run the approval page computes before a standing attestation (`POST /approval/discard-policies/standing`), which read
every page in one synchronous run up to 0.5.0.

```sh
pnpm eval:standing-sample                                  # 45 sources × 60 proposals, one page per call, the loop turns between calls
pnpm eval:standing-sample -- --no-yield                    # the same without the turn: the control
pnpm eval:standing-sample -- --sources 15 --per-source 60  # 900 open proposals
pnpm eval:standing-sample -- --dry-run                     # the approval page's dry run, one call over every page
pnpm eval:standing-sample -- --dry-run --no-gc             # the same without the forced gc(), as a host runs
```

- **Set** (`run.ts`): an invented scope of mail sources, each with first versions of the extraction beyond the bound,
  so from the 31st on each proposal goes as `volume` and `volume-any` hits; mode `autonomous`, so the dry run adopts
  the first ones and the lexical index gets written and rolled back.
- **Run**: `standingSamplePage` page by page with `gc()` after each, one JSON line per page with `heapUsed`,
  `heapTotal`, `external`, `rss` and `maxRss` in MB. Compare ratios, not absolute MB. With `--dry-run` one call of
  `standingDryRun` instead, measured with `gc()` before each page of the rerun and after the last, then its count.
- **Result** (2026-12-11, 2700 open, 14 pages): 0.4.0 in one call RSS 289 → 1423 MB, heap flat at 65 to 68 MB;
  one page per call with the loop turning between calls RSS 457 → 461 MB; without the turn (`--no-yield`) 302 → 1622
  MB. `temp_store = FILE` and `PRAGMA shrink_memory` per page changed nothing.
- **Result of `--dry-run`** (2026-12-12, 2700 open, 14 pages, the same count `volume` 1348, `volume-any` 1350, D497):
  with `gc()` forced before each page 0.5.0 in one synchronous run RSS 380 → 1669 MB, heap flat at 66 to 69 MB; with a
  turn of the event loop (`setImmediate`) between two pages RSS 339 → 478 MB, flat from the second page on (473 to 478
  MB). Without the forced `gc()` (`--no-gc`) 326 → 1783 MB against 319 → 667 MB: the turn still frees the native memory
  of each page, the heap is collected on V8's own schedule.
