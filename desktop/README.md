---
doc_id: fusion-code/desktop-readme
product: fusion-code
class: app
entry: developer
doc_type: readme
title: { zh: "fusion-code 桌面壳", en: "fusion-code-desktop" }
audience: engineer
status: draft
version: 0.8.111
updated: 2026-12-29
owner: "@dahai"
source_of_truth:
  - desktop/README.md
---

# fusion-code-desktop

Native macOS shell (Tauri v2) over the local fusion-code web workbench.

The window loads `http://127.0.0.1:11482/?desktop=1#/sessions` — the
`?desktop=1` param enables the macOS design layer in the web app
(`web/src/macos.css` + `web/src/components/AppShell.tsx`).

## Prerequisites

- Rust toolchain (for the Tauri shell)
- fusion-code web server running on 11482:
  `cd web && ./start.sh` (or override with `FUSION_CODE_WEB_URL`)

## Develop

```bash
cd desktop/src-tauri
cargo run            # debug build, opens the window
```

## Bundle

```bash
cd desktop/src-tauri
cargo tauri build    # or: cargo build --release && bundle via tauri CLI
```

Output: `.app` + `.dmg` (see `tauri.conf.json` `bundle.targets`).

## Config

- `FUSION_CODE_WEB_URL` — override workbench URL (default
  `http://127.0.0.1:11482`).
- Window chrome: overlay traffic lights, hidden title
  (`tauri.conf.json` → `app.windows`).

## Roadmap (desktop-v2)

- Dock badge for pending approvals
- Native notifications on permission waits (tauri-plugin-notification is
  declared, wiring pending)
- Tray icon (tauri `tray-icon` feature already enabled)
