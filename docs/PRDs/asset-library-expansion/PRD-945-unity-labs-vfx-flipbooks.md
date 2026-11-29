# PRD-945 — Unity Labs fire, smoke and explosion flipbooks as pinned web atlases

**Status:** IN PROGRESS
**Priority:** P3 — AC-1: Brackeys and Kenney particles already cover basic VFX; this adds film-grade flipbooks
**Complexity:** 3 (LOW) — one conversion script, catalog entries, one release
**Owner:** João
**Depends on:** None

## Context

- Unity Labs Paris released Houdini-made smoke, fire and explosion sequences under CC0 (blog, 2016). Formats: HDR
  linear EXR, uncompressed TGA, assembled flipbook sheets. The download page `labs.unity.com/...` did not open on
  2026-11-28: **liveness unverified**.
- Raw files are large and not web-ready. They need conversion to sRGB WebP or KTX2 atlases with a frame grid.

## Solution

Phase 1 confirms the download source and the CC0 text. If dead, record the decision and close as skipped. Otherwise
a script converts each flipbook to a 2K atlas (WebP, plus KTX2 when `toktx` is present), records rows, columns and
frame count, and publishes the atlases on a GitHub Release `vfx-flipbooks-v1` with SHA-256 pins. A `unity-labs-vfx`
entry in the curated VFX catalog makes them searchable and downloadable.

## Non-Goals

- EXR or HDR delivery; the web runtime uses LDR atlases.
- A particle system; the engine owns playback.

## Acceptance Criteria

- [ ] AC-1 [local]: `asset_search {query:"explosion flipbook"}` returns a Unity Labs atlas with CC0, grid size and frame count — proof: `npx vitest run tests/discovery-adapters.test.ts -t unity-labs-vfx` — Evidence: pending.
- [ ] AC-2 [local]: the downloaded atlas matches its pin, and a frame strip render shows the sequence in order — proof: download test plus a contact sheet in `~/Downloads/prd-938-vfx/` checked by eye — Evidence: pending.

## Execution Phases

#### Phase 1: Verify the source, convert, pin
**Status:** NOT STARTED
**Files:** `scripts/pack-vfx-flipbooks.ts`, `src/itch/catalog.ts` or a sibling VFX catalog, `tests/discovery-adapters.test.ts`
- [ ] Source and CC0 confirmed, atlases published and pinned — proof: `npx tsx scripts/pack-vfx-flipbooks.ts --verify` — covers AC-2.
- [ ] Search and download through the MCP — proof: `npx vitest run tests/discovery-adapters.test.ts -t unity-labs-vfx` — covers AC-1.

## Decisions

- 2026-11-28: Proceed. [Unity’s original blog](https://unity.com/blog/engine-platform/free-vfx-image-sequences-flipbooks) explicitly releases these sequences under CC0; its [Explosion00 flipbook ZIP](https://unity3d.com/files/labs/downloads/vfx/assets01/Explosion00/Explosion00-flipbooks.zip) returned HTTP 200, `application/zip` (3,170,716 bytes).
