# PRD-933 — Agents find and import 20,000 self-hosted CC0 sounds through the tools they already use

**Status:** DONE
**Priority:** P2.
**Complexity:** 8 (HIGH) — ingest module, Studio Worker schema and search, MCP tools; crosses the asset-mcp and
live-studio release boundaries; writes production R2 and D1.
**Owner:** João
**Depends on:** None. Related: PRD-120 and PRD-137 (Worker catalog and search), PRD-931 (licence gates and
provenance), PRD-621 (audio listening).

## Context

The owner, 2026-11-28, asked for a self-hosted, commercially reusable audio library for ThreeNative Studio
agents: FSD50K CC0 clips plus Kenney and Tallbeard, compressed, on R2, indexed in D1 with semantic search, and
reached through this MCP. Scan results (2026-11-28, read-only):

- ✅ Audio tools exist: `audio_search_assets`, `audio_download_asset`, `audio_inspect_asset`
  (`src/tools/audio.ts`). Search already asks the Studio Worker for `type: "audio"` rows and lists them first
  (`src/tools/audio.ts:154-168`). A new `search_audio`/`preview_audio`/`import_audio` trio would duplicate them.
- ✅ The Worker is `threenative-live-studio/hosting/cloudflare`. It already ranks with D1 FTS5
  (`asset_cache_fts`, `src/assetCache.ts:141-148`), serves a public tier with no token
  (`src/assetCachePublic.ts`) and stores files in R2 (`REPOS`). It has no Vectorize or Workers AI binding.
- ✅ FSD50K metadata, measured 2026-11-28 from Zenodo record 4060432 (`FSD50K.metadata.zip`): 51,197 clips.
  **19,873 are CC0**, 23,506 CC BY 3.0, 6,041 CC BY-NC 3.0, 1,777 Sampling+. Each clip carries title,
  description, Freesound tags and uploader. The dataset as a whole is **CC BY 4.0** (`LICENSE-DATASET`): the
  labels and curation need attribution even when the clip is CC0.
- ⚠️ Zenodo serves FSD50K only as a 24 GB split zip (`dev_audio.z01..z05` + `.zip`, `eval_audio`). There is no
  per-clip download. Durations are not in the metadata; ingest measures them.
- ❌ **The native runtime cannot decode Opus.** `decodeAudioData` sends `OggS` to stb_vorbis and refuses an Ogg
  that carries Opus (`threenative-engine/docs/CURRENT-CHALLENGES.md:220-224`,
  `packages/runtime-native/src/audio/audio_context.cpp:1000`). Ogg Vorbis decodes on native today.
- ⚠️ The public manifest (`/api/assets/public/catalog.json`) lists every public seed, and this MCP caches it for
  `publicItem` (`src/threenative/client.ts`). 20,000 audio rows in it would make it several MB.
- ✅ Size, measured 2026-11-28 on 20 s synthetic signals: Vorbis `-q:a 4` mono 185 KB versus Opus 128k 294 KB;
  stereo 289 KB versus 285 KB; WAV about 10 times larger. FSD50K is mostly mono, so Vorbis is not larger than Opus.
  Estimate: the CC0 share of FSD50K's 108 h is about 43 h, about 2–3 GB at `-q:a 5`.
- ✅ Cost, from Cloudflare's pricing pages read 2026-11-28 (the Studio Worker uses Containers, so the account is on
  Workers Paid already): Vectorize includes 10M stored and 50M queried dimensions a month, billed as
  (stored vectors + queries) × dimensions. 20,000 × 384 = 7.7M stored ($0), and about 110,000 searches a month
  stay included; then $3.84 per million searches. `bge-small-en-v1.5` costs $0.020 per million input tokens:
  embedding the whole library once is about $0.04. R2 (free tier: 10 GB, free egress; not rechecked today)
  holds the library at $0. Expected marginal cost: **$0 a month** at current scale.

## Solution

One pipeline, one existing search, one existing download:

```
ingest (asset-mcp script, local)          Worker (live-studio)                 MCP (asset-mcp)
FSD50K / Kenney / Tallbeard archive   →   R2  audio/<sha256>.ogg (immutable)    audio_search_assets
  licence gate: CC0 only, else reject     D1  asset_cache row + FTS + metadata  (category, duration filters)
  quality gate: src/audio/inspect.ts      Vectorize: one 384-d vector per row   audio_download_asset
  transcode + PCM-hash dedupe             /api/assets/cache/search (hybrid)     (.ogg into the game + credits)
  manifest.jsonl  ─── seed command ───→
```

1. **Ingest** (`scripts/audio-library/`, run on the laptop): read each source's own licence record (FSD50K
   clip `license` field, the pack's `License.txt`), keep CC0 only and log every refusal with its reason. Run the
   existing inspector for decode, silence, DC offset and loop seams. Refuse flat-topped PCM at full scale.
   Transcode with ffmpeg libvorbis `-q:a 5` (about 160 kbps stereo, VBR). Preserve channels and sample rate.
   Apply gain before encoding when needed, and verify that the decoded peak stays at or below 0.98.
   Use the inspector's RMS silence check for quiet clips.
   Check the 1.5 dB spectrum drift limit on source bands within 30 dB of the strongest source band.
   Dedupe on the SHA-256 of decoded PCM. Keep originals in
   `~/.cache/threenative-asset-mcp/audio-library/originals/`. Emit `manifest.jsonl`: hash, category (FSD50K
   AudioSet labels, pack name), title, description, tags, duration, channels, loop flag, source URL, author,
   licence, dataset attribution and applied gain in dB.
2. **Worker**: audio rows join the existing `asset_cache` table and FTS index (a migration adds duration,
   channels, category, attribution). Objects go to R2 under their content hash with
   `Cache-Control: public, max-age=31536000, immutable`. A Vectorize index holds one `bge-small-en-v1.5`
   vector per row; search merges FTS and vector hits. Library rows stay out of `catalog.json`; the MCP reads
   one row by id from the Worker.
3. **MCP** (the owner, 2026-11-28: "these assets should be searchable inside our mcp"): every library clip is
   found through this MCP's `audio_search_assets` with no token, and ranks first as ThreeNative sounds already do.
   `audio_search_assets` gains `category`, `minDurationSeconds`, `maxDurationSeconds`, and each
   result carries duration, channels, loop flag and a `previewUrl` (the immutable R2-backed file). Download
   accepts `.ogg`, writes into the game and records provenance through `recordProvenance` (PRD-931).

   A cost guard in the seed command refuses an upload that would pass 10 GB of R2 or 10M stored dimensions.

Risks: a Freesound uploader may have marked a clip CC0 wrongly (we keep the source URL and an operator takedown,
`DELETE /ops/asset-cache/<id>`, already exists); a seamless loop clicks if the codec adds padding at the wrap.

## Non-Goals

- New `search_audio`, `preview_audio` or `import_audio` tools: the existing three tools take the parameters.
- CC BY, CC BY-NC or Sampling+ clips from FSD50K.
- Opus decoding in the native runtime (D1 chose Vorbis).
- Audio generation or any external audio API at runtime.

## Acceptance Criteria

- [x] AC-1 [local]: Ingest refuses non-CC0 input, source clipping, other inspector defects, and a transcode
  with more than 1.5 dB drift in source bands within 30 dB of the strongest band. It records each reason.
  The output must decode at or below 0.98 peak. — proof: `npx vitest run tests/audio-library-ingest.test.ts`.
  The full-scale, quiet-source and low-energy-band fixtures failed before recalibration and pass with it.
  The test verifies recorded gain and independently decodes the peak. True source clipping and a 32 kbps
  transcode still fail.
- [x] AC-2 [local]: A full ingest run produces at least 17,431 FSD50K CC0 files (target changed by D6) plus the Kenney and Tallbeard
  audio packs, every row with source URL, author, licence and duration.
  - The initial laptop run, `npx tsx scripts/audio-library/ingest.ts --all`, checked 51,264 inputs and
    accepted 11,263 FSD50K clips, 26 Kenney clips and eight Tallbeard loops.
  - Two laptop passes of `npx tsx scripts/audio-library/ingest.ts --retry-refused <baseline-directory>`
    exited 0. They processed only earlier CC0 refusals and recovered 6,168 FSD50K clips, 25 Kenney clips
    and one Tallbeard loop. The final count is **17,431 FSD50K**, 51 Kenney and nine Tallbeard clips.
    FSD50K fell **1,569 short** of the 19,000 target.
  - `npx tsx scripts/audio-library/report.ts` reported **1,394,072,898 bytes** for 17,491 clips and
    6,716,544 stored vector dimensions. Projected monthly storage cost is $0. An independent check verified
    all file sizes and hashes, required metadata, unique PCM hashes, and preservation of the 11,297 original
    accepted files.
  - Gain staging attenuated 2,709 recovered clips. Median gain was −1.00 dB and the range was −5.80 to −0.27 dB.
    The highest peak in a 48-file independent decode sample was 0.9634. The spectrum gate recovered 1,825
    FSD50K clips from the original spectrum refusals, including 1,501 from the air band.
  - The 2,442 remaining FSD50K CC0 refusals began with active-band drift (1,223, including 1,213 air),
    source clipping (863), DC offset (275), decoded peak above 0.98 (68), silence (9), or duplicate PCM (4).
    Tallbeard still has three duration and four loop seam refusals. There are 31,324 FSD50K licence refusals.
- [x] AC-3 [local]: A Worker test seeds three manifest rows and `/api/assets/cache/search` returns them by text,
  by category and by duration range, and the R2 key equals the content hash. — proof: live-studio
  `pnpm test:cf hosting/cloudflare/test/asset-cache` — Evidence: 62 tests passed across seven Miniflare suites. The audio spec seeded three rows and checked FTS, filters, the hash-based R2 path, immutable playback, and takedown. The spec went red before the seed route existed.
- [x] AC-4 [local]: On a fixed set of 20 queries, hybrid search finds a relevant clip in the top 5 for at least 3
  queries that FTS alone misses (for example "footsteps on gravel" finding "walking stones"). — proof:
  `npx tsx scripts/audio-library/search-eval.ts <Studio worktree>` — Evidence: local BGE inference and a local cosine index drove the Studio Worker in Miniflare. Hybrid found the right result in the top five for 20 of 20 synthetic cases. FTS found 10 of 20, so hybrid recovered 10 misses.
- [x] AC-5 [local]: Through the packed MCP, `audio_search_assets` with `category` and duration filters returns a
  library clip, and `audio_download_asset` writes the `.ogg` into the game with its credits line. — proof:
  `npm run build` and `npx vitest run tests/mcp-smoke.test.ts` — Evidence: 18 tests passed. The packed MCP used the filter parameters, made public requests without a token, and saved the Vorbis bytes, credits line, and license sidecar. The new test went red before the MCP sent the filters.
- [x] AC-6 [local]: The downloaded file decodes in Chromium (`decodeAudioData`) and in the native runtime, and a
  declared loop plays 3 wraps with no seam above the inspector's loop threshold on both. — proof:
  `TN_NATIVE_MYSTRAL_BIN=<engine mystral binary> xvfb-run -a npx vitest run tests/audio-library-playback.test.ts` — Evidence: two tests passed. Chromium rendered the loop offline. The native host played it through SDL's disk driver. All three measured wraps in each output passed the inspector's 1.5× seam threshold.
- [x] AC-7 [local]: The report prints total R2 bytes, stored vector dimensions and projected monthly cost, and the
  seed command refuses a manifest over 10 GB or 10M dimensions. — proof: `npx vitest run
  tests/audio-library-ingest.test.ts` — Evidence: the CLI reports usage and exits 1 for each oversized manifest. The test went red before the report and guard existed.

## Production verification

João authorized the deploy, Vectorize index and production seed on 2026-11-29. Studio PR #358
squash-merged as `8fd54b12`. Worker version 179 deployed with semantic search enabled and passed
all six deployment smoke checks.

- [x] D1 has 17,491 active library rows with the expected content hashes and 1,394,072,898 audio bytes.
- [x] The 384-dimensional `studio-audio-library` index has the same 17,491 content hashes.
- [x] The live gateway returned gravel footsteps and ranked Kenney's `beltHandle1` first for
  `belt handle` within the Kenney pack.
- [x] A production download returned `audio/ogg`, matched the source SHA-256, and returned HTTP 304
  for a matching ETag. The public response carries `public, no-cache, must-revalidate`.
- [x] The built MCP used the production gateway without a token, filtered gravel footsteps by category
  and duration, and wrote the 237,560-byte Vorbis file, CC0 sidecar and attribution into a temporary project.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Library search | `audio_search_assets` → `ThreeNativeCatalogClient.search` → Worker `/api/assets/cache/search` | Extends the PRD-137 search; no second search path | AC-3, AC-5 |
| Library import | `audio_download_asset` → Worker file route → game folder + provenance | Extends the `threenative-<uuid>` route; `.wav`-only check widens to `.ogg` | AC-5, AC-6 |
| Library seed | `scripts/audio-library/seed.ts` → Worker ops route → R2 + D1 + Vectorize | New; one operator command | AC-3 |

## Decisions

- D1, 2026-11-28 (João, option 1): **Ogg Vorbis instead of Opus.** Native decodes Vorbis today and refuses
  Opus. Opus needs an engine decoder on desktop, Android and iOS first. Measured size is the same or smaller.
- D4, 2026-11-28 (Claude, after João named quality and cost as his concerns): **`-q:a 5`, not `-q:a 4`.**
  About 25% more bytes buys quality headroom, and the whole library stays inside R2's free 10 GB. Quality is
  gated per file by the spectrum check; cost is gated by the seed guard (AC-7). One constant in the ingest script holds the codec, so a later switch is a re-run.
- D2, 2026-11-28 (Claude): extend the existing three audio tools instead of adding three new ones. The search
  already federates the Worker; a second trio would split agents across two paths.
- D3, 2026-11-28 (Claude): library rows reuse the Worker's `asset_cache` table and FTS index. Vectorize is added
  for the semantic part the owner asked for, and AC-4 proves it finds what FTS misses.
- D5, 2026-11-29: **Keep Vorbis `-q:a 5`.** The laptop tested 200 evenly spaced files from 2,067 earlier
  air-band refusals after recalibration. Q5 passed 151/200 (8,803,885 bytes). Q6 passed 157/200 (10,382,647
  bytes). It recovered six of the 49 q5 refusals and used 10,028,934 bytes for the 151 files that passed both.
  At the q6 sample's mean accepted size, adding every eligible retry would bring storage to about 1.52 GB.
  Q6 recovered only 12% of the q5 refusals. After both retries, a separate 200-file sample from the 1,213
  remaining air refusals passed 0/200 at q5 and 40/200 at q6 (3,327,087 bytes). At that sample's mean
  accepted size, adding all 1,213 would bring storage to about 1.49 GB. Q6 still recovered only 20%, so
  the library stays at q5.
- D6, 2026-11-29 (João, option 1): **AC-2 accepts 17,431 FSD50K CC0 clips instead of 19,000.** The 19,000
  figure was an estimate made before measurement. Every remaining CC0 refusal has a measured defect (encode
  air-band loss, source clipping, DC offset, decoded peak, silence, duplicate), and lowering the gates would admit them.

## Execution Phases

#### Phase 1: Ingest builds a clean CC0 manifest locally
**Status:** DONE locally.
**Files:** `scripts/audio-library/ingest.ts` (sources, licence gate, transcode, dedupe), `scripts/audio-library/report.ts`,
`tests/audio-library-ingest.test.ts`, `THIRD_PARTY_NOTICES.md` (FSD50K CC BY 4.0 credit).
**Implementation:** reuse `src/audio/inspect.ts` for the quality gate and `src/discovery/license.ts` for licence
words. Read archives in their own empty directory (untrusted data). Write atomically; a re-run skips known hashes.
- [x] Licence, quality and cost gates refuse the bad fixtures and pass the clean, full-scale and quiet
  fixtures. Typecheck and 38 tests passed across the ingest, inspector and playback suites.
- [x] The full run meets the AC-2 minimum count (D6). The laptop report verified 1,394,072,898 bytes and
  17,431 FSD50K clips. See AC-2 for the measured refusals.

#### Phase 2: The Worker stores and searches library rows (live-studio)
**Status:** DONE in production. [Studio PR #358](https://github.com/ThreeNativeHQ/threenative-studio/pull/358).
**Files:** `hosting/cloudflare/migrations/0043_asset_cache_audio_library.sql`, `src/assetCache.ts` (filters,
hybrid merge), `src/assetCachePublic.ts` (row by id, immutable headers), `wrangler.jsonc` (Vectorize, AI),
`test/asset-cache-audio.spec.ts`; `scripts/audio-library/seed.ts` and `search-eval.ts` in this repo.
- [x] Seeded rows come back by text, category and duration, keyed by content hash. — proof: AC-3 test — covers AC-3.
- [x] Hybrid search beats FTS on the 20-query set. — proof: `search-eval.ts` — covers AC-4.

#### Phase 3: Agents search, import and loop the sounds
**Status:** DONE. [MCP PR #103](https://github.com/ThreeNativeHQ/threenative-asset-mcp/pull/103).
**Files:** `src/tools/audio.ts` (filters, result fields), `src/threenative/client.ts` (row by id, `.ogg`),
`tests/audio-library-playback.test.ts`, `docs/audio.md`, `README.md`.
- [x] Packed MCP search and download work end to end. — proof: `npx vitest run tests/mcp-smoke.test.ts` — covers AC-5.
- [x] Browser and native decode and loop with no seam. — proof: `npx vitest run tests/audio-library-playback.test.ts`
  — covers AC-6.
