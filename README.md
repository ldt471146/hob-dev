<div align="center">

<img src="web/public/icons/icon-192.png" width="92" alt="Hob icon" style="border-radius: 22px;" />

# Hob

**A self-hosted multi-agent personal assistant workspace — customized with Liquid Glass UI, interactive Jelly Pet avatars, local Markdown memory, and a native macOS & Windows desktop app.**

[![Upstream](https://img.shields.io/badge/based%20on-FFatTiger%2Fhob%20v1.20-111827?style=flat-square)](https://github.com/FFatTiger/hob)
[![Node.js](https://img.shields.io/badge/node-%E2%89%A5%2022-16a34a?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![Desktop](https://img.shields.io/badge/Desktop-macOS%20%26%20Windows-0071e3?style=flat-square)](#desktop-app-macos--windows)
[![License](https://img.shields.io/badge/license-MIT-2563eb?style=flat-square)](LICENSE)

[简体中文](README.zh-CN.md) · [Highlights](#whats-different-in-this-edition) · [Showcase](#interface-showcase) · [Quick Start](#quick-start) · [Desktop App](#desktop-app-macos--windows) · [Credits](#upstream--credits)

</div>

> **Upstream Notice**: This repository is a personal customized edition forked from and built on top of **[FFatTiger/hob](https://github.com/FFatTiger/hob)** (synced with `v1.20.0`). Core agent runtime, job orchestration, group topics, rules, skills, and plugin architecture come from upstream Hob; this fork adds a redesigned Liquid Glass interface, an interactive Jelly Pet avatar system, local memory & rewind workflows, enhanced multi-bot management, and a cross-platform macOS / Windows desktop app with lightweight hot-runtime updates.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/en/dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/en/assistant.png" />
    <img src="docs/screenshots/en/assistant.png" alt="Hob Liquid Glass workspace with interactive Jelly Pet avatars, live job cards, and delegation tracking" width="100%" />
  </picture>
</p>

---

## What's Different in This Edition

| Area | Highlights |
| --- | --- |
| **Liquid Glass UI v4** | Frosted translucent sidebars, two-row floating composer island, refined light & dark themes, resizable side panels, drag-to-pin / drag-to-unpin assistants, and a global `⌘K` / `Ctrl+K` command palette. |
| **Interactive Jelly Pet Avatars** | Replaces legacy pixel sprites with **20 morphing 48-point vector silhouettes × 11 high-saturation palettes + custom `#rrggbb` HEX colors**. Driven by a shared 60fps damped-spring physics engine with eye tracking, mood expressions, blinking, poking, dragging, and 6 interactive actions. |
| **Cross-Platform Desktop App & Hot Updates** | Built-in Electron desktop wrapper (`electron/`) for **macOS arm64** and **Windows x64**, featuring a native window, tray icon, auto-managed local backend, onboarding, and a **~2.9MB lightweight hot-runtime updater** with SHA-256 verification and full-bundle fallback. |
| **Local Memory & Rewind** | First-class local Markdown memory inspector (`MEMORY.md`) requiring zero external services, plus conversation rewind with automatic backups and away digests. |
| **Smarter Multi-Bot Control** | Assistants can change avatars via `set_avatar` in both DMs and group chats (supporting shape/color IDs, HEX, and Chinese/English aliases), inspect avatars in `show_assistant`, tune per-assistant thinking levels in `update_assistant`, and collaborate via shared group Markdown whiteboards (`write_artifact` / `read_artifact`) and ordered member turns (`call_members`). |
| **Power-User Ergonomics** | Inline model picker toggle in the composer, one-click batch provider connectivity check, manual assistant creation dialog, and full Markdown conversation export. |

---

## Interface Showcase

### Jelly Pet Avatar Studio
Pick from 20 morphing shapes, 11 curated colors, or any custom HEX color — and preview bounce, shake, peek, pinch, squish, and celebrate physics right in the panel. You can also ask any assistant directly in chat to change its shape or color.

![Jelly Pet avatar picker with 20 shapes, 11 colors, custom HEX picker, and 6 interactive actions](docs/screenshots/en/pet-picker.png)

### Team Collaboration & Group Topics
Put specialized assistants into a group with `owner`, `auto`, or `all` reply routing. Open focused topics for multi-step work, track progress with live to-do bars and member job cards, and co-edit shared Markdown whiteboards in the side panel.

![Group topic collaboration with to-do progress and member job cards](docs/screenshots/en/chat.png)

### Structured Interactive Cards
Assistants and plugins render tables, collapsible sections, and combined choice + fill-in forms directly inside the chat stream so decisions happen in one click.

![Interactive cards with structured tables and combined question forms](docs/screenshots/en/cards.png)

### Light & Dark Mode

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/en/assistant.png" alt="Light mode" /></td>
    <td width="50%"><img src="docs/screenshots/en/dark.png" alt="Dark mode" /></td>
  </tr>
  <tr>
    <td align="center"><sub>Light — Liquid Glass</sub></td>
    <td align="center"><sub>Dark — Liquid Glass</sub></td>
  </tr>
</table>

---

## Core Capabilities (from Upstream Hob)

- **Background Jobs & Live Transcripts**: Assistants handle quick requests inline and delegate longer tasks to background jobs with live progress, mid-run steering (`reply_job`), dependency chains (`after`), and stop controls.
- **Rules & Approvals**: Global and per-assistant rules define what requires confirmation; approving an action can save a rule so you are not asked twice.
- **Delegation & Handback**: Assistants delegate domain-specific tasks to each other (`message_assistant`) or hand cross-cutting work back to the primary assistant (`hand_back`), tracking status automatically.
- **Skills & Smart Schedules**: Proven workflows are saved as versioned skills; schedules can run lightweight check scripts and only wake an assistant when something changes.
- **Plugins, Knowledge & Search**: Supports MCP tool plugins, OpenCode-compatible provider plugins, local/hybrid knowledge bases (including PDFs), web search, image generation, local password vault, optional cloud desktop browser, and project directory binding (`AGENTS.md`).

---

## Quick Start

Requires **Node.js 22+** and at least one model provider API key (or a local Claude Code subscription / provider plugin).

```bash
git clone https://github.com/Usernames686/hob.git
cd hob
npm install
```

### Run in Development (Browser)

Start the backend (port `30148`) and Vite frontend with HMR (port `5173`):

```bash
# Terminal 1 — API server with auto-reload
HOB_PASSWORD='choose-a-password' npm run dev:server

# Terminal 2 — Vite frontend dev server
npm run dev:web
```

Open <http://localhost:5173>, sign in, then configure your API key under **Settings → Providers** and select chat/job models under **Settings → Models**.

> **UI Preview Without a Backend**: Visit `http://localhost:5173/?mock=1` to explore the interface against the built-in in-browser mock backend (no API keys or server needed).

### Run from Built Source

```bash
npm run build
HOB_PASSWORD='choose-a-password' npm start
```

Open <http://127.0.0.1:30148>. `HOB_PASSWORD` is only needed on the first run; it is stored hashed in `HOB_HOME` (`~/.hob` by default).

### Run with Docker (One Command)

No Node install and no clone — run the published image:

```bash
mkdir hob && cd hob
curl -fsSLO https://raw.githubusercontent.com/ldt471146/hob-dev/feature/avatar-upload/compose.yaml
echo 'HOB_PASSWORD=choose-a-password' > .env
docker compose pull && docker compose up -d
```

Open <http://127.0.0.1:30148>. Update with the same `docker compose pull && docker compose up -d`; all data lives in the `hob-data` volume. Backup, mounting project folders, password reset and the release flow are in [DEPLOY-DOCKER.md](DEPLOY-DOCKER.md).

### Desktop App (macOS & Windows)

```bash
npm --prefix electron install

# Launch local Electron desktop window against current source
npm run desktop:dev

# Package macOS arm64 (.app / .dmg / .zip / runtime hot-update zip)
npm run desktop:build

# Package Windows x64 (NSIS installer / runtime hot-update zip)
npm run build && npm --prefix electron run build:win
```

---

## Configuration & Data Layout

All runtime data lives inside `HOB_HOME` (`~/.hob` by default), cleanly separated into `system/`, `assistants/<id>/`, `groups/`, `knowledge/`, `skills/`, `plugins/`, `cache/`, and `archive/`.

| Variable | Default | Description |
| --- | --- | --- |
| `HOB_HOME` | `~/.hob` | Root data directory |
| `HOB_PORT` | `30148` | Backend HTTP / WebSocket port |
| `HOB_HOST` | `127.0.0.1` | Bind address |
| `HOB_PASSWORD` | — | Initial sign-in password (first launch only) |
| `HOB_TRUST_PROXY` | off | Only set when Hob sits behind a reverse proxy: trust `X-Forwarded-For`/`X-Real-IP`/`X-Forwarded-Host` (the **last** hop). Off by default — the socket peer address is used and client-supplied proxy headers are ignored. |
| `HOB_WEB_PORT` | `5173` | Vite dev server port |
| `HOB_DESKTOP_URL` / `HOB_DESKTOP_TOKEN` | — | Optional cloud desktop connection |

### Useful Commands

```bash
npm test            # Run Vitest unit & integration suite
npm run typecheck   # Strict TypeScript check
node scripts/make-icons.mjs   # Regenerate web/PWA icons from vector source
```

---

## Upstream & Credits

- **Upstream Project**: Built upon **[FFatTiger/hob](https://github.com/FFatTiger/hob)** (MIT License). Huge thanks to the upstream authors and contributors for designing Hob's multi-agent architecture, job runner, and plugin ecosystem.
- **Jelly Pet Avatar Engine**: Adapted from **[zhulin025/LaoA-GrokBot](https://github.com/zhulin025/LaoA-GrokBot)** (MIT License).
- **Agent SDK & Core Stack**: Powered by [pi](https://github.com/earendil-works/pi), Node.js 22, TypeScript, Hono, Vite, React 19, and Electron.

## License

[MIT](LICENSE). Bundled third-party components retain their respective licenses (noVNC under MPL-2.0, Playwright under Apache-2.0).
