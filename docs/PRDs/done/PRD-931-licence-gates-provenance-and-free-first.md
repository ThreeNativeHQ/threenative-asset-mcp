# PRD-931 — Every download carries its licence into the game, restricted licences need an override, free sources rank first

**Status:** IMPLEMENTED — 2026-11-28
**Priority:** P1 — IP risk for users who sell their games, and credit burn on paid producers
**Complexity:** 5 (MEDIUM) — one licence enum, every write path, the search ranking, the retarget donor
**Owner:** João
**Related:** Studio PRD-930 (shared pool allow-list, uploads), engine PRD-932 (licence in the build manifest,
character swap). Release chain after merge: MCP publish, then the engine pin, then the Studio bump.

## Context

The owner, 2026-11-28: users bring their own models, clips and textures, are pointed to free sources so they
do not spend credits, and uploaded assets stay out of the shared cache (IP risk).

Scan results (2026-11-28, read-only, paths relative to this repo):

- ✅ This MCP uploads nothing to a shared store. It only reads the Studio cache (`src/threenative/client.ts:197-242`).
- ❌ The licence-tag enum cannot express NC, ND, editorial, proprietary or AI-generated (`src/tools/source-directory.ts:34-41`).
- ❌ NC/ND is refused only on `fab_import_asset` (`src/fab/license.ts:23-74`). `fab_download_free_asset`
  (`src/tools/download-free-asset.ts:21`), Sketchfab (`src/discovery/adapters.ts:466-480`, marks NC, never
  refuses) and the local `asset_import_unity`/`asset_import_unreal` routes have no gate.
- ❌ Studio rows with no licence default to commercial use "yes" and attribution "no" (`src/threenative/adapter.ts:44-50`).
  The Studio profile strips licence, attribution, author, source URL and the receipt (`src/studio-profile.ts:40-63,91-102`).
- ❌ Receipts go to the global `~/Downloads/threenative-asset-mcp/...` cache (`src/discovery/acquisition.ts:458-482`),
  never into the game. `asset_download_file` and Sketchfab keep no receipt (`src/tools/direct-download.ts:26-42`,
  `src/tools/sketchfab.ts:198-218`).
- ❌ No free-first order: `McpServer` gets no `instructions` (`src/server.ts:307-310`), search scores ignore
  licence and price (`src/discovery/federation.ts:333-352`), and `README.md:167` says only ElevenLabs costs
  money (`texture_project_paint` spends OpenRouter credits too).
- ⚠️ `asset_retarget_animations` takes only pinned Quaternius UAL donors (`rig/animation-catalog.json`). A
  user's own clip (Mixamo FBX converted to GLB) cannot be the donor.

## Decisions

- **Restricted licences: refuse by default, named override** (owner, 2026-11-28). NC, ND and editorial assets
  refuse on every write path unless the call passes `allowNonCommercial: true`. The override is written to the
  provenance file and to `CREDITS.md`.
- **Free first** (owner, 2026-11-28): server instructions plus a licence- and price-aware ranking. Paid
  producers (`texture_project_paint`, `audio_generate_sound`) come last.
- A missing licence is "unknown", never "commercial yes".

## Execution Phases

#### Phase 1: Licence gates on every write path
**Status:** VERIFIED
**Files:** `src/tools/source-directory.ts`, `src/discovery/types.ts`, `src/discovery/acquisition.ts`,
`src/tools/download-free-asset.ts`, `src/tools/direct-download.ts`, `src/tools/sketchfab.ts`,
`src/unreal/import-unreal.ts`, `src/unity/import-unity.ts`, `src/threenative/adapter.ts`.
- [x] The licence enum gains `cc-by-nc`, `cc-by-nd`, `editorial`, `proprietary` and `ai-generated`. Every write
      path refuses NC, ND and editorial with `ASSET_LICENSE_RESTRICTED` unless `allowNonCommercial: true`. Red
      test first: a Sketchfab CC-BY-NC download succeeds today. proof: `pnpm test tests/license-gates.test.ts` (11 tests passed after review, including the Studio audio gate and Fab choice of entitlement).
- [x] A Studio row with no licence reads `commercialUse: "unknown"`, `attribution: "unknown"`. proof:
      `pnpm exec vitest run tests/threenative-catalog.test.ts` (8 passed in the related 16-test run).

#### Phase 2: The licence travels into the game
**Status:** VERIFIED
**Files:** `src/discovery/acquisition.ts`, `src/tools/direct-download.ts`, `src/tools/sketchfab.ts`,
`src/studio-profile.ts`.
- [x] Every write path puts `<file>.license.json` (licence, author, attribution text, source URL, origin,
      override flag) next to the output in the game and adds one line to the game's `CREDITS.md`. proof:
      `pnpm test tests/provenance-sidecar.test.ts` (4 tests passed after review, including project aliases and malformed sidecars).
- [x] The Studio profile keeps licence, attribution and source URL, and keeps the "SPENDS" prefix inside the
      160-character cut. proof: `pnpm test tests/threenative-studio-formats.test.ts` (5 tests passed after review, including list-valued authors).

#### Phase 3: Free first, and the user's own clips
**Status:** VERIFIED
**Files:** `src/server.ts`, `src/discovery/federation.ts`, `src/tools/source-directory.ts`, `README.md`,
`src/tools/rig.ts`, `src/rig/`.
- [x] Server `instructions` state the order: the game's own files, free CC0 catalogs, the ThreeNative cache,
      a sculpt or procedural bake, then a paid producer. Each source carries `cost: "free" | "credits"`. The
      ranking puts CC0 and free first. `README.md:167` names every paid tool. proof:
      `pnpm test tests/search-assets.integration.test.ts` (11 tests passed in the 322-test run, including the CC0 comparison and MCP initialize instructions).
- [x] `asset_retarget_animations` accepts a local GLB clip as the donor (a Mixamo FBX converted to GLB, with
      the `mixamorig:` bone map). proof: `pnpm test tests/retarget-user-donor.test.ts` (passed in the 322-test run). Rendered and visually checked `~/Downloads/prd-931/mixamo-style-user-donor.gif` (512 × 256, 12 frames).

## Blocked on

- Nothing outside this repo. The publish and the engine and Studio bumps follow the release-chain skill.

## Non-Goals

- No price lookup on marketplace listings. `cost` is a static field per source.
- No BVH donor.
