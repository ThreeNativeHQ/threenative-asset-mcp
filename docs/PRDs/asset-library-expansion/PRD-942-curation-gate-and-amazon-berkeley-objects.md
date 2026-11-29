# PRD-942 — A curation gate approves index assets, and Amazon Berkeley Objects is its first provider

**Status:** IN PROGRESS
**Priority:** P2 — AC-1: no realistic furniture or interior props reach `asset_search` today
**Complexity:** 6 (MEDIUM) — new adapter, offline curation script, external dataset, vision-model call
**Owner:** João
**Depends on:** None

## Context

- Realistic interior props are a gap: Poly Haven has few, Sketchfab licences vary, Fab needs care.
- Amazon Berkeley Objects (ABO): about 7,953 GLBs, CC BY 4.0 (commercial use allowed, attribution required), on
  Amazon's public bucket `amazon-berkeley-objects.s3.amazonaws.com`. Metadata mirror on Hugging Face
  (`hyper3labs/amazon-berkeley-objects`, about 116 MB). Amazon pays egress, so a direct fetch costs us $0.
- Risks: real product branding, heavy textures, inconsistent scale. A provider's reputation does not approve an item.
- Reusable here: `renderTiles` and `judgeRender` (`src/unreal/`), `gltf-size.ts`, the GLB validation in
  `src/discovery/acquisition.ts`, the PRD-931 licence sidecar for CC-BY attribution, OpenRouter access already used by
  `texture_project_*`.

## Solution

1. **Curation script** `scripts/curate-index.ts <provider>` (offline, run by an agent, never in the MCP request path):
   download candidate → deterministic checks (valid GLB, no external URIs, triangle and texture budgets per subtype,
   real-world scale from bounds) → `renderTiles` 4 views → one cheap vision-model call with a fixed JSON rubric
   (quality 1–5, branding yes/no, defects) → write `src/curation/<provider>.approved.json`: native id, content
   SHA-256, scores, pipeline version. Rejected ids are recorded with the reason, not shipped.
2. **`abo` adapter**: searches the approved list only (title, category, tags from ABO metadata). `get` returns the S3
   GLB URL. Download verifies the SHA-256 against the approved record, so a changed upstream file is refused.
3. Attribution: every ABO download writes the PRD-931 licence sidecar with CC BY 4.0 and the ABO credit line.

Hosting: none. Metadata JSON in the repo (ids and numbers, no binaries), files from Amazon's S3.

## Non-Goals

- Bulk download of the 154 GB archive. Curate in batches by category (start: chairs, tables, lamps, shelves).
- Google Scanned Objects (deferred; it can reuse this gate later).
- A D1 or Vectorize index.

## Acceptance Criteria

- [ ] AC-1 [local]: `asset_search {query:"office chair"}` through the packed MCP returns approved ABO items with CC BY 4.0 and `attributionRequired: "yes"` — proof: `npx vitest run tests/mcp-smoke.test.ts -t abo` — Evidence: pending.
- [ ] AC-2 [local]: an id absent from the approved list never appears in search or downloads — proof: `npx vitest run tests/abo-adapter.test.ts` — Evidence: pending.
- [ ] AC-3 [local]: a downloaded ABO GLB whose bytes differ from the approved SHA-256 is refused — proof: same test — Evidence: pending.
- [ ] AC-4 [local]: a curation run over 50 real ABO chairs writes scores, rejects at least the branded or broken ones, and the contact sheet matches the verdicts by eye — proof: `npx tsx scripts/curate-index.ts abo --category chair --limit 50` plus the contact sheet in `~/Downloads/prd-942-abo-curation/` — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| ABO search and download | `asset_search` / `asset_download` → `abo` adapter | New | AC-1, AC-3 |
| Approval gate | `scripts/curate-index.ts` → `src/curation/abo.approved.json` → adapter | New | AC-2, AC-4 |

## Decisions

- 2026-11-28 (agent, from owner constraints): approved list in the repo, not D1. A few thousand ids fit in one JSON
  file; D1 adds a deploy path for no gain at this size.

- 2026-11-28 (coordinator): No OpenRouter key is available on this host. The curating agent scores the rendered
  contact sheets using the quality, branding and defects rubric. Finalize includes only deterministic passes
  with quality at least 4 and no visible branding. No LLM API client is needed.

## Execution Phases

#### Phase 1: Curation script on real ABO chairs
**Status:** IN PROGRESS
**Files:** `scripts/curate-index.ts`, `src/curation/abo.approved.json`, `src/curation/schema.ts`
- [ ] 50 real chairs curated, contact sheet checked by eye — proof: AC-4 command — covers AC-4.

#### Phase 2: ABO adapter serves only approved items
**Status:** IN PROGRESS
**Files:** `src/discovery/adapters.ts`, `tests/abo-adapter.test.ts`, `docs/providers.md`, `README.md`
- [ ] Red test first: unapproved id leaks today (no adapter), then is filtered; hash mismatch refused — proof: `npx vitest run tests/abo-adapter.test.ts` — covers AC-2, AC-3.
- [ ] Packed MCP finds and downloads an approved chair with its licence sidecar — proof: `npx vitest run tests/mcp-smoke.test.ts -t abo` — covers AC-1.
