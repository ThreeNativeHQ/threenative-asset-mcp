# threenative-asset-mcp

[![MIT license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![npm version](https://img.shields.io/npm/v/threenative-asset-mcp)](https://www.npmjs.com/package/threenative-asset-mcp)
[![Node.js requirement](https://img.shields.io/node/v/threenative-asset-mcp)](package.json)
[![CI](https://img.shields.io/github/actions/workflow/status/ThreeNativeHQ/threenative-asset-mcp/ci.yml?branch=main&label=CI)](https://github.com/ThreeNativeHQ/threenative-asset-mcp/actions/workflows/ci.yml)

A [Model Context Protocol](https://modelcontextprotocol.io/) server that lets AI clients find, inspect and
download game-ready 3D assets, textures, HDRIs, animations and audio. It gives each provider structured
search, metadata and guarded downloads, and it converts owned Unreal/Fab packs and Unity Asset Store packages to GLB.

Start the local stdio server from your project directory:

```sh
npx -y threenative-asset-mcp
```

See [MCP tool permissions and security](docs/security.md) for write locations, credentials, and subprocesses.

> **Status: experimental.** Fab's `/i/*` JSON routes are undocumented and can change or restrict automated
> access. Sketchfab licenses vary per model. Review each provider's terms and each asset's license.
> Unreal and Unity support cover specific formats and verified cases; they do not certify whole packs.
> Unity imports are verified on three real packs; real Unity Editor reference renders are not yet available.
> Blendkit is optional and needs documented provider permission. Live Blendkit downloads remain **UNVERIFIED**.


## Glama listing

[![threenative-asset-mcp MCP server](https://glama.ai/mcp/servers/ThreeNativeHQ/threenative-asset-mcp/badges/score.svg)](https://glama.ai/mcp/servers/ThreeNativeHQ/threenative-asset-mcp)

Browse the tools and quality score on [Glama](https://glama.ai/mcp/servers/ThreeNativeHQ/threenative-asset-mcp), or try the server online with the [MCP Inspector](https://glama.ai/mcp/inspector).

## Contents

| I want to… | Read |
| --- | --- |
| Install it and connect my MCP host | [Install](#install) and [Host configuration](#mcp-host-configuration) below |
| See every tool and how to chain them | [docs/tools.md](docs/tools.md) |
| Generate or inspect game audio | [docs/audio.md](docs/audio.md) |
| Import an Unreal / Fab pack as GLB | [docs/unreal-import.md](docs/unreal-import.md) |
| Import a Unity Asset Store package as GLB | [docs/unity-import.md](docs/unity-import.md) |
| Check which Unreal formats work | [docs/unreal-format-support.md](docs/unreal-format-support.md) |
| Check which Unity formats work | [docs/unity-format-support.md](docs/unity-format-support.md) |
| Load imported assets in Three.js | [docs/unreal-threejs-usage.md](docs/unreal-threejs-usage.md) |
| Read what each importer version changed | [docs/unreal-importer-history.md](docs/unreal-importer-history.md) |
| Set environment variables | [docs/configuration.md](docs/configuration.md) |
| Understand provider rules, caching and TLS | [docs/providers.md](docs/providers.md) |
| Fix an error, or learn what the browser profile touches | [docs/troubleshooting.md](docs/troubleshooting.md) |
| Run the tests and CI checks | [docs/development.md](docs/development.md) |
| Read the Fab API contract notes | [docs/fab-contract.md](docs/fab-contract.md) |
| Use Blendkit (optional, permission required) | [docs/blendkit-integration.md](docs/blendkit-integration.md) |

## Supported providers

| Provider | Content | License | Needs |
| --- | --- | --- | --- |
| [Fab](https://www.fab.com/) | 3D, free-file downloads, owned Unreal packs | Per listing | FabCLI login for owned packs only |
| [Poly Haven](https://polyhaven.com/) | HDRIs, textures, models | CC0 (API use needs a visible credit) | Nothing |
| [ambientCG](https://ambientcg.com/) | Materials, HDRIs, decals, models | CC0 | Nothing |
| [Smithsonian 3D](https://3d.si.edu/) | Open Access scanned models | Open Access | Nothing |
| [Amazon Berkeley Objects](https://amazon-berkeley-objects.s3.amazonaws.com/index.html) | Curated realistic chairs | CC BY 4.0, attribution required | Nothing |
| [Polyfork](https://polyfork.dev/characters) | Free low-poly characters, props, animals, vehicles, kits | Mesh files CC BY 4.0 or the Polyfork licence (your choice); HD is Pro | Nothing |
| [Sketchfab](https://sketchfab.com/) | Public models | Varies per model | `SKETCHFAB_API_TOKEN` for downloads only |
| [Kenney](https://kenney.nl/) | 3D packs, audio | CC0 | Nothing |
| [itch.io](https://itch.io/) (curated) | Quaternius animations, KayKit, Brackeys VFX, Tallbeard music | CC0 | Nothing |
| [ThreeNative catalog](https://gateway.threenative.com/api/assets/public/catalog.json) | Ready baked GLBs from ThreeNative's procedural generators (animals, flora, floors), no setup; inside ThreeNative Studio also the account's cached models, sounds and sculpts | CC0 seeds; Studio Terms for the Studio cache | none (`asset_search`, `asset_download`, `audio_search_assets`) |
| [Procedural environment](https://www.npmjs.com/package/@threenative/procedural-environment) | Trees, cover, logs, rocks, city modules baked offline; `asset_search` returns each `bakeCall` | MIT generators, CC0 scans | `npm i -D @threenative/procedural-environment` |
| [Blendkit](docs/blendkit-integration.md) (optional) | Free models through your own Blendkit-Client | Private use only, never redistributed | Local Client plus `BLENDKIT_PROVIDER_PERMISSION` |
| [OpenEmber](https://github.com/opencodepers/openember) (local generator) | Smoke and fire from presets with tuned parameters: fitted density-alpha sprite sheet, PNG still, density/temperature VDB | MIT tool and presets | User-level Rust 1.95+ for the one-time build, or `THREENATIVE_OPENEMBER_CLI_PATH`; GPU optional |
| Game audio catalog | Sonniss, Kenney, Tallbeard, Scott Buckley, Mixkit, Pixabay, Freesound, OpenGameArt, Abstraction | Per source | `ELEVENLABS_API_KEY` for generation only |

Fab search defaults to free assets, meaning at least one license tier is free. Call `fab_get_asset` before
making license or price claims. More in [docs/providers.md](docs/providers.md).

## Requirements

- Node.js 20.19 or newer
- Playwright Chromium, only when Fab requests browser verification
- FFmpeg and FFprobe on `PATH` for the audio tools
- Unreal imports on Linux also need build packages for older packs. Run `npm run doctor` for the list.
  See [docs/unreal-import.md](docs/unreal-import.md).
- Unity imports need Blender 4.5 LTS to read FBX models. The MCP downloads a pinned copy into its toolchain cache on first use.
  See [docs/unity-import.md](docs/unity-import.md).

No Epic or Fab login is needed for search and free downloads. The MCP never signs in for you.

## Install

An MCP host can launch the published package with:

```bash
npx -y threenative-asset-mcp
```

For a local checkout:

```bash
npm ci
npm run browser:install
npm run build
node dist/index.js
```

## MCP host configuration

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.assets]
command = "npx"
args = ["-y", "threenative-asset-mcp"]
```

Claude Desktop:

```json
{
  "mcpServers": {
    "assets": {
      "command": "npx",
      "args": ["-y", "threenative-asset-mcp"]
    }
  }
}
```

VS Code (`.vscode/mcp.json`):

```json
{
  "servers": {
    "assets": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "threenative-asset-mcp"]
    }
  }
}
```

For a local build, use `command = "node"` and the absolute path to `dist/index.js`. Restart the host after
changing its configuration.

## Tools at a glance

| Group | Tools |
| --- | --- |
| Unified | `asset_search_sources`, `asset_search`, `asset_get`, `asset_download`, `asset_download_file` |
| Fab | `fab_search_assets`, `fab_get_asset`, `fab_download_free_asset`, `fab_list_owned`, `fab_import_asset` |
| Poly Haven | `polyhaven_search_assets`, `polyhaven_get_asset`, `polyhaven_list_files` |
| ambientCG | `ambientcg_search_assets`, `ambientcg_get_asset`, `ambientcg_list_files` |
| Smithsonian 3D | `smithsonian_search_assets`, `smithsonian_get_asset`, `smithsonian_list_files` |
| Polyfork | `polyfork_search_models`, `polyfork_get_model`, `polyfork_list_files` |
| Sketchfab | `sketchfab_search_models`, `sketchfab_get_model`, `sketchfab_get_downloads` |
| Blendkit | `blendkit_status`, `blendkit_import_asset` |
| [Audio](docs/audio.md) | `audio_search_assets` (category and duration filters), `audio_download_asset` (CC0 Vorbis with credits), `audio_inspect_asset`, `audio_generate_sound` |
| itch.io bundles | `itch_list_downloads`, `asset_list_bundle_entries`, `asset_download_bundle_animation` |
| Unreal | `asset_import_unreal` |
| Unity | `unity_list_packages`, `asset_import_unity` |
| Mesh optimization | `mesh_optimize` |
| [OpenEmber VFX](docs/tools.md#openember-smoke-and-fire) | `openember_list_presets`, `openember_generate` |
| Texture projection | `texture_project_match_materials`, `texture_project_quote`, `texture_project_paint`, `texture_project_inspect` |

`mesh_optimize` shrinks a heavy static GLB behind a rendered before/after gate; it never overwrites its
input and keeps the original when the gate fails. See [docs/tools.md](docs/tools.md#mesh-optimization).

Texture projection runs in one of two server modes selected by `--mode <detailed|lean>` or
`THREENATIVE_TEXTURE_MODE` (`detailed` by default):

- **`detailed` mode (default, requires `OPENROUTER_API_KEY` at paint time):** `texture_project_match_materials`
  first identifies repeating Poly Haven PBR textures/models that match the reference image(s), and
  `texture_project_quote` / `texture_project_paint` / `texture_project_inspect` paint remaining views into the
  level's UV atlas before returning the baked GLB ready to cook (an embedded vision check is opt-in;
  `texture_project_quote` is free and keyless).
- **`lean` mode (`--mode lean` or `THREENATIVE_TEXTURE_MODE=lean`, keyless):** `texture_project_quote`,
  `texture_project_paint`, and `texture_project_inspect` are omitted from `tools/list`. Only
  `texture_project_match_materials` and the CC0 catalog search/download tools are registered so agents resolve
  surfaces and props solely from Poly Haven CC0 PBR textures, 3D models, and `referenceHex` tint fallbacks
  with zero image-generation calls.
See [docs/tools.md](docs/tools.md).

Recommended flow: `asset_search_sources` → the returned search tool → the returned files tool → the returned
download tool with `acceptLicense: true`. All discovery tools are read-only. Download tools write only inside
their own directories, and never purchase, sign in or overwrite. Full list: [docs/tools.md](docs/tools.md).

`audio_generate_sound` spends **your own** ElevenLabs credits. `texture_project_paint` spends your OpenRouter credits when it buys painted views or runs the optional vision check. Start with files already in the game, then free CC0 catalogs, the ThreeNative cache, and a sculpt or procedural bake. Use paid producers last.

Pass `projectRoot` to acquisition tools to save files under the game's `assets/`, with a `.license.json` beside each file and a credit in the game's `CREDITS.md`. A launch from a ThreeNative game directory uses that directory automatically. For Sketchfab, `projectRoot` selects the archive-saving mode. For Unity and Unreal, supply an `outputDir` within the project. For local imports and direct URLs, provide the item-specific licence as `license: { name, url?, author?, attribution?, sourceUrl? }` when known. NC, ND and editorial assets require `allowNonCommercial: true`, which is recorded in the sidecar and credit.

For a user-owned animation in a local GLB, pass a clip such as `{ id: "Wave", variant: "in_place", donorPath: "/path/to/mixamo.glb", donorAnimation: "Take 001" }` to `asset_retarget_animations`. Omit `donorAnimation` when the GLB contains one animation. The donor needs the skeleton and animation channels. Mixamo-style `mixamorig:` bone names are mapped automatically.


## Unreal / Fab import

`fab_import_asset` and `asset_import_unreal` turn an Unreal pack (UE4 and UE5, cooked or uncooked) into
self-contained GLBs plus an `import-report.json`. Unreal Engine is not required. The importer reports what it
could not convert instead of claiming a full conversion. Setup, login and output types:
[docs/unreal-import.md](docs/unreal-import.md). Per-class status: [docs/unreal-format-support.md](docs/unreal-format-support.md).

## Unity Asset Store import

`asset_import_unity` turns a `.unitypackage`, a UPM tarball or a Unity project folder you already have into
self-contained GLBs (one per model, plus one per prefab with its materials bound) and an `import-report.json`.
`unity_list_packages` lists the packages your Unity Editor cached. `fab_import_asset` hands a Unity-format Fab
artifact to the same importer when FabCLI exposes it. The MCP never signs in to Unity, never calls Unity
services and never decrypts a download. Unity is not required. The importer reports what it could not convert,
such as custom shaders, which keep their saved colour and base texture. Setup and output:
[docs/unity-import.md](docs/unity-import.md). Per-class status: [docs/unity-format-support.md](docs/unity-format-support.md).

## Privacy

No analytics or remote telemetry. Logs go to stderr only and omit query text unless `FAB_LOG_QUERIES=1`. The
dedicated browser profile never reads your normal browser profile or Epic session.
See [docs/troubleshooting.md](docs/troubleshooting.md).

## Development

```bash
npm ci && npm run typecheck && npm test
```

`npm run doctor` lists missing local prerequisites. CI details and live probes: [docs/development.md](docs/development.md).

## Contributing and help

Start with [Troubleshooting](docs/troubleshooting.md) and `npm run doctor`. Report bugs through
[GitHub issues](https://github.com/ThreeNativeHQ/threenative-asset-mcp/issues) with the package version, Node
version, OS, affected tool and sanitized reproduction steps. Never include credentials, signed download URLs or
licensed asset files. Before a pull request, read [AGENTS.md](AGENTS.md) and run the checks in
[docs/development.md](docs/development.md).

## ThreeNative repositories

| Repository | What it does |
| --- | --- |
| [threenative-engine](https://github.com/ThreeNativeHQ/threenative-engine) | Three.js-first game framework for WebGPU, with the same source on web and native |
| [threenative-gamedev-skills](https://github.com/ThreeNativeHQ/threenative-gamedev-skills) | Agent skills for animation, texturing, level art and performance |
| [threenative-asset-mcp](https://github.com/ThreeNativeHQ/threenative-asset-mcp) | MCP server that finds, inspects, converts and downloads game assets |
| [threenative-sculpt-mcp](https://github.com/ThreeNativeHQ/threenative-sculpt-mcp) | MCP server that guides and checks procedural Three.js models built from a reference image |
| [threenative-reverse-engineer-mcp](https://github.com/ThreeNativeHQ/threenative-reverse-engineer-mcp) | Mechanic cards and repository maps from classic 3D games |
| [threenative-sandbox](https://github.com/ThreeNativeHQ/threenative-sandbox) | Sample games built on ThreeNative |
| [threeblood](https://github.com/ThreeNativeHQ/threeblood) | The Three.js API in Blood, for browser Wasm and native |

## License

The Asset MCP source is available under the [MIT License](LICENSE). Downloaded assets, bundled third-party components and external tools retain their own licenses and terms. See [third-party notices](THIRD_PARTY_NOTICES.md).

## Community

Ask questions and share feedback on [Discord](https://discord.gg/mWxTQByxFR).
