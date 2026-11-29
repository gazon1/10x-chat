# The inventory of the Playwright/CloakBrowser consumers

The inventory that [#52](https://github.com/gazon1/10x-chat/issues/52) asks for
before any legacy browser code is deleted: every consumer of the browser
runtime, the decision per provider (migrate to a backend or retain the
browser), and the reason of every decision.

Read the source, not this document, when the two disagree — the code is the
truth.

## The state of the migration

| Provider   | Backend of today                      | Decision | Reason |
| ---------- | ------------------------------------- | -------- | ------ |
| chatgpt    | `chatgpt-use` ([docs/chatgpt-use-backend.md](chatgpt-use-backend.md)) | **the backend serves the plain chat; the browser is retained for the rest** | `chat --provider chatgpt` runs through the backend (`plainChatBackend` in `src/backend/registry.ts`). The browser provider is still the only path for `image`, `research`, `login`, `history`, and a `chat` run that asks for the browser (`--headed`, `--headless`, `--profile`, `--isolated-profile`, `--save-images`). The cost is the conversation reuse of the plain chat: the CLI cannot continue one, so [docs/capability-matrix.md](capability-matrix.md) records `conversationReuse: no` and the run says so.

The other chat providers were removed from the supported set: there is no
backend for them and no browser consumer left to keep.

## The consumers of the browser runtime

Every module of `src/browser/` has a consumer that a supported feature needs.
`server.ts` is the only exception: it is not imported, it is spawned by
`daemon.ts` as a detached process.

| Module                  | Consumers                                                                 | Decision |
| ----------------------- | ------------------------------------------------------------------------- | -------- |
| `engine.ts`             | `manager.ts`, `rpc-service.ts`, `server.ts`                               | keep |
| `manager.ts`            | `browser/index.ts` → `delegate`, `history`, `login`, `image`, `research`, and `chat` with a browser flag (`--headed`/`--headless`/`--profile`/`--isolated-profile`/`--save-images`) | keep |
| `daemon.ts`             | `manager.ts`, `cli/daemon.ts`, `bin/cli.ts` (stop on exit)                | keep |
| `server.ts`             | spawned by `daemon.ts` (HTTP RPC: `/rpc`, `/health`, `/switch`, `/stop`)  | keep |
| `rpc-service.ts`        | `server.ts`                                                               | keep |
| `switch-gate.ts`        | `rpc-service.ts`, `server.ts`                                             | keep |
| `operation-timeout.ts`  | `daemon.ts`, `rpc-service.ts`                                             | keep |
| `process.ts`            | `daemon.ts`, `manager.ts`, `server.ts`                                     | keep |
| `lock.ts`               | `daemon.ts`, `manager.ts`                                                 | keep |
| `state.ts`              | `daemon.ts`, `manager.ts`, `core/failures.ts`                             | keep |
| `stealth.ts`            | `manager.ts`, `rpc-service.ts`, `server.ts`                                | keep |
| `mode.ts`               | the orchestrators, `login`, `history`, `delegate`                         | keep |
| `diagnostics.ts`        | the orchestrators, `manager.ts`, `rpc-service.ts`                          | keep |
| `page-utils.ts`         | `providers/chatgpt.ts`, `core/research-orchestrator.ts`                    | keep |
| `proxy.ts`              | the browser, the config file, the daemon                                 | keep |

## The commands that need the browser

| Command             | Browser | Providers |
| ------------------- | ------- | --------- |
| `chat`              | only with a browser flag (`--headed`/`--headless`/`--profile`/`--isolated-profile`/`--save-images`); the default run of `chatgpt` uses the backend | chatgpt |
| `delegate`          | yes     | chatgpt |
| `history`           | yes     | chatgpt |
| `login`             | yes (persistent context) | chatgpt |
| `image`             | yes     | chatgpt |
| `research`          | yes     | chatgpt |
| `daemon status/stop`| yes (the daemon of the browser) | — |
| `review`            | **no**  | — (a backend of the contract answers) |
| `status`, `session` | no      | — (the session files) |
| `config`, `secrets`, `skill`, `migrate` | no | — |

The skill of the repository (`skills/10x-chat/scripts/chatgpt-files.mjs`) drives
CloakBrowser itself: it is a consumer too, and it stays as long as the skill
documents it.

## What was removed

Only code with no caller at all — no capability of the CLI changed.

| Removed                       | Where                     | Why |
| ----------------------------- | ------------------------- | --- |
| `redactPath()`                | `src/browser/diagnostics.ts` | No caller; `redactText()` does the same replacement inline |
| `isEngineLoaded()` and `_loaded` | `src/browser/engine.ts`  | No caller |
| `clientBoundMs()`             | `src/browser/operation-timeout.ts` | No caller; `timeoutPlan()` computes the same bound |
| the `stopDaemon` re-export    | `src/browser/index.ts`    | No caller imports it from there (`bin/cli.ts` imports it from `browser/daemon.ts`) |
| `scripts/debug-chatgpt-img.ts` | `scripts/`               | A one-off debug script with no caller: it drove ChatGPT with a raw `playwright` browser, bypassing CloakBrowser and every fix of the app |

`playwright` stays a dependency: the types of the public API are the types of
Playwright (`Page`, `BrowserContext`), so the published `.d.ts` files need it.
`playwright-core` stays as the peer of CloakBrowser.

## What is not removed, and why

- **The providers of the browser path** (`src/providers/*.ts`) — today only
  `chatgpt`, which the commands that need a page (`image`, `research`,
  `login`, `history`) and a `chat` run with a browser flag use.
- **The browser runtime** (`src/browser/`) — every module has a consumer
  (the table above).
- **The shared helpers** `src/providers/submit.ts` (`clickSendButton`,
  `submitPromptToComposer`) and `src/core/polling.ts` (`pollUntilStable`) —
  the browser providers of the remaining workflows use them.
- **The user data** — `~/.10x-chat/profiles/` and `~/.10x-chat/sessions/` are
  never migrated or deleted by this cleanup.

## The verification

```bash
bun run typecheck   # no caller of a removed symbol
bun run lint
bun run knip        # no unused file left in the browser runtime
bun run test
bun run test:e2e
bun run build
```
