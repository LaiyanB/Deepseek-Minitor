# AGENTS.md

DeepSeek API usage monitor — Windows desktop tray app built with Electron + TypeScript.

## Commands

```
npm run build      # tsc then copy-renderer.cjs (both steps required)
npm test           # vitest run (single pass)
npm run test:watch # vitest watch mode
npm run smoke      # build + electron --smoke-test (headless CI, exits cleanly)
npm run start / dev # build + electron . (launches app; dev is an alias)
```

No lint, typecheck, or formatter commands exist — `tsc` is the only static check.

## Build quirk

Build is **two-phase**: `tsc` compiles TS → JS into `dist/`, then `scripts/copy-renderer.cjs` copies `src/renderer/` (HTML/CSS/JS, not TypeScript) verbatim into `dist/src/renderer/`. Missing either step = broken app. Renderer files are plain JS — they are not compiled by tsc.

## Module system

CommonJS (`"type": "commonjs"` in package.json). No ESM imports in source. `rootDir` is `"."` so test imports use `"../src/…"` prefix.

## Conventions

- Explicit vitest imports: `import { describe, expect, it } from "vitest"` (despite `globals: true`)
- Node builtins as `"node:*"`: `import { readFile } from "node:fs/promises"`
- Type-only imports: `import type { Foo } from "./bar"`
- Named exports only — no default exports
- `camelCase` vars/functions, `PascalCase` interfaces/types, lowercase-dash filenames
- No comments unless necessary

## Architecture

- `src/main/main.ts` — Electron entrypoint (`dist/src/main/main.js` after build)
- `src/main/core/` — config store, usage store, pricing, monitor stats, startup, window lock, error logging (`log.ts`), automatic port selection (`port-picker.ts`), connectivity diagnostics (`diagnostics.ts`)
- `tests/` — `*.test.ts` files, one per module, run via vitest
- `src/main/proxy/proxy-server.ts` — HTTP proxy that intercepts DeepSeek API calls
- `src/main/preload.ts` — context bridge exposing IPC to renderer
- `src/renderer/` — plain HTML/JS/CSS (index.html + monitor.html + their scripts/styles)

## Smoke test mode

`process.argv.includes("--smoke-test")` guards startup. In smoke mode: proxy port set to 0, notifications disabled, auto-start proxy enabled, then app exits after proxy cycle. Use `npm run smoke` for headless verification.

## Windows-first

App targets Windows 10/11 — README documents `.lnk` shortcuts and tray behavior. The proxy server, config paths, and startup logic may assume Windows conventions; contributions for other platforms welcome.

## Port auto-fix

When the configured proxy port is busy, `tryPickPort()` in `src/main/core/port-picker.ts` probes the next 10 ports, then falls back to an OS-assigned port. The actual port is saved back to settings and a human-readable message is shown via `proxyError`. All start paths (auto-start, tray menu, IPC, settings-save restart) share this same logic.

## Diagnostics

`src/main/core/diagnostics.ts` provides `runDiagnostics(baseUrl, apiKey)` that runs 6 sequential checks: URL format, DNS resolution, TCP connection, TLS certificate, HTTP response, and API Key validity. Results show which step failed and why, surfaced in the dashboard via a "诊断" button. The function stops at the first failure so the user sees the root cause.
