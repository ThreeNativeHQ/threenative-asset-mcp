# PRD-942 — A curation gate approves index assets, and Amazon Berkeley Objects is its first provider

**Status:** DONE
**Priority:** P2 — AC-1: no realistic furniture or interior props reach `asset_search` today
**Complexity:** 6 (MEDIUM) — new adapter, offline curation script, external dataset, visual review
**Owner:** João
**Depends on:** None

## Context

- Realistic interior props are a gap: Poly Haven has few, Sketchfab licences vary, Fab needs care.
- Amazon Berkeley Objects (ABO): about 7,953 GLBs, CC BY 4.0 (commercial use allowed, attribution required), on
  Amazon's public bucket `amazon-berkeley-objects.s3.amazonaws.com`. Metadata mirror on Hugging Face
  (`hyper3labs/amazon-berkeley-objects`, about 116 MB). Amazon pays egress, so a direct fetch costs us $0.
- Risks: real product branding, heavy textures, inconsistent scale. A provider's reputation does not approve an item.
- Reusable here: `renderTiles` and `judgeRender` (`src/unreal/`), `gltf-size.ts`, the GLB validation in
  `src/discovery/acquisition.ts`, the PRD-931 licence sidecar for CC BY attribution.

## Solution

1. **Curation script** `scripts/curate-index.ts <provider>` (offline, run by an agent, never in the MCP request path):
   download candidate → deterministic checks (valid GLB, no external URIs, triangle and texture budgets per subtype,
   real-world scale from bounds) → `renderTiles` 4 views → curating agent applies the fixed JSON rubric
   (quality 1–5, branding yes/no, defects) → finalize `src/curation/<provider>.approved.json`: native id, content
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

- [x] AC-1 [local]: `asset_search {query:"office chair"}` through the packed MCP returns approved ABO items with CC BY 4.0 and `attributionRequired: "yes"` — proof: `npx vitest run tests/mcp-smoke.test.ts -t abo` — Evidence: Passed. The packed MCP found an approved office chair, acquired its original GLB with the pinned SHA-256, and wrote the CC BY 4.0 sidecar with Amazon.com and dataset credit.
- [x] AC-2 [local]: an id absent from the approved list never appears in search or downloads — proof: `npx vitest run tests/abo-adapter.test.ts` — Evidence: Passed. A non-chair ID and a branded chair ID returned no search results and could not get download plans.
- [x] AC-3 [local]: a downloaded ABO GLB whose bytes differ from the approved SHA-256 is refused — proof: same test — Evidence: Passed. Changed bytes raised a hash mismatch before publishing the acquisition or its credits.
- [x] AC-4 [local]: a curation run over 50 real ABO chairs writes scores, rejects at least the branded or broken ones, and the contact sheet matches the verdicts by eye — proof: `npx tsx scripts/curate-index.ts abo --category chair --limit 50` plus the contact sheet in `~/Downloads/prd-942-abo-curation/` — Evidence: Passed. Checked 50 real models from the official chair category in ten sheets. Scored the 45 deterministic passes by eye. Finalize approved 41 and rejected 9, including a chair with visible wordmarks and a chair with geometry protruding through its seat.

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
**Status:** DONE
**Files:** `scripts/curate-index.ts`, `src/curation/abo.approved.json`, `src/curation/schema.ts`
- [x] 50 official chair-category candidates checked and ten contact sheets viewed. AC-4 passed with 41 approved and 9 rejected.

#### Phase 2: ABO adapter serves only approved items
**Status:** DONE
**Files:** `src/discovery/adapters.ts`, `tests/abo-adapter.test.ts`, `docs/providers.md`, `README.md`
- [x] The adapter tests first failed because ABO was absent. Both now pass and verify approval-only lookup and hash rejection for AC-2 and AC-3.
- [x] The packed MCP search and acquisition test passed for AC-1, including the downloaded GLB digest and licence sidecar.
