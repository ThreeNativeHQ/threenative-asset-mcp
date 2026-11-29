# PRD-944 — The best KayKit and Quaternius model packs are in the curated itch catalog

**Status:** DONE
**Priority:** P2 — AC-1: only one KayKit model pack (`kaykit-platformer`) is searchable today
**Complexity:** 1 (LOW) — catalog entries on an existing client
**Owner:** João
**Depends on:** None

## Context

- `src/itch/catalog.ts` lists five curated CC0 packs; `src/itch/client.ts` already downloads through itch's
  no-account flow, and `asset_search` already returns curated packs (`src/discovery/adapters.ts:930`).
- KayKit and Quaternius are CC0, game-ready and stylistically consistent per pack, which Studio agents need to
  build coherent scenes (the brief's "style and pack membership" point).

## Solution

Add the free tiers of the strongest packs to `ITCH_PACKS`, each checked by hand on its itch page for CC0 and a free
download: KayKit (Dungeon Remastered, Adventurers, City Builder Bits, Forest Nature, Prototype Bits) and Quaternius
(Ultimate Modular Men/Women, Ultimate Nature, Modular Sci-Fi, Ultimate Monsters). Drop any pack whose page is not
CC0 or whose free tier needs payment. Add `style` (`kaykit-stylized` / `quaternius-lowpoly`) so results can be
filtered by pack style.

## Non-Goals

- Per-model splitting or R2 hosting. The pack is the unit.
- Paid tiers.

## Acceptance Criteria

- [x] AC-1 [local]: `asset_search {query:"dungeon"}` returns the KayKit Dungeon pack with CC0 — proof: `npx vitest run tests/discovery-adapters.test.ts -t itch` — Evidence: 1 passed, 11 skipped (2026-11-28).
- [x] AC-2 [local]: `itch_download_asset` downloads one new KayKit and one new Quaternius pack from the live site — proof: `npx vitest run tests/itch.integration.test.ts` at commit b83fb4b — Evidence: 5 passed including live Prototype Bits and Ultimate Nature downloads (2026-11-28). The live checks were subsequently moved out of Vitest; `npx tsx scripts/probe-providers.ts --itch` now checks all seven listings and downloads Prototype Bits.

## Execution Phases

#### Phase 1: Catalog entries, verified live
**Status:** DONE
**Files:** `src/itch/catalog.ts`, `tests/discovery-adapters.test.ts`, `tests/itch.integration.test.ts`, `src/tools/source-directory.ts`
- [x] Search returns the new packs — proof: `npx vitest run tests/discovery-adapters.test.ts -t itch` — covers AC-1; 1 passed, 11 skipped.
- [x] Live download of two new packs — proof: `npx vitest run tests/itch.integration.test.ts` at b83fb4b — covers AC-2; 5 passed including both live downloads.

## Verification decisions

The itch adapter matches only pack IDs and names and has no style filter or ranking; no unused `style` field was added. On 2026-11-28 each included page listed CC0 and an upload free without payment: Dungeon Pack (formerly Dungeon Remastered), Adventurers, City Builder Bits, Forest Nature, Prototype Bits, Ultimate Nature, and Modular Sci-Fi MegaKit. The KayKit listings also ask users not to resell unmodified packs or claim authorship. Ultimate Modular Men, Ultimate Modular Women, and Ultimate Monsters have no matching creator itch listing found, so they were excluded; the older LowPoly Animated Monsters listing is a different pack.
