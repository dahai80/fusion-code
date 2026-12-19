---
doc_id: fusion-code/guide
product: fusion-code
class: app
entry: guided-ui
doc_type: guide
title: { zh: "插件开发指南", en: "Plugin authoring guide" }
audience: engineer
status: draft
version: 0.5.22
updated: 2026-11-07
owner: "@dahai"
source_of_truth:
  - docs/plugin-authoring.md
---

# Plugin Authoring Guide

> ar-plan PR #6 (E2) — `.fusion-plugin` format + sha256 integrity pinning.
> From zero to submitting a plugin to the official registry.

## Table of Contents

1. [Plugin layout](#plugin-layout)
2. [The manifest (`plugin.json`)](#the-manifest-pluginjson)
3. [`schemaVersion` — format versioning](#schemaversion--format-versioning)
4. [Integrity pinning (sha256)](#integrity-pinning-sha256)
5. [Commit-SHA locking (git sources)](#commit-sha-locking-git-sources)
6. [Local testing](#local-testing)
7. [Submitting to the registry](#submitting-to-the-registry)

<!-- sections filled below -->

## Plugin layout

A plugin is a directory containing a `plugin.json` manifest plus optional
sub-directories for the capabilities it ships:

```
my-plugin/
├── plugin.json          # manifest (required) — see below
├── commands/            # slash commands (optional)
│   └── build.md
├── skills/              # bundled skills (optional)
│   └── my-skill/SKILL.md
├── hooks/
│   └── hooks.json       # lifecycle hooks (optional)
├── agents/              # subagents (optional)
└── README.md            # human docs (optional, recommended)
```

`commands/`, `skills/`, `hooks/`, `agents/` are all optional — ship only what
the plugin uses. The manifest `plugin.json` is the single required file.

## The manifest (`plugin.json`)

The manifest is a JSON object validated by `PluginManifestSchema`
(`src/utils/plugins/schemas.ts`). Only `name` is required; the rest is optional.

```json
{
  "schemaVersion": 2,
  "name": "my-plugin",
  "version": "1.0.0",
  "description": "Does useful thing X",
  "author": { "name": "Your Name", "email": "you@example.com" },
  "homepage": "https://github.com/you/my-plugin",
  "license": "MIT",
  "keywords": ["build", "ci"],
  "commands": ["./commands/build.md"],
  "skills": ["./skills/my-skill"],
  "hooks": "./hooks/hooks.json"
}
```

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `schemaVersion` | integer | no (default 0) | Format version — see below |
| `name` | string | **yes** | kebab-case, no spaces |
| `version` | string | no | semver, e.g. `1.2.3` |
| `description` | string | no | one-line user-facing summary |
| `author` | object | no | `{ name, email?, url? }` |
| `homepage` | URL | no | docs/homepage |
| `repository` | string | no | source repo |
| `license` | string | no | SPDX id (`MIT`, `Apache-2.0`, …) |
| `keywords` | string[] | no | discovery tags |
| `dependencies` | string[] | no | other plugins this one needs |

Validate locally before submitting:

```bash
fusion-code plugin validate ./my-plugin
```

## `schemaVersion` — format versioning

`schemaVersion` pins the manifest format version so future changes stay
forward-compatible. **附录 B 双兼容规则:**

- **even** = stable (`2`, `4`, …) — safe for production
- **odd** = experimental (`1`, `3`, …) — may change without notice
- `0` (or omitted) = pre-E2 manifest, accepted during the compat window

Pin a stable even number in published plugins:

```json
{ "schemaVersion": 2, "name": "my-plugin" }
```

Omitting it works today (defaults to `0`) but emits a warning via
`fusion-code plugin validate` — pin it so your plugin is ready when the compat
window closes.

## Integrity pinning (sha256)

Plugins distributed as a downloadable archive (`source: "archive"`) should
**pin the archive's sha256** so a tampered or corrupt download is refused
(fail-visible, Rule 12), not silently installed.

Compute the sha256 of your published `.zip`:

```bash
shasum -a 256 my-plugin-1.0.0.zip
# → 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08  my-plugin-1.0.0.zip
```

Then declare it on the install source:

```json
{
  "source": "archive",
  "url": "https://example.com/my-plugin-1.0.0.zip",
  "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "rootDir": "my-plugin-1.0.0"
}
```

Behavior:

- **sha256 present**: downloaded bytes verified with a constant-time compare;
  mismatch → throw, archive is not extracted.
- **sha256 absent** (default, fail-closed): the install throws with
  "integrity pinning required by default". Unpinned archives are refused.
- **`FUSION_CODE_PLUGIN_SHA256_LENIENT=1`**: opt back into the legacy
  fail-open behavior (missing sha256 skips verification with a debug log).
  Intended only for trusted internal registries during migration; do not set
  it in CI or hardened environments.

sha256 must be lowercase hex, exactly 64 chars.

## Commit-SHA locking (git sources)

For `git` / `github` install sources, pin a specific commit SHA so the same
source always resolves to the same bytes:

```json
{
  "source": "github",
  "repo": "you/my-plugin",
  "sha": "a1b2c3d4e5f67890123456789abcdef012345678"
}
```

The loader clones with `--no-checkout` + `fetch --depth 1 origin <sha>` +
`checkout <sha>` — a pinned, shallow, reproducible checkout. `sha` is optional;
omit it to track the default branch (less reproducible).

## Local testing

```bash
# 1. Validate the manifest
fusion-code plugin validate ./my-plugin

# 2. Install from the local directory
fusion-code plugin install ./my-plugin

# 3. Load + exercise in a session
fusion-code
/plugins        # confirm it appears + is enabled
```

`validate` catches: name not kebab-case, missing version, unrecognized
marketplace-only fields, path-traversal in referenced files, and
`schemaVersion === 0` (warns, nudges you to pin).

## Submitting to the registry

The official registry (`dahai80/fusion-plugins-ecosystem`) is a
`registry/registry.json` index of curated plugins. Each entry mirrors the
install source + metadata:

```json
{
  "schemaVersion": 0,
  "plugins": [
    {
      "name": "my-plugin",
      "version": "1.0.0",
      "description": "Does useful thing X",
      "source": {
        "type": "git-subdir",
        "url": "dahai80/fusion-plugins-ecosystem",
        "path": "registry/plugins/my-plugin",
        "sha": "a1b2c3d4e5f67890123456789abcdef012345678"
      }
    }
  ]
}
```

Users discover and install it via:

```bash
fusion-code plugins discover [query]      # list / filter registry entries
fusion-code plugins preview my-plugin     # metadata + pin, no installation
fusion-code plugins install my-plugin --registry [--scope=user|project|local]
```

Inside a session, the same flows exist as `/plugins discover`,
`/plugins preview <name>`, and `/plugins install <name>`.

### Immutable pins are mandatory at install time

Explicit registry installs validate the source before anything is
downloaded. `git`, `github`, and `git-subdir` sources require `sha` to be a
full 40-character lowercase commit SHA; `archive` sources require their own
`source.sha256` (64-character lowercase hex) — a top-level registry
`sha256` is never accepted as a substitute. Unpinned or under-pinned
entries are refused with exit code 1 and nothing is installed.

Discovery remains best-effort: when the registry is unreachable, `discover`
falls back to a stale cached copy (or an empty list offline via
`FUSION_OFFLINE=1`), but explicit `install`/`preview` fail visibly instead
of installing from unverified data. Valid cached registry data is reused
for installs when the remote fetch fails.

### Trust boundary

Registry entries declare commands, agents, and MCP servers, but those
declarations are untrusted hints — preview labels them as such. The
downloaded manifest is validated when the plugin is loaded in a fresh
process. The pins above guarantee byte integrity (what you install is what
the registry author pinned); they are not publisher signatures — any
committer to the registry repo can re-pin a plugin to new bytes. Review the
pinned source in `preview` before installing plugins you do not control.
