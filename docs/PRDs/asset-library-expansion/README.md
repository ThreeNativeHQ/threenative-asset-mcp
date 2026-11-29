# Asset library expansion — triage and PRD index (2026-11-28)

Source: the owner's "Asset Library Expansion" brief, 2026-11-28. Constraints from the owner: quality first,
direct third-party fetch before R2, and every licence must allow commercial use.

## Hosting rule

1. **LIVE / INDEX first.** Search the provider, fetch each file from the provider's own CDN or bucket.
2. **Pinned GitHub Release asset** when a file must be converted or split (one clip from a pack, one atlas
   from an EXR sequence). This is the existing pattern: 172 UAL clips already live at
   `animation-assets-v0.8.0` (`src/rig/animation-catalog.json`) and the terrain kits at
   `terrain-starter-assets-sha256-*`. Cost $0, immutable, SHA-256 pinned.
3. **R2 only through Studio's existing mirror.** `threenative-live-studio/scripts/seed-animation-library-r2.mjs`
   (PRD-098) already copies every selectable clip of the pinned catalog to R2. A clip added to the catalog
   reaches Studio's R2 with no new code here.

## What already exists (do not rebuild)

| Brief item | State in this repo |
|---|---|
| Poly Haven, ambientCG | ✅ LIVE adapters (`src/polyhaven`, `src/ambientcg`) |
| Kenney (3D, UI, audio, particles) | ✅ `src/kenney`, source directory |
| Quaternius UAL 1 + 2 | ✅ 172 clips pinned per clip, retarget donors. ❌ not searchable per clip (PRD-940) |
| KayKit Character Animations | ⚠️ used by engine example `abyss-framework` only, not in the catalog (PRD-940) |
| KayKit / Quaternius models | ⚠️ one pack (`kaykit-platformer`) in `src/itch/catalog.ts` (PRD-944) |
| Brackeys VFX, Kenney Particle Pack | ✅ curated VFX |
| Licence gate, CC-BY attribution sidecar | ✅ PRD-931 (`src/discovery/license.ts`, `<file>.license.json`) |
| Render + judge | ✅ `renderTiles`, `judgeRender` (`src/unreal/`) — reused by PRD-942 |

## Verdicts

| Provider | Verdict | Reason |
|---|---|---|
| Quaternius UAL clips | **PRD-940** | Already hosted. Missing: per-clip search through `asset_search`. |
| KayKit Character Animations 1.1 | **PRD-940** | CC0, directional clips (strafe, backwards) that UAL lacks. Provenance already recorded in the engine. |
| Engine-bundled mannequins | **PRD-941** (engine) | 6 MB of GLBs in every `create-threenative` install. Move to the pinned release pattern. |
| Amazon Berkeley Objects | **PRD-942** | CC BY 4.0, realistic interiors (a real gap), GLBs on Amazon's public S3 (direct, $0 to us). Needs the curation gate. |
| 3DAssets.dev | Skip (2026-11-29) | The API lists 22,849 GLBs, not about 1,000, and every one has `aiGenerated: true`. Sampled contact sheets are primitive box assemblies below the 4-star bar. PRD-943 removed; closed PR #102 holds the probe. |
| More KayKit / Quaternius packs | **PRD-944** | CC0, 5-star, itch no-account download already works. Catalog entries only. |
| Unity Labs VFX flipbooks | **PRD-945** (P3) | CC0, high quality. Download page liveness unverified; EXR/TGA needs conversion. |
| Google Scanned Objects (CodePawl) | Defer | CC BY 4.0, but branding and baked lighting. Add to the PRD-942 gate later if ABO proves the gate. |
| 100STYLE | Defer | CC BY 4.0 and high value, but BVH → GLB, segmentation and loop cleanup is a project of its own. |
| KinemIQ | Skip | No published licence for exported clips found (2026-11-28). Re-check if they publish terms. |
| CGBookcase, TextureCan, 3DTextures.me | Skip | No API (scraping). Overlap with ambientCG (≈2,000) and Poly Haven materials. |
| MatSynth | Skip | Mostly re-hosts ambientCG/Poly Haven; per-material licences; hundreds of GB. |
| Polygonal Mind, Open Source Avatars | Skip | VRM; the engine has no VRM path (engine PRD-932 Non-Goals). |
| OpenGameArt CC0, Zuujis | Skip | Mixed quality; OpenGameArt audio is already in the audio catalog. |
| NASA 3D | Skip | 2/5 game readiness, exceptions to public domain. |
| Objaverse, Scenario | Skip | Research or AI-generated pools; curation cost exceeds value now. |
| ACCAD, CMU, VasTexture, OmniMod | Skip | Licence or quality risk. |
| Asset Index, Sozai, Asset Gate, Ludots, FGDA | Reference only | Infrastructure, not artwork. We fetch from the original sources. |

## PRDs

| PRD | Repo | Priority | Depends on |
|---|---|---|---|
| [PRD-940](../done/PRD-940-animation-clips-searchable-and-kaykit-library.md) | asset MCP | P1 | None |
| PRD-941 (`threenative-engine/docs/PRDs/done/PRD-941-scaffold-mannequins-download-pinned.md`) | engine | P2 | None |
| [PRD-942](../done/PRD-942-curation-gate-and-amazon-berkeley-objects.md) | asset MCP | P2 | None |
| [PRD-944](../done/asset-library-expansion/PRD-944-more-curated-cc0-model-packs.md) | asset MCP | P2 | None |
| [PRD-945](../done/PRD-945-unity-labs-vfx-flipbooks.md) | asset MCP | P3 | None |
