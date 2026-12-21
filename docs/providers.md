# Provider behavior

[← Back to the README](../README.md)

Per-provider rules, caching, licensing and transport details.

## Overview

The audio tools separate **source discovery** from **verified direct downloads**.
All ten sources are described with license caveats and official browse pages;
only packs with stable official URLs and known license metadata appear in the
direct-download catalog. The initial downloadable set is Kenney Interface
Sounds, Kenney Music Jingles, and all five Sonniss GDC 2026 archives.

`fab_search_assets` defaults to free assets. This means Fab reported at least
one free or effectively free license; it does not imply every license tier is
free. Use `fab_get_asset` before making license or price claims.

Poly Haven results are CC0 and explicitly labelled `Powered by Poly Haven`.
`polyhaven_list_files` exposes official download URLs, hashes, sizes, and
dependency relationships with pagination and resolution/format filters.
## Browser-fingerprint TLS (curl-impersonate)

Fab's `/i/*` JSON routes sit behind Cloudflare bot management that challenges
Node's default TLS fingerprint — including plain `fetch` from this MCP and
headless Chromium — while real browser fingerprints pass. When a
[curl-impersonate](https://github.com/lwthiker/curl-impersonate) wrapper (for
example `curl_chrome146`) is available on the host `PATH`, the server performs
all anonymous JSON reads through it and no browser is needed for search,
detail, or download resolution. Set `FAB_CURL_IMPERSONATE=0` to force the old
behavior (plain Node fetch plus the Playwright fallback), or point it at a
specific wrapper binary.

Downloads of free files resolve entirely through the anonymous JSON contract
when possible: listing detail → `asset-formats/{format}` file listing →
`download-info` signed URL → guarded file write. The signed distribution URL
is validated against an exact Epic distribution-host allowlist before use.
Only when the direct path is challenged does the server fall back to the
guarded browser click flow (see [troubleshooting.md](troubleshooting.md#dedicated-browser-profile-and-privacy)).

Process-local cache TTLs are five minutes for search, fifteen minutes for
listing details, six hours for taxonomy data, and ten minutes for promotions.
The shared LRU is capped at 500 entries and is cleared on process exit.

## Poly Haven API behavior

Poly Haven requests go only to `https://api.polyhaven.com`, with the required
`threenative-asset-mcp` User-Agent. Asset lists are cached for 15 minutes and
details, categories, and file trees are cached for up to one hour. Returned file
URLs are accepted only from `https://dl.polyhaven.org`.

The live API is free for personal and commercial use, but use of the API
requires a visible Poly Haven credit. The assets themselves are CC0. This MCP
includes `provider`, `license`, and `attribution` fields so downstream clients
can preserve that distinction. See the
[official API page](https://polyhaven.com/our-api) and
[API documentation](https://api.polyhaven.com/).

## Polyfork API behavior

Polyfork requests go only to `https://polyfork.dev/api/assets` and
`https://polyfork.dev/api/assets/{id}` (the singular `/api/asset/{id}` is 404),
with a User-Agent that names this MCP (`threenative-asset-mcp/0.15.0`). The
catalogue answers 403 to clients that send none. Responses are read with a 20 s
timeout, no redirects and a 2 MB metadata cap. Search is one bounded catalogue
page (at most 100 rows) with word-matched `q`; there is no global cursor and no
catalogue census.

Every free low-poly model's full GLB is anonymous at
`https://polyfork.dev/cdn/<id>.glb`. Previews (`-preview.glb`) are never planned
and the `.mjs` source modules are never fetched or executed. HD editions and
packaged exports are Pro or account routes, so the tools report that
requirement instead of planning them. The generic downloader accepts exactly
`https://polyfork.dev/cdn/<id>.glb`, rejects every other path and host, and
revalidates redirects against the same contract.

Free low-poly mesh files come under CC BY 4.0 or the Polyfork licence, the
user's choice. CC BY allows redistribution and resale with the asset's `credit`
line, a model-page link and a change notice; the Polyfork licence needs no
attribution but forbids standalone redistribution of the files. The `.mjs`
source, HD editions, renders and thumbnails are Polyfork-licence only, and
neither they nor mesh files taken under the Polyfork licence may be used to
build or train a commercial 3D asset generator; CC BY 4.0 sets no such limit on
the free mesh files. HD editions need Pro. When a product lets its users pick
these models, credit Polyfork as their source there and fetch each model on use
rather than the catalogue in bulk. See <https://polyfork.dev/licensing>.

## Amazon Berkeley Objects

Use `asset_search` with `providers: ["abo"]`, then `asset_get` and
`asset_download`. The search index includes reviewed chairs selected from the
official [ABO dataset](https://amazon-berkeley-objects.s3.amazonaws.com/index.html).
Each acquisition fetches the original self-contained GLB from Amazon S3 and
checks its SHA-256 before publishing it. The licence sidecar credits Amazon.com
and the dataset authors under CC BY 4.0. Indicate any changes when you share the
asset.

Refresh the chair index with `npx tsx scripts/curate-index.ts abo --category chair --limit 50`.
The script checks GLB structure, scale, triangle counts and embedded texture
dimensions and renders four views. Review the local sheets in
`~/Downloads/prd-942-abo-curation/` and save the completed template as
`verdicts.json`. Score 5 for clean, detailed, game-ready geometry and materials,
4 for minor visual issues, 3 for noticeable defects, 2 for major defects and 1
for unusable models. Record visible logos or marks under `branding` and describe
defects. Run `npx tsx scripts/curate-index.ts abo finalize` to write the approved
index. Keep the GLBs, sheets and rejection logs out of Git.

## Other provider behavior

ambientCG uses its anonymous, read-only v3 API. Its files are CC0 and its API
exposes searchable metadata, categories, and downloadable variants.

Smithsonian uses the anonymous Smithsonian 3D file-search API. Files exposed by
that API are part of Smithsonian Open Access; the MCP retains direct source
URLs and format/quality metadata.

Sketchfab public search, categories, and model detail do not require a token.
The download endpoint requires a token belonging to the user, configured
through `SKETCHFAB_API_TOKEN`. The token is sent only in the Sketchfab
`Authorization` header, is never logged or persisted, and is not included in
MCP responses. Sketchfab models use different Creative Commons licenses; always
inspect `license.requirements` before use.

Audio direct downloads are catalog-ID based; the MCP does not accept arbitrary
URLs. Official Kenney downloads are restricted to `kenney.nl` and Sonniss GDC
downloads to `downloads.sonniss.com`, including redirect revalidation. Sources
without a stable, verified direct contract remain discoverable as
`provider-page` instead of being falsely presented as one-click downloads.

The generic direct downloader is intentionally narrower than an arbitrary URL
fetcher. It accepts only official Poly Haven, ambientCG, Smithsonian,
Game-icons.net, Polyfork and curated Kenney URL contracts. The itch.io
downloader uses fresh signed mirror URLs internally but never exposes them.
Sketchfab signed downloads are exposed through `sketchfab_get_downloads` but
are not persisted by the generic downloader because their temporary CDN hosts
vary and require the user's token-backed session. Provider-page-only sources
stay provider-page-only until a stable, license-safe download contract is
verified.

## Procedural environment

`asset_search` provider `procedural` lists the elements of `@threenative/procedural-environment`
from the static `src/procedural/catalog.json` (no network call). Each result has `canDownloadNow:
false` and a `bakeCall` field: install the package, then run that call in a script to write a GLB.
Refresh the catalog after each package release:
`npx tsx scripts/gen-procedural-catalog.ts <path to packages/procedural-environment>`. The JSON
records the package version it came from. Add a search word the names lack to `ALIASES` in that script.

## Unity Labs VFX flipbooks

`asset_search` finds Unity Labs fire, smoke and explosion atlases as textures. Results show the
row/column grid and frame count; `asset_get` plans a pinned lossless WebP and `asset_download`
checks its SHA-256 after the caller accepts the CC0 terms. Unity's [original release](https://unity.com/blog/engine-platform/free-vfx-image-sequences-flipbooks)
provides the source sheets and CC0 statement. The atlases are published as release assets, not
vendored in this repository. To rebuild them from the official flipbook ZIPs, run
`npx tsx scripts/pack-vfx-flipbooks.ts <zip-directory> <output-directory>`; `--verify` checks the
published files against the catalog pins. The script also emits KTX2 files when `toktx` is installed.

## OpenEmber smoke and fire

`asset_search` finds three OpenEmber presets as textures: `smoke` gives plume and chimney, and
`fire` gives explosion. The owner review on 2026-12-21 rejected candle, so search leaves it out;
`openember_generate` still accepts it. They are generated, not hosted. Each result is `manual`, and its
`bakeCall` is the `openember_generate` call that writes the sprite sheet and still locally
(see [tools.md](tools.md)). In ThreeNative, play the sheet with `SpriteAnimator3D` from the
`frameRects` in `sprite.json`. The `@threenative/core/vfx` presets are code-built GPU particles and
take no flipbook.

## Pinned animation library

`animation-library` searches single-clip CC0 GLBs from Quaternius UAL1/UAL2
and [KayKit Character Animations 1.1](https://kaylousberg.itch.io/kaykit-character-animations).
The KayKit catalog uses all eight Rig_Medium GLB sets from the official ZIP
(SHA-256 `65882f31f905ad2e953819648a59287cdeab8f623908d5ef701971d3758be20f`).
The repeated T-pose is stored once for calibration and excluded from search.

The release `animation-assets-v0.9.0` contains the KayKit donor GLBs. Older UAL
pins still use `animation-assets-v0.8.0`. The downloader accepts catalog-pinned
URLs and verifies the file size and SHA-256 before publishing the download locally.

KayKit donors retain the published in-place tracks. The MCP loads those pins
from `animation-catalog-kaykit.json` beside the UAL-only catalog Studio reads.
