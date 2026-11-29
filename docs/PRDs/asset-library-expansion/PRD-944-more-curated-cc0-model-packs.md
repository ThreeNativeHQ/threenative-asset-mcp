# PRD-944 — The best KayKit and Quaternius model packs are in the curated itch catalog

**Status:** NOT STARTED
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

- [ ] AC-1 [local]: `asset_search {query:"dungeon"}` returns the KayKit Dungeon pack with CC0 — proof: `npx vitest run tests/discovery-adapters.test.ts -t itch` — Evidence: pending.
- [ ] AC-2 [local]: `itch_download_asset` downloads one new KayKit and one new Quaternius pack from the live site — proof: `npx vitest run tests/itch.integration.test.ts` — Evidence: pending.

## Execution Phases

#### Phase 1: Catalog entries, verified live
**Status:** NOT STARTED
**Files:** `src/itch/catalog.ts`, `tests/discovery-adapters.test.ts`, `tests/itch.integration.test.ts`, `src/tools/source-directory.ts`
- [ ] Search returns the new packs — proof: `npx vitest run tests/discovery-adapters.test.ts -t itch` — covers AC-1.
- [ ] Live download of two new packs — proof: `npx vitest run tests/itch.integration.test.ts` — covers AC-2.
