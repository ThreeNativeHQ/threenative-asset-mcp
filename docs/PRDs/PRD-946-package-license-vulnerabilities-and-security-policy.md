# PRD-946 — Open-Source SPDX License, Dependency Vulnerability Remediation, and MCP Security Policy

**Status:** IN PROGRESS. MIT `0.24.1` is on npm and pinned in engine `main`. Studio propagation awaits a qualified, published engine release.
**Priority:** P1 — `package.json:37` publishes `threenative-asset-mcp@0.24.0` as `"license": "UNLICENSED"` with no `LICENSE` file, `npm audit` reports 8 vulnerabilities (6 high, 2 moderate), and there is no `docs/security.md` documenting tool write/exec scopes, blocking security-graded MCP directories (`awesome-3d-skills`, PolicyLayer, Glama, Smithery) and developer trust (AC-1 to AC-4).
**Complexity:** 2 (LOW)
**Owner:** João
**Depends on:** None (unblocks MCP directory submissions in `threenative-site` `PRD-937` and `/docs/security/` link alignment in `threenative-engine` `PRD-959`).

## Context

`threenative-asset-mcp` (`v0.24.0`) is the primary public entry point for AI coding agents discovering 3D/audio assets and converting owned Unreal/Unity packs without an editor (`npx -y threenative-asset-mcp`). However, automated package registries and MCP security scanners currently surface three concrete trust blockers:

1. **Missing open-source license metadata:** `package.json:37` declares `"license": "UNLICENSED"`, `"files"` (`package.json:17-23`) omits `"LICENSE"`, and there is no root `LICENSE` file (even though `README.md` and `threenative-engine` position the MCP tools as open source, while sibling `threenative-sculpt-mcp` ships `Apache-2.0` + `LICENSE` + `NOTICE`, and `threenative-engine-mcp` / `threenative-animation-mcp` ship `MIT`).
2. **Flagged npm dependency vulnerabilities:** Running `npm audit --json` on `threenative-asset-mcp` reports **8 vulnerabilities (6 high, 2 moderate)**:
   - High (direct): `@modelcontextprotocol/server`, `sharp`, `zod`, `@threenative/procedural-environment` (via `sharp`).
   - High (transitive): `source-map-js`, `vite`.
   - Moderate: `vitest` (direct), `@vitest/mocker` (transitive).
3. **Undocumented write/subprocess scopes on MCP security gateways:** Security registries (such as PolicyLayer and directory reviewers like `awesome-3d-skills`) grade MCP servers by inspecting write/execute tool capabilities. Without an authoritative `docs/security.md` classifying read-only discovery tools vs. local write-scoped download/conversion tools (`ASSET_DOWNLOAD_DIR`, `AUDIO_DOWNLOAD_DIR`) vs. optional local subprocess tools (FFmpeg/Blender toolchain cache) and API-key isolation (`SKETCHFAB_API_TOKEN`, `ELEVENLABS_API_KEY`, `BLENDKIT_PROVIDER_PERMISSION`), registries flag write/execute tools without documented guardrails.

Complexity: 2 → LOW; risk override: none (1–5 implementation files = 1, dependency upgrades + security doc contract test = +1; no breaking tool protocol changes).

## Solution

1. **Publish valid SPDX license & directory-ready `README.md`:**
   - Replace `"license": "UNLICENSED"` in `package.json:37` with the owner-confirmed SPDX identifier `MIT` (João, 2026-12-04, matching `threenative-engine-mcp`), add the matching root `LICENSE` file, and include `"LICENSE"` in `package.json` `"files"`.
   - Update `README.md` top block with a crisp license badge (`MIT` or confirmed SPDX), a one-command start snippet (`npx -y threenative-asset-mcp`), a short concrete outcome summary for directory scrapers (`awesome-3d-skills`), and a direct link to `docs/security.md`.
2. **Remediate production & development dependency vulnerabilities:**
   - Upgrade `@modelcontextprotocol/server`, `sharp`, `zod`, and `vitest` (plus coordinated update of `@threenative/procedural-environment` once its `sharp` pin updates in `threenative-engine`) and regenerate `package-lock.json` / resolved versions so `npm audit --omit=dev --audit-level=high` exits `0` with all existing tests and MCP smoke checks green.
3. **Publish & test `docs/security.md` tool-scope matrix:**
   - Author `docs/security.md` listing every MCP tool registered in `src/server.ts`, `src/studio-profile.ts`, and `src/tools/creature.ts` across three explicit tiers:
     - **Read-only discovery & metadata inspection** (no local disk mutation, no external credentials).
     - **Path-confined local writes & conversions** (writes constrained inside resolved `ASSET_DOWNLOAD_DIR`, `AUDIO_DOWNLOAD_DIR`, or explicit target directory; path traversal refused; zero silent overwrites for restricted sources like Blendkit).
     - **Optional subprocess & external credential gates** (FFprobe/FFmpeg on `PATH`, pinned headless Blender `4.5 LTS` for Unity FBX/Blendkit, optional `SKETCHFAB_API_TOKEN` / `ELEVENLABS_API_KEY` / `BLENDKIT_PROVIDER_PERMISSION`; server never logs in or claims paid Fab/Unity items automatically).
   - Add a Vitest check (`tests/security-docs.test.ts`) reading the live MCP `tools/list` output (or server tool registry) and asserting every exported tool name is documented in `docs/security.md`, so future tools cannot drift out of compliance.

## Non-Goals

- Removing write or local-conversion capabilities (`asset_import_unreal`, `asset_import_unity`, `mesh_optimize`, `audio_generate_sound`).
- Adding automated Epic/Fab/Unity login or bypassing license acknowledgement gates (`acceptUnityAssetStoreEula`, Fab EULA, Blendkit private-use rules).
- Hosting a remote HTTP MCP server (`FR-E14`); `threenative-asset-mcp` remains a local stdio MCP server.

## Acceptance Criteria

- [x] AC-1 [local]: `package.json` declares a valid open-source SPDX `"license"` (non-`UNLICENSED`), `"files"` includes `"LICENSE"`, root `LICENSE` exists, plus `README.md` documents the license, one-command start, and `docs/security.md` link — proof: `node -e "const p=require('./package.json'); if(!p.license||p.license==='UNLICENSED'||!p.files.includes('LICENSE')) process.exit(1)" && test -s LICENSE && rg -q "docs/security\.md" README.md` — Evidence: MIT metadata, license file and README checks passed. The npm pack dry run for 0.24.1 included the license.
- [x] AC-2 [local]: Production dependency vulnerabilities flagged by `npm audit` are resolved (`0` high/critical production advisories) while `npm run typecheck` stays green — proof: `npm audit --omit=dev --audit-level=high && npm run typecheck` — Evidence: clean production and full audit after `npm ci`, with `npm run typecheck` passing on Node 22.22.0.
- [x] AC-3 [local]: `docs/security.md` classifies every registered MCP tool's read/write/subprocess/credential scope, verified dynamically against `tools/list` by `tests/security-docs.test.ts` — proof: `npx vitest run tests/security-docs.test.ts && npm run test:smoke` — Evidence: all 61 registered tool names matched `docs/security.md` across the detailed and Studio profiles in both texture modes, including the conditional creature tools, and all 20 packed stdio smoke tests passed on the `0.24.1` candidate — [PR #107 verification](https://github.com/ThreeNativeHQ/threenative-asset-mcp/pull/107#issuecomment-7424884834).
- [x] AC-4 [local]: Full build with existing CI unit suite passes after license plus dependency upgrades — proof: `npm run build && npm run test:ci` — Evidence: The release candidate passed build and typecheck, with 3,364 unit tests passed, 24 skipped and zero production or full audit advisories. The main workflow passed on squash commit `ff7e56fa390419c98ef5810ca5f997c48ec1a94f`. [Candidate verification](https://github.com/ThreeNativeHQ/threenative-asset-mcp/pull/107#issuecomment-7424884834) · [Main workflow](https://github.com/ThreeNativeHQ/threenative-asset-mcp/actions/runs/47436133922).

## Blocked on

- João authorized the pin merge to `develop`, where it landed as `66a87065a72d75ca14ab6706da67671d65b0bd84`. The pin subsequently reached engine `main` in PR #874 at `3482a7656a156f928b6de4fa60483479df6a96b2`. The Studio update requires a qualified engine cohort published to npm. [Engine pin verification](https://github.com/ThreeNativeHQ/threenative-engine/pull/873#issuecomment-7427489639) · [Engine promotion](https://github.com/ThreeNativeHQ/threenative-engine/pull/874).

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| SPDX license & `README.md` metadata | npm / jsDelivr / MCP directories reading `package.json`, `LICENSE`, `README.md` | Replaces `"license": "UNLICENSED"` and missing `LICENSE` file | AC-1 |
| Patched dependency tree | `npx -y threenative-asset-mcp` / `npm audit --omit=dev` (`package.json`, lockfile) | Resolves 6 high + 2 moderate audit advisories without breaking MCP transport | AC-2, AC-4 |
| Tool security policy & test guard | Security scanners + developers reading `docs/security.md`; CI via `tests/security-docs.test.ts` | New authoritative scope matrix synced to live `tools/list` | AC-3 |
| Published npm release | `npx -y threenative-asset-mcp@0.24.1`, directory crawlers reading npm metadata | Supersedes the `UNLICENSED`, vulnerable `0.24.0` tarball | [npm 0.24.1](https://www.npmjs.com/package/threenative-asset-mcp/v/0.24.1) built from `ff7e56f`: MIT, integrity `sha512-78j0UgSMEk1ESusSQdiftxW03O1V4wy2T9RMPWPKelmladSpSxsLfNIufRCe2E3oetHQW4mV3Ptep57dm0yL5Q==`, tarball confirmed to carry `LICENSE`, `docs/security.md` and the third-party notices. AC-1, AC-4 |
| Engine pin | `threenative-engine` `develop` (`66a8706`) consuming the released MCP | Pins asset MCP `0.24.1` | [engine PR #873](https://github.com/ThreeNativeHQ/threenative-engine/pull/873#issuecomment-7427489639) |

## Decisions

- 2026-12-04 (planning): Verify `docs/security.md` coverage dynamically against the server's registered tool list inside `tests/security-docs.test.ts` rather than hardcoding a static tool count. The Studio profile filters registrations, and the creature compiler contributes three names, preventing silent doc drift when tools are added.
- 2026-12-04 (planning): Target `npm audit --omit=dev --audit-level=high` as the mandatory production hygiene gate while upgrading `vitest` alongside runtime deps so neither runtime consumers nor dev contributors inherit high-severity advisories.

- 2026-12-04 (implementation): `@threenative/procedural-environment` is a development dependency. A local npm override deduplicates its old exact Sharp pin to the patched direct dependency. No production package bump was required for the audit.
- 2026-12-04 (implementation): The security policy identifies actual limits, including caller-selected optimizer outputs, Fab browser state and credentialed reads. Its parity check reads registrations from the live server objects and keeps existing packed stdio smoke coverage.

## Execution Phases

#### Phase 1: Open-Source SPDX License, `LICENSE` File, and Directory-Ready `README.md`

**Status:** DONE
**Files:** `package.json`, `LICENSE`, `README.md`
**Implementation:**
1. Update `package.json` `"license"` from `"UNLICENSED"` to the owner-approved SPDX identifier (default `MIT`), add `"LICENSE"` to `"files"`, and create root `LICENSE`.
2. Update `README.md` header/intro with the SPDX license badge, one-command start (`npx -y threenative-asset-mcp`), concrete outcome summary for directory reviewers, and link to `docs/security.md`.
- [x] `package.json`, `LICENSE`, plus `README.md` publish clean open-source license metadata and directory onboarding copy — proof: `node -e "const p=require('./package.json'); if(!p.license||p.license==='UNLICENSED'||!p.files.includes('LICENSE')) process.exit(1)" && test -s LICENSE && rg -q "docs/security\.md" README.md` — covers AC-1.

#### Phase 2: Dependency Vulnerability Remediation and Build Verification

**Status:** DONE
**Files:** `package.json`, `package-lock.json`
**Implementation:**
1. Upgrade `@modelcontextprotocol/server`, `sharp`, `zod`, and `vitest` to non-vulnerable versions compatible with Node `>=20.19.0` and TypeScript build contracts (coordinate `@threenative/procedural-environment` bump if its transitive `sharp` pin keeps a production high advisory).
2. Run `npm run typecheck`, `npm run build`, `npm audit --omit=dev --audit-level=high`, and `npm run test:ci` to confirm zero regressions across importers, providers, and MCP transport.
- [x] Production dependencies pass high-severity `npm audit` alongside full typecheck, build, plus `test:ci` — proof: `npm audit --omit=dev --audit-level=high && npm run typecheck && npm run build && npm run test:ci` — covers AC-2, AC-4 — Evidence: zero production and full audit advisories, typecheck and build green, 3,364 tests passed and 24 skipped on `0.24.1`.

#### Phase 3: MCP Tool Security Scope Matrix (`docs/security.md`) and Registry Parity Test

**Status:** DONE
**Files:** `docs/security.md`, `tests/security-docs.test.ts`
**Implementation:**
1. Author `docs/security.md` documenting read-only discovery tools, local write-scoped download/conversion tools (path confinement inside `ASSET_DOWNLOAD_DIR` / `AUDIO_DOWNLOAD_DIR`), optional subprocess boundaries (FFmpeg/FFprobe, pinned Blender `4.5 LTS`, Chromium fallback), and credential isolation (`SKETCHFAB_API_TOKEN`, `ELEVENLABS_API_KEY`, `BLENDKIT_PROVIDER_PERMISSION`).
2. Add `tests/security-docs.test.ts` asserting every tool returned by the MCP server's `tools/list` handler is named and classified in `docs/security.md`, then run `tests/security-docs.test.ts` and `npm run test:smoke`.
- [x] `docs/security.md` covers every registered MCP tool and passes `tests/security-docs.test.ts` plus `test:smoke` — proof: `npx vitest run tests/security-docs.test.ts && npm run test:smoke` — covers AC-3 — Evidence: 61 tool names covered in both profiles and texture modes; all 20 packed stdio smoke tests passed.
