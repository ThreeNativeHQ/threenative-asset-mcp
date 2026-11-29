# PRD-940 — Every pinned clip is searchable, and KayKit Character Animations joins the library

**Status:** IMPLEMENTED · Studio follow-up blocked on owner
**Priority:** P1 — AC-1: `asset_search` cannot find "strafe" or "sword slash" today; agents fall back to paid generation
**Complexity:** 4 (MEDIUM) — one adapter, one catalog generator change, one new pinned release, retarget across skeletons
**Owner:** João
**Depends on:** None

## Context

- `src/rig/animation-catalog.json` pins 172 Quaternius UAL1/UAL2 clips, each a GLB donor on the GitHub Release
  `animation-assets-v0.8.0` with SHA-256 and joint count. Studio reads this UAL-only file directly.
- `asset_search` (`src/discovery/adapters.ts`) returns UAL only as two whole itch packs (`src/itch/catalog.ts`),
  so an agent searching "walk backwards" gets a 100 MB zip or nothing.
- UAL has forward gait only. The engine already uses KayKit Character Animations 1.1 (CC0) for backwards and
  strafe clips: `threenative-engine/docs/verification/vq04/kaykit-provenance.md` (zip SHA-256 `65882f31…`,
  skeleton `Rig_Medium`, 23 joints).
- Studio mirrors every selectable catalog clip to R2 (`threenative-live-studio/scripts/seed-animation-library-r2.mjs`).

## Solution

1. Add an `animation-library` adapter in `src/discovery/adapters.ts` over the pinned catalog. It matches query
   words against clip name, library and variant, returns `type: "animation"`, CC0 licence, `canDownloadNow: true`
   and the donor URL. `get` returns the donor file so `asset_download` works with no new tool.
2. Extend the catalog generator (`buildAnimationCatalog`, `src/rig/catalog.ts`) with a `kaykit` library source
   pinned to the zip above. Publish each KayKit clip as its own donor GLB to a new release
   `animation-assets-v0.9.0`. KayKit pins and their `kaykit-rig-medium` skeleton label live in
   `src/rig/animation-catalog-kaykit.json`. The MCP labels UAL clips `ual` in memory and leaves
   Studio's UAL JSON byte-identical to main.
3. Retarget across skeletons through the existing world-space rest correction. A KayKit clip that cannot map onto
   the UAL mannequin fails with a named error, never a silent bind-pose.

Hosting: GitHub Release assets (rule 2 of the README). No R2 write from this repo.

The published KayKit set contains 132 single-clip donors from all eight
Rig_Medium GLB sets, including one calibration pose. Their animation tracks
come from the official in-place originals.

## Decisions

2026-11-29 (coordinator): no authored root motion; KayKit clips ship as published (in place).

## Non-Goals

- 100STYLE, ACCAD, KinemIQ (see README verdicts).
- Animated preview videos per clip. `asset_preview_animation` exists for one clip on demand.

## Acceptance Criteria

- [x] AC-1 [local]: `asset_search {query:"strafe left", types:["animation"]}` through the packed MCP returns the KayKit `Running_Strafe_Left` clip first, with its donor URL and CC0 licence — proof: `npx vitest run tests/mcp-smoke.test.ts -t animation` — Evidence: passed over the installed tarball with the default federation. KayKit in-place strafe ranked first with its CC0 licence and pinned donor URL.
- [x] AC-2 [local]: `asset_download` of that result writes a GLB whose SHA-256 matches the catalog pin — proof: same test — Evidence: passed. The downloaded file had a GLB header and its independently computed SHA-256 matched the catalog and receipt.
- [x] AC-3 [local]: The in-place KayKit `Running_Strafe_Left` retargets onto the UAL mannequin, every output track is finite with increasing times, the leg and hip rotation channels animate, and a missing role fails with `RIG_INVALID_INPUT`. Proof: `npx vitest run tests/rig-kaykit-library.integration.test.ts`. Passed on the pinned 65-joint mannequin with zero root displacement. Removing the donor head produced the named error and no output.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Per-clip search | `asset_search` → federation → `animation-library` adapter | Whole-pack UAL itch results stay for full downloads | AC-1 |
| KayKit donors | `asset_retarget_animations` → `pinnedDonorFor` | New library beside `ual1`/`ual2` | AC-3 |
| Studio R2 mirror | `seed-animation-library-r2.mjs` reads the catalog | Owner follow-up for Studio contract and reseed | Blocked on |

## Blocked on

- Studio's KayKit adoption and R2 reseed remain owner steps. Studio continues using the unchanged UAL catalog. Before reseeding KayKit with `--remote`, Studio needs to load the separate KayKit catalog and support the KayKit library ID and object keys, in-place-only variants and the calibration record's name.

## Execution Phases

#### Phase 1: Pinned clips are searchable
**Status:** DONE
**Files:** `src/discovery/adapters.ts`, `tests/discovery-adapters.test.ts`, `docs/tools.md`
- [x] Red test first: search "jump" returns zero animation clips today, then the UAL `Jump` clips after — proof: `npx vitest run tests/discovery-adapters.test.ts -t animation-library` — covers AC-1 for UAL. Failed before the adapter existed, then passed (2 tests).

#### Phase 2: KayKit library, pinned and retargetable
**Status:** DONE
**Files:** `src/rig/catalog.ts`, `src/rig/animation-catalog-kaykit.json`, `src/rig/retarget.ts` (only if the bone map needs a KayKit entry), `tests/rig-kaykit-library.integration.test.ts`, `docs/providers.md`
- [x] Catalog regenerated with KayKit clips, release `animation-assets-v0.9.0` published, every pin verified by download — proof: `npx vitest run tests/rig-acquire.integration.test.ts` — covers AC-2. Passed (4 tests). Downloaded all 132 KayKit pins and checked their digest, size, clip, 23 joints and inverse-bind matrices.
- [x] Cross-skeleton retarget works — proof: `npx vitest run tests/rig-kaykit-library.integration.test.ts` — covers AC-3. Passed (1 test).
- [x] Packed MCP smoke finds and downloads the KayKit clip — proof: `npx vitest run tests/mcp-smoke.test.ts -t animation` — covers AC-1, AC-2. Passed (1 test).
- [x] Studio UAL catalog compatibility. `npx vitest run tests/rig-catalog-studio-contract.test.ts` failed against the combined JSON and passed with the original UAL file restored. The source UAL file also matched main byte for byte, and the built UAL and KayKit files matched their source data.
