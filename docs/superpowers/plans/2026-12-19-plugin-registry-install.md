---
doc_id: fusion-code/platform/plugin-registry-install
product: fusion-code
class: platform
entry: developer
doc_type: guide
title: Plugin registry install
audience: [developer]
status: stable
version: 1.0.0
updated: 2026-12-19
owner: "@dahai"
source_of_truth:
  - docs/superpowers/plans/2026-12-19-plugin-registry-install.md
---


# Plugin Registry Install Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship pinned registry discovery, preview, explicit installation, loading, and release of Fusion-Code plugins.

**Architecture:** A focused registry adapter validates and translates loose registry entries into canonical `PluginMarketplaceEntry` values, then calls the existing `installResolvedPlugin`. Shared command services serve the local `/plugins` command and the Commander CLI; no marketplace manager or second installer is introduced.

**Tech Stack:** TypeScript, Bun test, Zod, Commander, React/Ink local commands, GitHub release workflow, Homebrew.

**Spec:** `docs/superpowers/specs/2026-12-19-plugin-registry-install-design.md`

## Global Constraints

- Product changes are confined to fusion-code. A separate additive registry PR may add only registry and fixture files to `fusion-plugins-ecosystem`.
- All GitHub artifacts and code messages are English; `README.md` stays English.
- Four-space-multiple indentation, no new docstrings, diagnostic logging on operations and failures.
- Every production behavior has a test observed failing before implementation.
- This phase provides integrity pins, not publisher signatures; do not claim otherwise.
- Existing legacy install behavior and built-in plugin behavior remain unchanged.
- Tests use temporary configuration roots and local fixtures; never modify real user plugin state.
- Releases require complete repository gates, six release assets, native artifact verification, and Homebrew verification.

## Review Focus

- An unavailable registry must not turn an explicit install into a successful no-op or silently select another source. Pin this in Tasks 2 and 4 with failed-fetch/no-cache and duplicate-name tests.
- A registry-declared archive hash outside the canonical source must not bypass payload verification. Pin this in Task 1 with missing/misplaced SHA tests and Task 5 with payload mismatch rejection.
- Settings may be written before a later download failure in the existing installer; the new path must not report success or persist installation metadata. Pin this in Task 5 and check whether settings rollback is necessary from the observed failing test.
- Registry declarations are untrusted and can differ from the downloaded manifest. Preview must label declarations as such; Task 5 must verify the loaded manifest rather than trust registry metadata.
- Scope and cache behavior can affect the developer's real configuration. Tasks 3–5 use isolated roots and test offline/no-cache and malformed scope behavior.

---

### Task 1: Strict registry entry resolution

**Files:**
- Create: `src/utils/plugins/registryInstall.ts`
- Modify: `src/utils/plugins/registryIndex.ts:22-40,72-110`
- Test: `src/__tests__/utils/registryInstall.test.ts`
- Test: `src/__tests__/utils/registryIndex.test.ts`

**Interfaces:**
- Consumes: `RegistryEntry`, `RegistryIndex`, `PluginMarketplaceEntrySchema`, `PluginSourceSchema`, `getPluginById` only for dependency diagnostics if needed.
- Produces:
  - `REGISTRY_MARKETPLACE_NAME = "fusion-plugins-ecosystem"`
  - `resolveRegistryEntry(index: RegistryIndex, name: string): RegistryEntry`
  - `toRegistryMarketplaceEntry(entry: RegistryEntry): PluginMarketplaceEntry`
  - `registryPluginId(entry: RegistryEntry): string`
  - `defaultRegistryUrl(): string` returning `https://raw.githubusercontent.com/dahai80/fusion-plugins-ecosystem/main/registry/registry.json`.

- [ ] **Step 1: Write failing schema translation and pin tests**

Test valid `github` and `archive` entries produce canonical sources and `<name>@fusion-plugins-ecosystem`. Table-test rejection of unknown names, duplicates, local/directory sources, npm/pip sources, missing/short/uppercase Git SHA, missing archive SHA, and top-level-only archive SHA. Assert errors name the plugin and required immutable field. Change the default URL assertion to the ecosystem URL.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test src/__tests__/utils/registryInstall.test.ts src/__tests__/utils/registryIndex.test.ts`
Expected: FAIL because `registryInstall.ts` and the new default URL do not exist.

- [ ] **Step 3: Implement the focused adapter and correct the URL**

Normalize legacy `type: "git"` to canonical `source: "url"`, retain `type: "github"` and `type: "archive"`, require the exact existing Git SHA and archive SHA formats, and parse the complete result with `PluginMarketplaceEntrySchema`. Do not copy top-level `sha256`. Resolve exactly one name, reject ambiguous duplicates, and log validation failures without secrets.

- [ ] **Step 4: Run the focused tests**

Run: `bun test src/__tests__/utils/registryInstall.test.ts src/__tests__/utils/registryIndex.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/utils/plugins/registryInstall.ts src/utils/plugins/registryIndex.ts src/__tests__/utils/registryInstall.test.ts src/__tests__/utils/registryIndex.test.ts
git commit -m "feat: validate pinned registry plugin sources"
```

### Task 2: Registry acquisition with explicit-install cache semantics

**Files:**
- Modify: `src/utils/plugins/registryIndex.ts:154-200`
- Modify: `src/utils/plugins/registryInstall.ts`
- Test: `src/__tests__/utils/registryInstall.test.ts`
- Test: `src/__tests__/utils/registryIndex.test.ts`

**Interfaces:**
- Consumes: Task 1 resolver and canonical adapter.
- Produces:
  - `fetchRegistryIndexForInstall(url?: string): Promise<RegistryIndex>`; throws on unavailable/invalid remote data when no cache exists.
  - `resolveRegistryPlugin(name: string): Promise<{ entry: PluginMarketplaceEntry; pluginId: string }>` using install-safe acquisition and Task 1 resolution.
  - Existing `fetchRegistryIndex` remains best-effort for discovery.

- [ ] **Step 1: Write failing acquisition tests**

Serve registry JSON from an isolated local HTTP server. Verify explicit install rejects a failed fetch without cache, offline without cache, malformed remote JSON without cache, and an invalid HTTPS override; verify a valid cached index supports offline installation and discovery retains stale-cache fallback. Assert no payload installer is called during resolution.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test src/__tests__/utils/registryInstall.test.ts src/__tests__/utils/registryIndex.test.ts`
Expected: FAIL because install-safe acquisition is missing.

- [ ] **Step 3: Implement acquisition and resolution**

Extract cache read/fetch helpers without changing discovery defaults. For explicit install, use fresh valid remote data, otherwise a valid cache, otherwise throw the underlying actionable error. `FUSION_OFFLINE=1` uses cache only. Return the canonical entry and ID from Task 1.

- [ ] **Step 4: Run focused tests**

Run: `bun test src/__tests__/utils/registryInstall.test.ts src/__tests__/utils/registryIndex.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/utils/plugins/registryInstall.ts src/utils/plugins/registryIndex.ts src/__tests__/utils/registryInstall.test.ts src/__tests__/utils/registryIndex.test.ts
git commit -m "feat: resolve registry plugins for explicit install"
```

### Task 3: Shared preview/install service and local `/plugins` wiring

**Files:**
- Create: `src/commands/plugins/registry.ts`
- Modify: `src/commands/plugins/index.ts`
- Modify: `src/commands/plugins/discover.ts`
- Test: `src/__tests__/commands/pluginsRegistry.test.ts`

**Interfaces:**
- Consumes: Task 2 `resolveRegistryPlugin`, `fetchRegistryIndex`, existing `installResolvedPlugin`.
- Produces:
  - `previewRegistryPlugin(name: string): Promise<{ type: "text"; value: string }>`
  - `installRegistryPlugin(name: string, scope: "user" | "project" | "local"): Promise<{ type: "text"; value: string }>`
  - `parseRegistryInstallArgs(args: string): { name: string; scope: "user" | "project" | "local" }`
  - Existing `/plugins preview` falls back to registry only after built-in/installed lookup misses.

- [ ] **Step 1: Write failing local command tests**

Cover `/plugins preview <remote>` showing declared capabilities, canonical source/pin, and an untrusted-declaration warning; `/plugins install <name> --scope=project` calling the canonical installer; default user scope; malformed scope and missing name rejection; discovery printing exact preview/install commands. Assert preview performs no install and install rejects unpinned input before settings writes.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test src/__tests__/commands/pluginsRegistry.test.ts`
Expected: FAIL because install dispatch and registry preview are missing.

- [ ] **Step 3: Implement shared service and command wiring**

Use the explicit `install` verb as confirmation; no new interactive framework. On installer failure, throw or return its actual error rather than success. On success, print ID, scope, and fresh-process/reload guidance. Preserve existing built-in and installed preview output. Keep parsing limited to `--scope=value` and `--scope value`.

- [ ] **Step 4: Run command tests and adjacent plugin tests**

Run: `bun test src/__tests__/commands/pluginsRegistry.test.ts src/__tests__/commands/plugins.test.ts`
Expected: PASS; if the latter path does not exist, discover and run the actual existing `/plugins` test file instead.

- [ ] **Step 5: Commit**

```bash
git add src/commands/plugins/registry.ts src/commands/plugins/index.ts src/commands/plugins/discover.ts src/__tests__/commands/pluginsRegistry.test.ts
git commit -m "feat: add registry preview and install commands"
```

### Task 4: Noninteractive registry CLI

**Files:**
- Modify: `src/main/pluginCommands.ts:42-64,146-172`
- Modify: `src/cli/handlers/plugins.ts`
- Modify: `src/services/plugins/pluginCliCommands.ts:97-143`
- Test: `src/__tests__/cli/pluginRegistryCommands.test.ts`

**Interfaces:**
- Consumes: Task 2 resolver and Task 3 preview/install behavior; existing `cliOk`, `cliError`, and scope validation.
- Produces:
  - `fusion-code plugin discover [query]`
  - `fusion-code plugin preview <name>`
  - `fusion-code plugin install <name> --registry [--scope=user|project|local]`
  - Legacy install without `--registry` follows its existing path unchanged.

- [ ] **Step 1: Write failing parser/handler tests**

Assert discover and preview call the registry service and print results, `--registry` selects only the exact named entry, missing/invalid scope fails nonzero, and no implicit remote fallback occurs without `--registry`. Assert errors return nonzero rather than printing success.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test src/__tests__/cli/pluginRegistryCommands.test.ts`
Expected: FAIL because commands and `--registry` are missing.

- [ ] **Step 3: Implement explicit CLI routing**

Register `discover [query]` and `preview <name>`, add `--registry` to install, and route only flagged installs through the shared registry service. Reuse scope validation and existing exit helpers. Keep `--cowork` incompatible with registry mode unless a tested requirement says otherwise; report that combination as unsupported.

- [ ] **Step 4: Run CLI and adjacent command tests**

Run: `bun test src/__tests__/cli/pluginRegistryCommands.test.ts src/__tests__/commands/pluginsRegistry.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/pluginCommands.ts src/cli/handlers/plugins.ts src/services/plugins/pluginCliCommands.ts src/__tests__/cli/pluginRegistryCommands.test.ts
git commit -m "feat: expose pinned registry plugin CLI"
```

### Task 5: End-to-end install, failure rollback, and public registry

**Files:**
- Modify only if required by tests: `src/utils/plugins/pluginInstallationHelpers.ts:444-496`
- Create: `src/__tests__/integration/pluginRegistryInstall.test.ts`
- Modify: `docs/plugin-authoring.md`
- Modify: `README.md` only if its plugin command list is now inaccurate
- External additive PR: `fusion-plugins-ecosystem/registry/registry.json`
- External additive PR: `fusion-plugins-ecosystem/registry/plugins/registry-smoke/.fusion-plugin/plugin.json`
- External additive PR: `fusion-plugins-ecosystem/registry/plugins/registry-smoke/commands/registry-smoke.md`

**Interfaces:**
- Consumes: Tasks 1–4 public registry APIs and commands.
- Produces: A harmless pinned plugin whose command appears after fresh-process loading; public registry default; documented production workflow.

- [ ] **Step 1: Write failing installation integration tests**

Use an isolated local bare Git repository containing a valid plugin and serve a registry referencing its full commit through loopback. Assert explicit install produces versioned installation metadata, `/plugins list` includes the ID, and a fresh plugin load exposes the fixture command. Add an archive test whose bytes differ from `source.sha256` and assert no installed metadata and no success result. Add a download/manifest failure after settings mutation and assert settings do not retain an unusable enabled plugin; this determines whether rollback is required.

- [ ] **Step 2: Run integration tests to verify they fail**

Run: `bun test src/__tests__/integration/pluginRegistryInstall.test.ts`
Expected: FAIL before public fixture wiring and, if applicable, FAIL on settings rollback.

- [ ] **Step 3: Implement only the observed atomicity fix**

If Step 2 shows enabled settings survive materialization failure, remove only the closure entries added by this failed operation while preserving pre-existing installations/settings, then rethrow. Do not report success or write installed metadata. Run the existing plugin installation tests.

- [ ] **Step 4: Publish the additive registry PR**

Create an ecosystem branch containing only the new registry fixture and index. Open the fixture commit PR first if necessary to obtain an immutable commit SHA, then update `registry/registry.json` to that exact commit and canonical `git-subdir` source. Do not modify existing ecosystem runtime code. Merge the registry PR and verify the raw URL returns schema version 0 with the pinned entry.

- [ ] **Step 5: Run isolated real public E2E**

Using the built fusion-code binary and a temporary config root, run discover, preview, explicit `plugin install registry-smoke --registry`, list, and fresh-process load. Then point a temporary registry copy at the same fixture with an invalid pin and verify refusal. Remove all temporary state afterward and retain the final command log.

- [ ] **Step 6: Update documentation**

Document exact commands, canonical registry source fields, required immutable pins, offline/cache behavior, untrusted capability declarations, and integrity-versus-signature limitations. Correct stale archive leniency documentation to match current `FUSION_CODE_PLUGIN_SHA256_LENIENT=1` behavior.

- [ ] **Step 7: Run integration and documentation verification**

Run: `bun test src/__tests__/integration/pluginRegistryInstall.test.ts src/__tests__/utils/registryInstall.test.ts src/__tests__/commands/pluginsRegistry.test.ts src/__tests__/cli/pluginRegistryCommands.test.ts`
Run: the repository's documentation validation command from `package.json`/CI.
Expected: PASS with no external temporary state left behind.

- [ ] **Step 8: Commit**

```bash
git add src/utils/plugins/pluginInstallationHelpers.ts src/__tests__/integration/pluginRegistryInstall.test.ts docs/plugin-authoring.md README.md
git commit -m "test: verify registry plugin installation end to end"
```

### Task 6: Full verification, review, merge, and release

**Files:**
- Modify: `package.json` version and repository changelog using the established release format.
- Modify: `docs/superpowers/plans/2026-12-19-plugin-registry-install.md` checkboxes only as completed.
- Update: fusion-code #531 with verified evidence.

**Interfaces:**
- Consumes: Tasks 1–5 and existing release automation.
- Produces: Merged main, patch tag, six assets, synchronized Homebrew formula, and verified native install flow.

- [ ] **Step 1: Run complete repository gates**

Run: `bun test`, `bun run check`, documentation validation, relevant shell syntax checks, and `git diff --check`.
Expected: all pass. Investigate and fix every failure encountered, including failures outside the focused suites.

- [ ] **Step 2: Request independent branch review**

Review the complete diff against the spec, especially settings atomicity, cache provenance, source translation, CLI exit behavior, and real loading. Address valid findings with failing regression tests first, then rerun affected and complete gates.

- [ ] **Step 3: Merge implementation and verify main**

Push the feature branch, open an English PR referencing #531 without closing the whole epic, wait on `statusCheckRollup` JSON rather than text-filtered `gh pr checks`, merge after green CI, and verify main CI.

- [ ] **Step 4: Publish the next patch release**

Determine the latest tag rather than assuming a number. Update version/changelog in the established release PR format, merge, tag, and wait for the Release binaries workflow.

- [ ] **Step 5: Verify artifacts and Homebrew**

Verify six assets and SHA256SUMS, download the macOS arm64 archive to an isolated directory, check its SHA256, run native `--version`, then run its registry discover/preview/install/load smoke. Update the Homebrew tap version plus four platform SHA256 values and verify `brew info` reports the new stable version. Clean temporary downloads afterward.

- [ ] **Step 6: Record verified progress**

Comment on #531 that P2 item 1 is released with PR/release/E2E evidence; do not close #531 while items 2 and 3 remain. Update the roadmap memory. Report any skipped verification explicitly rather than claiming completion.
