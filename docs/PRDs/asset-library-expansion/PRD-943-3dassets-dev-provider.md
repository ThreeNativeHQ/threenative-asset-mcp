# PRD-943 — 3DAssets.dev CC0 GLBs reach asset_search through the curation gate

**Status:** NOT STARTED
**Priority:** P2 — AC-1: about 1,000 CC0 web-ready GLBs are not searchable today
**Complexity:** 3 (LOW) — one adapter on the PRD-942 gate, one external API
**Owner:** João
**Depends on:** PRD-942 (curation script and approved-list schema)

## Context

- 3DAssets.dev (`https://3dassets.dev/api/v1`, `GET /assets?q=`): free GLB registry, anonymous queries, CDN files,
  uploads accepted only as CC0 1.0 (third-party listing, 2026-11-28). About 991 assets reported.
- **Unverified** on 2026-11-28: the REST endpoint shape, per-asset licence field, an AI-generated flag, CDN terms for
  automated use. A web search found only a third-party MCP listing.
- Quality is mixed (brief rates visual 3/5), so the PRD-942 gate is required, and AI-generated items are excluded by
  default unless they pass the gate with a score of 4 or higher.

## Solution

Phase 1 reads the official docs and terms and fetches 20 real assets. If the API, licence or terms fail, record the
decision and close this PRD as skipped. Otherwise, curate the full set (it is small) with
`scripts/curate-index.ts 3dassets` and add a `3dassets` adapter that serves the approved list, fetching files from
the provider CDN with the pinned SHA-256.

## Non-Goals

- Uploading or submitting assets to 3DAssets.dev.
- Calling its remote MCP; the REST API is the integration.

## Acceptance Criteria

- [ ] AC-1 [local]: `asset_search {query:"crate"}` through the packed MCP returns approved 3DAssets.dev items with CC0 and a source URL — proof: `npx vitest run tests/mcp-smoke.test.ts -t 3dassets` — Evidence: pending.
- [ ] AC-2 [local]: an unapproved or AI-flagged-and-unscored item never appears — proof: `npx vitest run tests/3dassets-adapter.test.ts` — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| 3DAssets.dev search/download | `asset_search` / `asset_download` → `3dassets` adapter | New | AC-1, AC-2 |

## Execution Phases

#### Phase 1: Verify the provider
**Status:** NOT STARTED
**Files:** `docs/providers.md` (findings), this PRD `## Decisions`
- [ ] API shape, licence field, AI flag and CDN terms recorded from the official docs, 20 real GLBs fetched and rendered — proof: `npx tsx scripts/curate-index.ts 3dassets --limit 20` — covers the go/no-go.

#### Phase 2: Curated adapter
**Status:** NOT STARTED
**Files:** `src/discovery/adapters.ts`, `src/curation/3dassets.approved.json`, `tests/3dassets-adapter.test.ts`
- [ ] Red test first, then filtered search — proof: `npx vitest run tests/3dassets-adapter.test.ts` — covers AC-2.
- [ ] Packed MCP finds and downloads an approved item — proof: `npx vitest run tests/mcp-smoke.test.ts -t 3dassets` — covers AC-1.
