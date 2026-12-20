# Asset MCP security and tool permissions

Asset MCP runs over local stdio with the permissions of the account that starts it. Tool calls may contact public catalogs, read local inputs, write files, or launch local converters. Grant access only to the workspace and credentials a task needs. MCP annotations describe intended tool behavior and do not enforce an operating-system sandbox.

Use separate `ASSET_DOWNLOAD_DIR`, `AUDIO_DOWNLOAD_DIR`, `FAB_DOWNLOAD_DIR`, and `OPENEMBER_OUTPUT_DIR` directories for staging downloads. A project-aware tool can write under the project root supplied by its caller, including asset attribution and license sidecars. The tables identify tools that take a separate output path or create cache files. Keep the process in a dedicated OS account or sandbox if you need an enforced filesystem boundary.

### Discovery, metadata, and inspection

| Tool | Scope |
| --- | --- |
| `asset_search` | Queries configured public catalogs and returns candidates. |
| `asset_get` | Resolves a catalog candidate and creates a short-lived in-memory download plan. |
| `asset_list_sources` | Lists discovery sources and their availability. |
| `asset_search_sources` | Searches selected catalog sources for direct file references. |
| `asset_inspect_rig` | Reads explicitly selected local GLB or animation library files. |
| `creature_status` | Returns local compiler availability. |
| `creature_guide` | Returns local compiler usage guidance. |
| `fab_search_assets` | Queries Fab; the browser fallback can use and update the dedicated local Fab browser profile. |
| `fab_get_asset` | Reads Fab listing data, with the same browser fallback. |
| `fab_list_filters` | Reads Fab search filters, with the same browser fallback. |
| `fab_list_limited_time_free` | Reads Fab promotions through the dedicated browser profile. |
| `fab_list_owned` | Runs FabCLI with the user's existing keyring session to list owned items. |
| `unity_list_packages` | Lists local Unity packages in the configured cache. |
| `blendkit_status` | Queries the configured Blendkit client for local availability. |
| `polyhaven_search_assets` | Searches the public Poly Haven catalog. |
| `polyhaven_get_asset` | Reads Poly Haven metadata. |
| `polyhaven_list_categories` | Reads Poly Haven categories. |
| `polyhaven_list_files` | Lists Poly Haven file variants. |
| `ambientcg_search_assets` | Searches the public ambientCG catalog. |
| `ambientcg_get_asset` | Reads ambientCG metadata. |
| `ambientcg_list_categories` | Reads ambientCG categories. |
| `ambientcg_list_files` | Lists ambientCG download variants. |
| `smithsonian_search_assets` | Searches public Smithsonian assets. |
| `smithsonian_get_asset` | Reads Smithsonian metadata. |
| `smithsonian_list_files` | Lists Smithsonian file variants. |
| `sketchfab_search_models` | Searches public Sketchfab model metadata. |
| `sketchfab_get_model` | Reads public Sketchfab model metadata. |
| `sketchfab_list_categories` | Lists Sketchfab categories. |
| `polyfork_search_models` | Searches the public Polyfork catalog. |
| `polyfork_get_model` | Reads Polyfork metadata. |
| `polyfork_list_files` | Lists Polyfork file variants. |
| `audio_list_sources` | Lists configured audio sources. |
| `audio_search_assets` | Searches public and curated audio sources. |
| `itch_list_downloads` | Reads curated itch.io download metadata without returning signed tokens. |
| `asset_list_bundle_entries` | Reads a curated bundle's ZIP directory via HTTP range requests. |
| `asset_list_bundle_animations` | Reads clips from a range-extracted GLB that may be cached locally. |
| `audio_inspect_asset` | Reads audio under the download directory, launch root, or configured `AUDIO_INSPECT_ROOTS`. Uses FFprobe and FFmpeg and can use a local Python analyzer. |
| `texture_project_quote` | Estimates detailed texture processing cost from job inputs. |
| `texture_project_match_materials` | Reads reference images and searches Poly Haven. Detailed mode can use the configured AI provider. |
| `creature_check` | Checks an existing creature artifact in the project. |
| `openember_list_presets` | Runs the local pinned `openember-cli` in a private temporary directory to list presets, parameters and the GPU/CPU backend. First use can build the CLI into the toolchain cache. |

### Downloads, generation, and conversion

| Tool | Scope |
| --- | --- |
| `asset_download` | Resolves the download plan and writes assets plus provenance to a project or staging directory. |
| `asset_download_file` | Fetches a selected source file into `ASSET_DOWNLOAD_DIR`. |
| `fab_download_free_asset` | Stages an eligible Fab download under `FAB_DOWNLOAD_DIR` using existing access and required acknowledgment. |
| `fab_import_asset` | Uses Unreal conversion on an owned Fab asset and writes project outputs. |
| `asset_import_unreal` | Converts local Unreal content to project GLB outputs. Can provision and invoke UE Viewer and the CUE4Parse toolchain. |
| `asset_import_unity` | Imports local Unity packages or project content to project GLBs after EULA acknowledgment where required. FBX conversion can provision and run pinned headless Blender 4.5 LTS. |
| `blendkit_import_asset` | Imports an asset from the configured local client with provider permission. Writes restricted project outputs and rejects existing destinations. |
| `sketchfab_get_downloads` | Requests temporary download URLs with `SKETCHFAB_API_TOKEN`. A supplied project root also enables saving an archive with its license and attribution. |
| `audio_download_asset` | Saves the selected audio source to the configured audio download directory. |
| `audio_generate_sound` | Spends the user's ElevenLabs credits and writes generated audio. Uses FFmpeg for normalization and inspection. |
| `itch_download_asset` | Downloads a selected curated itch.io pack into `ASSET_DOWNLOAD_DIR`. |
| `asset_download_bundle_entry` | Extracts a selected curated bundle entry into the configured asset download directory. |
| `asset_download_bundle_animation` | Extracts a selected animation clip into the configured asset download directory. |
| `asset_auto_rig` | Reads a humanoid GLB and writes a rigged GLB under the project root. |
| `asset_preview_animation` | Renders a preview sheet under the project root. |
| `asset_retarget_animations` | Writes a retargeted GLB to a project-confined output. |
| `mesh_optimize` | Writes a GLB and optional preview files at the caller-selected output. Restrict its write access at the process level where project-only access is required. |
| `texture_project_paint` | Projects textures and writes run artifacts. Detailed generation can send images to OpenRouter and spend provider credits. |
| `texture_project_inspect` | Reads an existing texture run and can write a contact sheet in the local run directory. |
| `creature_compile` | Compiles supplied project-local source with the bundled compiler, invoking Node and writing creature artifacts. |
| `creature_preview` | Writes preview artifacts using local Chromium or Python with NumPy and Pillow. |
| `openember_generate` | Runs the local pinned `openember-cli` with validated arguments and writes a scene, sprite sheet, upstream flipbook, still or VDB under `OPENEMBER_OUTPUT_DIR`. No caller path reaches the CLI. Requires `acceptLicense: true`. |

### Credentials and subprocesses

Supply provider credentials in the MCP process environment. Use `SKETCHFAB_API_TOKEN` for Sketchfab downloads, `ELEVENLABS_API_KEY` for audio generation, and `OPENROUTER_API_KEY` for detailed texture generation. `OPENROUTER_BASE_URL` selects the endpoint that receives the OpenRouter request and key. Blendkit uses its configured client and may use `BLENDKIT_API_KEY`. `BLENDKIT_PROVIDER_PERMISSION` carries the permission acknowledgment for that workflow.

Fab can use a dedicated Chromium profile and an existing FabCLI login. Keep that profile private. The server uses existing access and explicit acknowledgments. Sign-in and purchase decisions belong to the user. Unity conversion works on local files the user already has permission to use.

The server can provision converters in its local toolchain cache. Unreal conversion uses UE Viewer or a private .NET/CUE4Parse installation. Unity import may invoke Blender and install a local texture-decoding dependency. OpenEmber generation runs `openember-cli` 0.25.0, which the server builds once from a SHA-256-pinned source archive with the host's user-level Rust toolchain unless `THREENATIVE_OPENEMBER_CLI_PATH` names a build. Audio tools use FFprobe and FFmpeg. Preview and Fab fallback paths may start Chromium. Configure trusted binaries and allow toolchain downloads only on machines where those operations are acceptable.

Report security concerns privately using GitHub's vulnerability reporting for the repository.
