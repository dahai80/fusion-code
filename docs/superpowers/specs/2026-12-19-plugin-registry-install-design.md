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


# Plugin registry install design

Status: proposed, 2026-12-19
Parent: fusion-code #531, P2 item 1

## Intent

Make registry-backed plugin distribution a usable production flow. A user can discover an entry, inspect its declared capabilities and immutable source, explicitly install it, and load it without editing registry data or reconstructing a source command.

This phase supplies integrity pinning, not publisher signatures. SHA256 and Git commit pins prove which bytes were requested; they do not independently establish who published them.

## Goals

- Correct the unreachable default registry using a compatible index in `dahai80/fusion-plugins-ecosystem`.
- Extend `/plugins preview` to inspect uninstalled registry entries.
- Add explicit `/plugins install <name>` with user/project/local scope selection.
- Require immutable pins on this new registry install path before settings or installation metadata are written.
- Reuse `installResolvedPlugin` for policy, dependencies, settings, caching, and registration.
- Keep the installed identifier compatible with existing plugin state: `<name>@fusion-plugins-ecosystem`.
- Validate the declared manifest and capabilities from downloaded bytes, fail visibly on invalid input or integrity mismatch, and make successful installation visible through `/plugins list` and plugin loading.
- Supply noninteractive discover/preview/install equivalents in the existing `fusion-code plugin` CLI surface.
- Ship tests, documentation, a patch release with six assets, and Homebrew synchronization.

## Non-goals and anti-goals

- No cryptographic publisher signatures, key rotation, transparency log, or claim that hashes are signatures.
- No resurrection of the removed cloud marketplace manager or a second installer.
- No change to the existing Python ecosystem runtime protocol.
- No conversion of existing plugins to built-ins or automatic installation at startup.
- No weakening of legacy CLI source behavior; existing `fusion-code plugin install` compatibility remains unchanged.
- No automatic execution during discovery or preview, no silent registry fallback after an explicit install request, and no success state written before materialization succeeds.
- No GUI workbench or remote task dispatch in this phase.

## Constraints

- Product changes are confined to fusion-code. A separate additive registry PR may add only registry and fixture files to `fusion-plugins-ecosystem`.
- All GitHub artifacts and code messages are English.
- Four-space-multiple indentation, no new docstrings, diagnostic logging on operations and failures.
- Tests precede production behavior and must be observed failing first.
- A successful release requires repository-wide gates, six release assets, native artifact verification, and Homebrew verification.

## Current state

`registryIndex.ts` already fetches, validates loosely, and caches a registry index. Its default URL points at a nonexistent repository. `/plugins discover` only displays entries; `/plugins preview` only knows built-ins and installed plugins. Registry entries use `source.type`, while the canonical installer schema uses `source` as a discriminant. The current top-level registry `sha256` is not propagated into the canonical archive source and therefore must not be treated as an enforced integrity pin.

`installResolvedPlugin` is the existing installation chokepoint. `cacheAndRegisterPlugin` downloads and verifies the actual source, then persists versioned installation metadata. The archive downloader rejects missing or incorrect SHA256 by default. Git sources support an optional full commit SHA. The existing noninteractive installer depends on marketplace lookups that currently return no entries; this phase supplies an explicit registry resolver rather than restoring that manager.

## Approaches

### A. Restore marketplace and add signatures

Restore the stubbed marketplace manager and add signed registries, public-key management, key rotation, and publication tooling. This is a larger trust-infrastructure project and was not selected.

### B. Direct registry flow with mandatory immutable pins (selected)

Add a small registry adapter, remote preview, and explicit installation entry points. Enforce immutable source pins only on this new path and use the canonical installer. The default registry lives in the existing public ecosystem repository. This supplies the full discover-review-install-load-release loop with the smallest coherent change.

### C. Direct registry flow plus publisher signatures

Use approach B and add Ed25519 registry signatures and release signing infrastructure. This was not selected because no signing key or publication pipeline exists yet; hashes must not be presented as equivalent.

## Design

### Registry contract

Keep schema version 0 for compatible consumers and document the enforced fields used by the installer.

Each installable entry contains:

- `name`: unique plugin identifier, valid under the canonical plugin ID rules.
- `version`, `description`, `category`: display metadata.
- `source`: exactly one canonical remote source translated to `PluginSourceSchema` form.
- Git/GitHub/git-subdirectory source: `sha` is required and must be a full lowercase 40-character commit SHA.
- Archive source: `source.sha256` is required and must be lowercase 64-character hexadecimal. The top-level `sha256` compatibility field is rejected as insufficient rather than copied implicitly.
- Declared command, agent, skill, hook, MCP, and LSP metadata: optional canonical manifest fields, shown during preview without executing them.

Local paths, built-in pseudo-entries, ambiguous duplicate names, unsupported source kinds, and missing pins are not installable through this path. Registry parsing remains tolerant for discovery, but install resolves one exact entry and validates it strictly.

The default URL becomes `https://raw.githubusercontent.com/dahai80/fusion-plugins-ecosystem/main/registry/registry.json`. The additive ecosystem PR adds that index and a small dedicated plugin fixture with a canonical `plugin.json`, pinned to its exact commit after the registry PR lands. No existing ecosystem runtime files change.

### Registry resolution and strict validation

A focused registry resolver returns the selected entry and a typed error for not-found, duplicate, malformed source, unpinned source, offline-without-cache, or fetch/parse failure. Install must not convert a failed refresh into an apparently empty registry: stale cache may support discovery, but an explicit install fails if no valid cached index is available and clearly reports its provenance.

The adapter translates `source.type` to the canonical `source` discriminant and parses the result with the existing plugin schemas. The pin gate runs before `installResolvedPlugin` writes settings. Existing policy checks and dependency behavior remain in that canonical function; this initial registry fixture declares no dependencies, and registry resolution does not pretend to resolve arbitrary dependencies through the disabled marketplace manager.

### Commands and UX

Interactive local command:

```text
/plugins discover [query] [--source=...]
/plugins preview <name>
/plugins install <name> [--scope=user|project|local]
```

Discovery prints the exact preview/install command. Remote preview shows name, version, category, canonical source, immutable pin, declared capabilities, scope default, and the integrity limitation. It does not download or install code.

Install always requires the explicit install subcommand. It resolves, validates, reports the selected source and pin, and invokes the canonical installer. Success prints the plugin ID, scope, and reload/restart requirement where applicable. Errors are nonzero in noninteractive mode and visible text in the local command.

The existing `fusion-code plugin` command receives registry resolution when its named plugin is not an installed marketplace identifier and an explicit registry option is provided. The final exact flag and whether install defaults to registry resolution will be fixed in the implementation plan after the existing CLI handler contract is checked; no ambiguous implicit remote fallback will be introduced. Noninteractive discover and preview are exposed explicitly.

### Installation behavior

The registry adapter calls `installResolvedPlugin` with the canonical entry, selected scope, and ID `<name>@fusion-plugins-ecosystem`. Remote sources require no fabricated local marketplace location. Existing archive SHA verification and Git commit checkout perform payload verification. Failures propagate; there is no manual success fallback.

After success, caches are cleared by the canonical installer and `/plugins list` reads the persisted installation. Plugin loading is exercised in a fresh process. Installation into user/project/local scopes uses temporary configuration roots during tests, never the developer's real plugin settings.

### Documentation

Update plugin authoring and command documentation with the exact registry schema, strict pin requirements, preview/install examples, offline cache behavior, capability warning, and the difference between integrity pins and publisher signatures. Correct the obsolete archive strictness flag description if the current implementation contradicts it. Update README only if its public plugin command surface is affected.

### Verification

Test-first coverage includes:

- Registry schema translation and malformed entries.
- Missing/short/uppercase Git SHA, missing or misplaced archive SHA256, duplicate and unknown names.
- Preview without writes or payload download.
- Scope parsing and explicit-install requirement.
- Failed fetch without cache and stale-cache install provenance.
- Git commit checkout and archive SHA mismatch rejection before extraction or persisted success.
- Settings-write and dependency failure propagation.
- Successful installation metadata, list output, and fresh-process plugin loading.

Run focused suites, complete Bun tests, typecheck/lint/build/check, documentation validation, and an isolated real HTTP registry E2E against the merged public index. Remove temporary installations and downloaded fixtures afterward, retaining final logs and release evidence.

### Delivery

Land the ecosystem registry PR first so the pinned fixture is publicly fetchable, then the fusion-code implementation PR. After main CI passes, merge a version/changelog PR, tag the patch, verify all six release assets, smoke the native macOS arm64 artifact, update the Homebrew formula with four platform SHA256 values, and verify `brew info`. Update #531 with evidence only after the production flow is verified. If registry publication is blocked, the fusion-code work is not reported as end-to-end complete.

## Builder decisions left open

- Exact noninteractive registry flag spelling, consistent with the existing CLI parser.
- Whether an interactive install confirmation belongs in this local text command or is satisfied by the explicit install verb; no additional interactive framework will be introduced.
- Fixture contents, limited to a harmless command or skill that proves loading without model or GPU execution.
- Concrete file split and tests, determined by adjacent code conventions during planning.
