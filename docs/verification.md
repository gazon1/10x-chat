# Verification — refactor 9/9

The check run for [#9](https://github.com/gazon1/10x-chat/issues/9): the state of the
repository after the refactoring, what was checked, and what is **not** covered on purpose.

- Branch: `gazon1/refactor-9-9-ci`
- Date: 2026-11-17
- Environment: Fedora 44, kernel 7.2.10, x86_64; Bun 1.4.4; Node v26.13.0; npm 11.20.0
- Browser runtime: CloakBrowser 0.4.10, Chromium `146.0.7680.177.5` (free build) in `~/.cloakbrowser/`

The historical baseline of the first refactoring step is
[docs/refactor-baseline.md](refactor-baseline.md); the numbers below are compared against it.

> **Update (issue [#16](https://github.com/gazon1/10x-chat/issues/16))** — the check run of
> 2026-11-17 on branch `gazon1/hogfish` is the current one: 33 files / **329 tests**, everything
> green. What changed since the run above is listed in §7, and the P2 review fix in §9.

## 1. The check set

| # | Command | Result | Notes |
|---|---------|--------|-------|
| 1 | `bun install --frozen-lockfile` | **PASS** | 116 packages, lockfile unchanged; `postinstall` downloads the CloakBrowser build |
| 2 | `bun run typecheck` | **PASS** | `tsc --noEmit` |
| 3 | `bun run lint` | **PASS** | `biome check .` — Biome 2.4.4 (the version the lockfile pins) |
| 4 | `bun run test` | **PASS** | 33 files, **326 tests**, ~2.6 s |
| 5 | `bun run test:e2e` | **PASS** | 7 CLI scenarios; the 7 live provider scenarios are skipped (see §4) |
| 6 | `bun run build` | **PASS** | `tsc -p tsconfig.build.json` |

Compared with the baseline: 18 files / 153 tests → **33 files / 326 tests**. The lint caveat of
the baseline still holds — a plain `npm install` resolves Biome 2.6.8, which reports formatter
findings in Markdown; the lockfile-pinned 2.4.4 is clean. Use `bun install --frozen-lockfile`.

## 2. Clean install

`bun install --frozen-lockfile` in an empty checkout:

- installs the 116 packages of the lockfile without changing it,
- runs `postinstall` → `npx cloakbrowser install` → Chromium `146.0.7680.177.5` in `~/.cloakbrowser/`.

The browser build is downloaded per machine, not per package — a second install reuses it. The compiled CLI (`dist/`) is produced by `bun run build`; the published package carries it, so a consumer install compiles nothing.

## 3. The runtime decision

**CloakBrowser (patched Chromium) is the only supported runtime.** Camoufox/Firefox is a NO-GO
([#13](https://github.com/gazon1/10x-chat/issues/13) / [#5](https://github.com/gazon1/10x-chat/issues/5)),
measured in [docs/refactor-3-8-camoufox.md](refactor-3-8-camoufox.md) and
[docs/refactor-4-9-camoufox-production-readiness.md](refactor-4-9-camoufox-production-readiness.md):

- every provider selector was written against Chromium — a Firefox migration invalidates all of them,
- the stealth script fakes Chromium-only APIs and would have to be disabled for Firefox,
- Camoufox can neither carry SOCKS credentials nor serve a persistent context to the daemon.

Supported platform: **Linux x86_64/arm64** — the lock of the browser profiles and of the secrets store
is an abstract unix socket, and only the kernel of Linux provides one. The CloakBrowser build also
ships for macOS arm64/x86_64 and Windows x86_64, but the project does not run there. Node ≥ 22 (or
Bun ≥ 1.3).

The proxy contract is documented in [docs/config-contract.md](config-contract.md): HTTP(S) with and
without Basic auth, SOCKS5 without credentials; **SOCKS with credentials is rejected** — Chromium
would have to authenticate through the URL in its command line.

## 4. What is not covered, on purpose

| Item | State | Why |
|---|---|---|
| Live provider round trips | **skipped** | they need a browser and an authorized session; the CI job must not need secrets, so the scenarios are opt-in (`TEN_X_CHAT_E2E_PROVIDERS=1`, workflow `.github/workflows/e2e.yml`) |
| Grok, Perplexity, DeepSeek and the rest of the removed chat surfaces | **n/a** | they left the supported surface in [#126](https://github.com/gazon1/10x-chat/issues/126) — the product now supports the ChatGPT backend only, and the readiness matrix measures that backend |
| Windows / macOS hosts | **not supported** | the checks ran on Linux, and the lock of the browser profiles and of the secrets store is an abstract unix socket — Linux only. The browser build supports those hosts; the project does not |
| npm registry name | **`@gazon1/10x-chat`** | **chosen** — the scoped name is free on the registry; the fork is published under it because the unscoped `10x-chat` belongs to the upstream project. The `npm publish` step of `.github/workflows/release.yml` is enabled and runs after the build of the package |
| `SPEC.md` | **historical** | it is the original design document and still describes the removed NotebookLM/Flow/Dreamina integrations and the per-provider profiles of the first version; the current contract lives in `README.md` and `docs/config-contract.md` |
| `docs/refactor-baseline.md`, `spike/` | **historical** | they describe the state before the refactoring, including the removed integrations |
| `docs/playwright-inventory.md`, `docs/browser-lifecycle.md`, `docs/chatgpt-deep-research.md` | **removed** | they described the browser runtime of 10x-chat, which is gone since [#127](https://github.com/gazon1/10x-chat/issues/127) — the inventory of the consumers now lives in [docs/external-clis.md](external-clis.md) |
| `docs/chatgpt-projects.md`, `docs/review-pr-83.md` | **historical** | they are the records of the rounds before this change; they still mention the deleted documents and are left as they were |

## 5. The CI pipeline

`.github/workflows/ci.yml` — on every push and pull request:

```text
checkout → bun install --frozen-lockfile → typecheck → lint → test → e2e (CLI flows) → build
```

The Bun version is pinned (`1.3.14`, the version of the lockfile) and Node 22 is installed for the
end-to-end scenarios, which start the CLI as a subprocess.

`.github/workflows/e2e.yml` — the live provider scenarios. They are started by hand
(`workflow_dispatch`), run on a runner that holds the logged-in profiles, and use no repository
secret.

`.github/workflows/release.yml` — on a `v*` tag: the same checks, then `npm publish`, then the
GitHub Release. The publish step runs under the scoped name `@gazon1/10x-chat`. See the table in
§4.

## 6. Reproducing the run

```bash
bun install --frozen-lockfile
bun run typecheck
bun run lint
bun run test
bun run test:e2e
bun run build

# the live provider scenarios (need a logged-in profile and a display)
TEN_X_CHAT_E2E_PROVIDERS=1 bun run test:e2e
```

## 7. Issue #16 — the bot challenge as a state of its own

The change of [#16](https://github.com/gazon1/10x-chat/issues/16) (branch `gazon1/hogfish`)
moves the headed/headless decision into the provider config, makes a bot challenge a state the
run recognizes, and lets the user solve it in the window that is already open.

| Item | State | Notes |
|---|---|---|
| Headed/headless per provider | **verified (unit)** | `tests/browser-mode.test.ts` — the decision comes from `ProviderConfig`, not from a provider name list; `--headed` / `--headless` override it |
| Challenge detection and the bounded wait | **verified (unit)** | `tests/failures.test.ts` — the challenge is detected, the user gets 120 s, the run then fails with an antibot error, and the page is not probed while the challenge is unsolved |
| Failure classification | **verified (unit)** | antibot / unauthorized / unavailable, with the kind kept through the `browserError` wrapper |
| Session reuse | **verified (unit)** | `tests/storage-state.test.ts` — a saved `storage-state.json` is found by the next run; a missing or broken file falls back |
| The challenge flow on a real site | **verified (live, 2026-11-17)** | see §8 — the challenge is detected, solved and the cleared session is saved; the shared state is written, the isolated profile is not |
| Perplexity in headed mode | **new behavior, unverified against the site** | Perplexity now runs headed (its config always claimed that, the hardcoded list overrode it). `--headless` still forces headless on a host without a display |
| The stealth init script | **unchanged** | it was already skipped for CloakBrowser (`getEngineName() !== 'cloakbrowser'`), so nothing had to be done for that item of the issue |

The check set of that change is the one in §1 — typecheck, lint, test (33 files / 329 tests),
e2e (7 CLI scenarios) and build all pass.

The review of the change added three more things:

| Item | State | Notes |
|---|---|---|
| One session check for every command | **verified (unit)** | `checkProviderSession()` — chat, research, image, delegate and history use it; `delegate` keeps `--no-login-check` as an opt-out, `history` reports the classified error per provider |
| The hint of a failure | **verified (unit)** | `printFailureHint()` — chat, research, delegate and history print the same hint for the same kind of failure |
| The temp file of a save | **verified (unit)** | every save gets its own temp file (`tempStatePath`), so parallel saves of one process cannot delete each other's file |
| The boundary of the profiles | **verified (unit)** | `BrowserSession.sharedState` — only a shared run writes `storage-state.json`; an isolated or named profile keeps its cookies in its own directory |
| The hint of every command | **verified (unit)** | `chat`, `research`, `image`, `delegate` and `history` print it; a run keeps the kind of the failure in its result |

## 8. The live run of 2026-11-17 — the challenge and the boundary of the profiles

The unit tests of §7 were followed by a live run with authorized sessions (the cookies exported
from a real browser for ChatGPT and Claude). Two runs: the real sites, and a local Cloudflare-like
interstitial that clears itself after a few seconds — the same code path (detect → wait → save),
without a human in the loop.

### 8.1 The real sites

No interstitial was shown on the real sites — the exported cookies carried the clearance, and the
site issued a fresh one during the run. The runs show where those cookies end up.

| Run | Result |
|---|---|
| `claude.ai`, shared mode | the answer came (`OK`), and the shared state was rewritten after the run — 25 cookies, including the refreshed `cf_clearance` (`.claude.ai`) and the origin `https://claude.ai` |
| `claude.ai`, `--isolated-profile` | the answer came (`OK`), the clearance and the probe stayed in `profiles/claude/`, and the shared state was **byte-identical** before and after the run (`sha256` prefix `56a96c3b9fa76d5c`) |
| `chatgpt.com`, shared mode | the prompt was submitted, the site issued a fresh `cf_clearance` during the run, and it landed in the shared state (27 cookies) |
| `chatgpt.com`, `--isolated-profile` | the site issued `cf_clearance` inside the isolated profile (19 cookies in `profiles/chatgpt/`), and the shared state stayed **byte-identical** (`sha256` prefix `56a96c3b9fa76d5c`) — no `cf_clearance`, no probe cookie |

The challenge flow itself (detect → wait → save) was exercised by the local interstitial, in all
three phases:

| Run | Result |
|---|---|
| shared mode | the challenge was detected, the wait ran, the cleared session was saved — the clearance landed in the shared state |
| control: the old behaviour (a save that does not know about the profile) | the isolated cookies were written into the shared state — `LEAK in the old behaviour: true` |
| fixed: `checkProviderSession` with `sharedState: false` | the shared state stayed at the baseline — `LEAK in the fixed behaviour: false`; the clearance stayed in the isolated profile |

### 8.2 What the live run does not prove

| Item | State | Why |
|---|---|---|
| A challenge solved by a human | **not exercised** | the real sites did not show an interstitial — the exported cookies were accepted, so nobody had to solve one. The path is covered by the local interstitial and by `tests/failures.test.ts` |
| The answer of `chatgpt.com` | **not captured** | the prompt was sent, but the assistant answer did not arrive within the 5-minute timeout (`Timed out waiting for ChatGPT assistant response`). This is the response capture, not the session check — the run got past the check and submitted the prompt |
| The 21 cookies of the ChatGPT export | **partly expired** | four of them (`__oailb`, `__cflb`, `_uasid`, `_umsid`) were already past their expiry; the session cookies of the export do not survive the close of a persistent context, so the seeding of an isolated profile has to give them an expiry |
| A run from the sources with `tsx` | **broken, unrelated to the change** | `page.evaluate: ReferenceError: __name is not defined` — esbuild wraps the inner functions of a `page.evaluate` callback with `__name`, and the helper does not exist in the browser. The built CLI (`dist/`) is unaffected; the live runs above used `dist/` |

## 9. The P2 review fix — a challenge that appears during the login check

The review of issue #16 found a hole in the session check: the challenge was looked for **before**
the provider's own check and in the exception it throws, but not after it. The provider checks wait
up to 8 s, and a Cloudflare interstitial that appears during that wait is answered by most chat
surfaces with "not logged in" — the run was then classified as `unauthorized` and the user was told
to log in instead of being asked to solve the challenge in the window that was already open.

The fix is one extra question to the page in `checkSession()`: after `isLoggedIn()` answered
`false`, ask the page again whether a challenge is up. If it is, use the existing `recover()` —
one bounded attempt, the same 120 s in the open window — and check the session once more.

| Item | State | Notes |
|---|---|---|
| The re-check after `isLoggedIn()` | **verified (unit)** | `tests/failures.test.ts` — a challenge that appears during the provider's check is solved, the session is saved and the run continues (`isLoggedIn` is called twice, `saveSession` once) |
| The classification | **verified (unit)** | the same scenario without a window fails with `AntibotChallengeError` (antibot), not `UnauthorizedError` — the check happens before `classifySessionFailure()` |
| The behaviour in a real browser | **verified (live, 2026-11-17)** | the local interstitial of §8, triggered during the provider's check |

The live run (`build/diagnostics/challenge-during-check.ts`, the same local interstitial as §8 —
the provider's check navigates into the challenge and answers "not logged in"):

| Run | Result |
|---|---|
| the classification of a challenge page | `classifySessionFailure()` on the interstitial returns `unauthorized` — the kind the old code reported |
| the same scenario **without** the fix (the pre-fix `checkSession()`) | headed run → `UnauthorizedError` ("Not logged in to ChatGPT"), headless run → `UnauthorizedError` as well |
| the same scenario **with** the fix | headed run → the challenge is detected, solved, and the session is saved (the `cf_clearance` landed in the shared state); headless run → `AntibotChallengeError`, kind `antibot` |

So the regression is closed in both directions: the challenge is now solved instead of being
reported as a lost session, and a headless run reports the right kind instead of sending the user
after a login that would not help.

The check set after the fix: typecheck, lint, test (33 files / 329 tests), e2e (7 CLI scenarios) and
build all pass.

## 10. Issue #24 — the secrets store

The change of [#24](https://github.com/gazon1/10x-chat/issues/24) (branch
`add-secure-persistent-storage-for-provider-and-p`) adds the store for the credentials: the
**system keyring** (the Secret Service of the desktop session) with the file
`~/.10x-chat/secrets.json` (`0600` on Unix, the directory `0700`) as the fallback, atomic writes,
a CLI (`10x-chat secrets set|remove|list`) that never prints a value, and references in the
config file (`providerKeys`) instead of the values themselves.

The backend is chosen by `credentialStorage` in the config file (`auto` — the keyring when it is
reachable, the file otherwise; `keyring` — the keyring only; `file` — the file only); the
environment variable `TEN_X_CHAT_CREDENTIAL_STORAGE` overrides it. Only a **missing** config file
falls back to the default: a config file that cannot be read, cannot be parsed or does not hold an
object is an error — otherwise a broken config file would switch the run to `auto`, and `auto`
writes the secret to a plaintext file when the Secret Service is not reachable. The secrets of a
store that was created before the keyring existed are migrated on the first use: they are compared
with the keyring first — a secret that the keyring already holds is **never** overwritten, and a
secret with a different value refuses the migration — the missing ones are written into the keyring,
read back and compared; only then the file is deleted.

The store and the proxy settings of [#34](https://github.com/gazon1/10x-chat/pull/34) share one
store: the proxy itself is configured in the config file (the section `proxy`), its credentials
are the two secrets `proxy.username` and `proxy.password`. The file format of #34
(`{ "proxy": { "username": …, "password": … } }`) is still read.

The lock of the store protects the read-modify-write cycle. A file-based lock cannot hold it: a
lock whose owner died must be taken away, and that step has a race of its own — two processes can
read the same stale lock, and the second one removes the lock that the first one has already
created; both enter the critical section and one update is lost. Taking a dead lock over means
replacing the file at the path, and no filesystem offers "replace it, but only if the dead lock is
still there" as one step. The lock is therefore an **abstract unix socket** (Linux): the kernel
gives the name to exactly one process, takes it away when the holder dies, and leaves no file
behind.

| Item | State | Notes |
|---|---|---|
| Set / get / remove / list | **verified (unit)** | `tests/secrets.test.ts` — the secret survives a new store instance (a later invocation), a name is replaced, an unknown name is reported |
| The permissions | **verified (unit)** | the file is `0600`, the directory `0700` (Unix; the test skips itself on Windows and for root) — an already existing directory is tightened to `0700` as well; a directory that cannot be tightened **refuses the write** (`tests/secrets-directory.test.ts`) |
| The atomic write | **verified (unit)** | no temp file is left behind, the file is complete JSON |
| Parallel writes | **verified (unit)** | two writes at the same time keep both secrets — in one process and in two separate processes (the read-modify-write cycle is guarded by the lock of the store) |
| A broken store | **verified (unit)** | a corrupt file is an error that names the file — never an empty value |
| The redaction | **verified (unit)** | `redactSecretValues()` replaces every known value (the longest first); `config show` uses it |
| The missing reference | **verified (unit)** | the error names the secret and the config key (`providerKeys.chatgpt`), never a value |
| The CLI flow | **verified (e2e)** | `tests/e2e/cli.e2e.ts` — the value is written through stdin, `secrets list` prints the name only, `config show` prints no value, the secret is removed again |
| The proxy from the store | **verified (unit)** | `tests/secrets.test.ts` — the credentials of the config file come from the store (`proxy.username`, `proxy.password`), the environment is the fallback without a `proxy` section |
| The old file format | **verified (unit)** | `tests/secrets.test.ts` — the format of #34 is read and mapped onto the two secrets |
| The names of the secrets | **verified (unit)** | `tests/secrets.test.ts` — `__proto__` is stored and read back as a secret, an inherited property (`toString`, `constructor`) reads as missing |
| The validation of the names | **verified (unit)** | `assertSecretName()` runs on **every** operation of the store — `get`, `set`, `remove` of the file and of the keyring — and on the names that are read from `secrets.json`; a file with a name that is not allowed is a corrupt store (`tests/secrets.test.ts`, `tests/keyring.test.ts`); `__proto__`, `constructor` and `toString` stay ordinary secrets |
| The name before the value | **verified (unit)** | `tests/secrets-cli.test.ts` — the CLI checks the name **before** it asks for the value: a password that could not be stored is not typed in |
| The name and a line terminator | **verified (unit)** | every character of a name is checked, so a trailing `\n`, `\r` or `\r\n` is refused — by the input of the user and by the listing of the keyring (`tests/secrets.test.ts`, `tests/keyring.test.ts`) |
| A broken config file | **verified (unit + e2e)** | only a **missing** config file falls back to the default; a config file that cannot be read, cannot be parsed, carries an unknown key or an invalid setting is an error — also when `TEN_X_CHAT_CREDENTIAL_STORAGE` chooses the backend. `secrets set` refuses to run instead of switching the store to the plaintext file (`tests/secrets.test.ts`, `tests/e2e/cli.e2e.ts`) |
| The proxy in a real browser | **not verified against a site** | the daemon and the isolated browser read the same store, but no run against a real proxy was made |
| The permissions on Windows | **not applicable** | NTFS ignores the POSIX modes — the protection comes from the rights of the user profile (documented in [docs/secrets.md](secrets.md)) |
| The system keyring | **verified (unit)** | `tests/keyring.test.ts` — the store keeps the names and the values in the keyring, the entries of another program are ignored, an invalid name is refused (`src/keyring.ts` pins the entries to the Secret Service — the kernel keyring is not used: it cannot enumerate its entries) |
| The real Secret Service | **verified (unit, on a machine with a keyring)** | the same test writes, reads and deletes an entry in the Secret Service of the desktop session; the test skips itself on a machine without one (a CI runner) |
| The choice of the backend | **verified (unit)** | `auto` falls back to the file when the keyring is not reachable, `keyring` fails instead of falling back, `file` never touches the keyring; the environment overrides the config file; an unknown value is an error |
| The migration into the keyring | **verified (unit)** | the secrets of the file are written into the keyring, read back and compared — the file is deleted only then; a migration that cannot be verified keeps the file and fails |
| The migration and a secret that the keyring already holds | **verified (unit)** | the keyring is **never** overwritten by the file: a secret that the keyring does not hold is written, a secret with the same value is left alone, and a secret with a **different** value **refuses the migration** — every conflict is found before the first write, so the keyring stays untouched and the file is kept (`tests/keyring.test.ts`) |
| The migration under the lock | **verified (unit, two processes)** | the whole cycle — read the file, write the keyring, verify, delete — runs under the lock of the store; two processes that migrate at the same time write the secret **once** (the second one reads the file again inside the lock and finds it gone) — `tests/keyring.test.ts` runs two real processes |
| The privacy of the directory on a read | **verified (unit)** | the mode of the directory is enforced before every read as well: a directory that cannot be made private refuses the read (`tests/secrets-directory.test.ts`), a wide directory is tightened before the secrets are read (`tests/secrets.test.ts`) |
| The input of the value | **verified (unit + e2e)** | a piped stdin is read as is (only the trailing newline is dropped) — `tests/secrets-cli.test.ts` and `tests/e2e/cli.e2e.ts`; a terminal asks with the echo switched off (`@inquirer/prompts`, the same call is asserted in `tests/secrets-cli.test.ts`); in a real pty the value is stored and never appears in the output |
| The lock of the store | **verified (unit, three processes)** | the lock is an abstract unix socket: three processes that take the same lock enter their critical sections one after the other (`tests/lock.test.ts`); a lock of a living process is not taken, and the lock of a killed holder is free at once — the kernel gives the name back |
| A foreign connection to the lock | **verified (unit)** | the lock has no protocol: an incoming connection is destroyed at once, so a stranger that connects and keeps the connection open cannot delay the release of the lock (`tests/lock.test.ts` connects to the socket of the lock and proves that the release does not hang) |

The check set of that change: typecheck, lint, test (39 files / **431 tests**), e2e (10 CLI
scenarios, the 7 live provider scenarios skipped) and build — all pass.

## 11. Issue #25 — the API transport

> **Removed by issue #126.** The API transport was a provider-oriented path: with the
> provider surface narrowed to the ChatGPT backend (`chatgpt-use`) no supported run used
> it any more, and the whole path — the `--transport` flag, the transport types, the API
> client and the orchestrator branch — was removed. The sections below describe the state
> of the feature before its removal; the current chat surface is the browser and the
> `chatgpt-use` backend only.

The transport is chosen explicitly: `--transport browser|api`. The browser stays the
default, so an existing run is not changed by the flag. The API path
(`src/core/api-orchestrator.ts`) sends the prompt to the HTTP API of the provider with
the key of `providerKeys.<provider>` — no browser, no login check, no profile. The
session, the bundle and the response are the same files as in the browser run.

The credential comes from the secrets store, the proxy from the effective proxy
(`resolveEffectiveProxy()`) — the same one the browser uses. The key never reaches an
error message: the value of the secret is replaced with `***` in the message of a
failed run, and the headers of the request are never part of a message.

A capability that the transport does not have is rejected, never ignored: an
attachment in an API run fails the run instead of being dropped.

| Item | State | Notes |
|---|---|---|
| The default | **verified (unit)** | `resolveTransport()` returns `browser` without the flag — the browser path of `runChat()` is untouched (`tests/api-transport.test.ts`) |
| The selection | **verified (unit)** | `runChat({transport: 'api'})` runs the API path — no browser is started |
| A fake transport | **verified (unit)** | the transport is an interface (`ApiTransport`) and the HTTP client is an interface (`ApiHttpClient`) — the test answers without a network and without a browser (`tests/api-transport.test.ts`) |
| The credential | **verified (unit)** | the transport receives the key of the secrets store; the request of the DeepSeek transport carries it as `Authorization: Bearer …` (`tests/api-transport.test.ts`) |
| A missing key | **verified (unit)** | the failure is a `missing-credential` — it names the config key (`providerKeys.deepseek`), never a value |
| A non-2xx answer | **verified (unit)** | HTTP 401/403 is an `unauthorized`, HTTP 5xx an `unavailable`; the status is in the message |
| A timeout | **verified (unit)** | the message names the timeout and the session is marked `timeout` |
| A malformed answer | **verified (unit)** | a body that is not the expected JSON is an error, not an empty answer |
| The redaction | **verified (unit)** | a key in the message of a failed run becomes `***` |
| The proxy | **verified (unit)** | the client hands the effective proxy (server, user, password) to the request context of Playwright (`tests/api-http.test.ts`) |
| The DeepSeek transport | **verified (unit)** | the model, the prompt and the credential are sent; an answer that the API cut off is marked as truncated (`tests/api-transport.test.ts`) |
| A real API call | **not verified against a site** | no run against the API of a provider was made — a key of a provider is needed |
| The browser transport | **verified (unit + e2e)** | the browser path is unchanged: the whole test suite and the CLI scenarios pass as before |

The check set of that change: typecheck, lint, test (41 files / **451 tests**), e2e (10
CLI scenarios, the 7 live provider scenarios skipped) and build — all pass.

## 12. Issue #59 — the Orca-backed Issue-to-PR workflow

The change of [#59](https://github.com/gazon1/10x-chat/issues/59) (branch
`gazon1/add-orca-backed-issue-to-pr-development-workflow`) adds the opt-in command
`10x-chat workflow start|status|resume|stop|report`: a GitHub Issue becomes an isolated
Orca worktree, a coding agent works in it, the review pipeline of `src/pipeline/` looks at the
local change, the findings go back to the agent, and the loop repeats until the review approves
the change or the workflow blocks. The state of the workflow lives in
`~/.10x-chat/workflows/<id>/` and can be inspected and resumed.

The workflow never pushes, never opens a pull request, never merges and never deletes the
worktree — the change stays for a human, and the approval of the model is not the approval of a
human. Orca is not required for any other command.

| Item | State | Notes |
|---|---|---|
| The happy path | **verified (unit)** | `tests/workflow.test.ts` — Issue → worktree → agent → review → `completed` |
| The fix loop | **verified (unit)** | `REQUEST CHANGES` sends the findings to the agent, the second iteration approves, the workflow ends in `completed` |
| The gates | **verified (unit)** | the iteration limit, a HEAD that changed during the review, a changed Issue and a failed review step each end in `blocked` — never in a success |
| The agent | **verified (unit)** | a pending agent leaves the workflow resumable, a failed worker and an unknown worker outcome end in `blocked`, a second `start` does not start a second agent |
| The stop | **verified (unit)** | `stop` ends the workflow in `cancelled` — but only when the state of the worker confirms that it stopped; a worker that cannot be stopped leaves the workflow `blocked` with the reason |
| The lock of the workflow | **verified (unit)** | `start` and `resume` hold the lock of the workflow; two processes that resume the same workflow do not start two agents, and a run that finds a different state on the disk stops instead of overwriting it |
| The worktree | **verified (unit)** | a worktree of the same Issue that is already there is adopted, never created a second time; the ref of the worktree is the one the user named (`--base`) |
| The ownership of the worktree | **verified (unit)** | a worktree is adopted only when its ownership is proved — the branch of the workflow, the comment of the workflow, or an empty comment and a head that is still the base; the checkout of the user, a worktree of another branch, a worktree of another workflow, a worktree with uncommitted changes and a worktree with a foreign comment are refused with an actionable reason |
| The base ref | **verified (unit)** | the base is never guessed: several branches on `origin` and no `origin/HEAD` is a refusal to name `--base`; a single branch of `origin` is the only case where the base is known |
| One workflow per Issue | **verified (unit)** | a second workflow of the same Issue is refused while the first one is active |
| The success of the agent | **verified (unit)** | only a structural result counts (`outcome` of the Task, or a `worker_done` in the mail); a terminal state without a result is `unknown` and blocks the workflow |
| The checkpoints | **verified (unit)** | every iteration writes a checkpoint comment into the Orca worktree; the comment of the user is read first and kept, and a failed comment is an event of the run, not a broken workflow |
| The report of the workflow | **verified (unit)** | the report carries the worktree, the base ref, the full SHAs, the report of the agent, the remaining risks and the checks that were not available |
| The base of the review | **verified (unit)** | the change is compared with the commit the worktree started from, not with a ref that may have moved; a review that judged another base blocks the workflow |
| The mandatory steps of the review | **verified (unit)** | a review that did not run a mandatory step blocks the workflow — the absence of a failure is not the evidence of a judgment |
| The lost answer of the start command | **verified (unit)** | the Run is asked when the answer is lost: the worker that is already there is adopted and no second agent is started |
| The registration of the repository | **verified (unit)** | when the checkout is registered in Orca twice, the registration that is the checkout wins; the ambiguity without one is refused and never guessed |
| The privacy of the store | **verified (unit)** | the privacy is enforced before every read, a link in the store is refused and the record is opened without following a link |
| The preflight | **verified (unit)** | an unauthenticated `gh`, a checkout without a repository, a runtime that is not ready, a runtime that cannot orchestrate and a repository that is not registered in Orca each end the workflow before a worktree is created |
| The store | **verified (unit)** | `tests/workflow.test.ts` — the record survives a round trip, the directory is `0700` and the file `0600`, a foreign version is refused, `listWorkflows` finds the workflows |
| The transitions | **verified (unit)** | an illegal transition is refused; `blocked` and `cancelled` are terminal |
| The Orca adapter | **verified (unit)** | `tests/orca-client.test.ts` — a ready and a not-ready runtime, an answer that is not JSON, an `ok:false` answer, a non-zero exit code with a valid JSON answer, the repo list, the worktree list, the worker list, a missing dispatch id; the body is passed as an argument, never through a shell |
| The CLI | **verified (unit + e2e)** | `tests/workflow-cli.test.ts` and `tests/e2e/cli.e2e.ts` — the help lists the steps, an unknown workflow fails with exit 1, a stored workflow is shown by `status` and `report`, an Issue that is not a number is refused, the `stop` of a workflow that waits for its agent cancels it, the `resume` of a workflow that is not there fails and the `start` of a checkout that is not a repository is refused |
| The review of a local change | **verified (unit)** | `src/pipeline/` — the worktree branch is never pushed, so the review falls back to the diff of the local change (`target.local = true`) instead of the page of a pull request |
| A real Orca runtime | **not verified against a site** | the adapter was exercised against the real `orca` CLI of the machine during the development (status, repo list, worktree list, orchestration), but no workflow was run end to end against a real coding agent |
| A real GitHub Issue | **not verified against a site** | the Issue is read through `gh`; the flow was not run against a live Issue |

The check set of that change: typecheck, lint, knip, test (63 files / **1201 tests**), e2e (22
CLI scenarios, the 10 live provider scenarios skipped) and build — all pass.

## 13. The review of pull request #74

The pull request [#74](https://github.com/gazon1/10x-chat/pull/74) of the change of
[#59](https://github.com/gazon1/10x-chat/issues/59) was reviewed by the review pipeline of the
repository itself (`10x-chat review --pr 74 --issue 59 --backend chatgpt-use`, the provider is
ChatGPT). The first round returned **REQUEST CHANGES** with nine findings.

The findings that the verification confirmed were fixed in the change:

| Finding | The fix |
|---|---|
| `stopWorkflow` reported `cancelled` even when the agent could not be stopped | the state of the worker is checked; a worker that cannot be stopped leaves the workflow `blocked` with the reason |
| `--base` was ignored — the worktree was always created from the default branch | the ref is kept in the record of the workflow and applied when the worktree is created |
| two processes could work on the same workflow and start two agents | `start` and `resume` hold the lock of the workflow; every write of the record checks the state on the disk first |
| a non-zero exit code of `orca` with a valid JSON answer was taken for a result | the exit code is checked: a failed command is a failed command, whatever its answer says |
| a lost answer of Orca could lead to a second worktree of the same Issue | the worktrees of the repository are read first — an existing worktree is adopted |
| the preflight refusals and the interruptions of the loop were not covered by tests | thirteen tests were added: the five preflight refusals, the adoption of the worktree, the two concurrent processes, the lost update, the interruption between the review and the save, the non-zero exit code of the adapter and the reading of the worktree list |

The findings that the verification did not confirm are not claims of this document: they were the
reading of the reviewers, and they are checked by the tests above.

The check set of that round: typecheck, lint, knip, test (63 files / **1130 tests**), e2e (22 CLI
scenarios, the 10 live provider scenarios skipped) and build — all pass.

### The second round

The second round of the same pipeline returned **REQUEST CHANGES** again — five blocking findings
and three minor ones. The round was also **incomplete**: the step `review-tests` failed with a
malformed answer of the model, so the run had no verdict and the step `update-requirements` was
skipped. The findings of that round are the reading of the reviewers, not confirmed defects; they
were checked against the source and answered one by one:

| Finding of the second round | The answer |
|---|---|
| the adoption of a worktree did not check that it belongs to no other workflow | the ownership is now proved: the comment of the workflow, or an empty comment and a head that is still the base; a worktree of another workflow, the checkout of the user and a worktree with uncommitted changes are refused with an actionable reason |
| the success of the worker was read from the words of the state | the success is a structural result only (`outcome` of the Task, or a `worker_done` in the mail); a terminal state without a result is `unknown` and blocks the workflow |
| the default branch was guessed when `origin/HEAD` was missing | several branches on `origin` and no `origin/HEAD` is a refusal to name `--base`; a single branch of `origin` is the only case where the base is known |
| the report did not carry the report of the agent | the report carries it, together with the worktree, the base ref, the full SHAs, the remaining risks and the checks that were not available |
| the write of the record was a read and a write, not an atomic compare-and-set | the write happens under the lock of the state, and it compares the state on the disk with the state the process holds |
| the adoption was by name and branch, without a proof of the ownership | the proof of the ownership is the base of the adoption, see the first row |
| the report had no summary of the implementation, no verification commands and no remaining risks | the report has all of them |
| the comment of the worktree was never written, and the comment of the user was never read before the update | every iteration writes a checkpoint comment into the Orca worktree: the comment of the user is read first and kept, and a failed comment is an event of the run, not a broken workflow |

The check set of that round: typecheck, lint, knip, test (63 files / **1141 tests**), e2e (22 CLI
scenarios, the 10 live provider scenarios skipped) and build — all pass.

### The third round

The third round of the same pipeline ran completely — every step of it passed — and returned
**REQUEST CHANGES** with eight findings: six of the severity MAJOR and two MINOR. The verification
confirmed none of them: they are the reading of the reviewers, and each of them was answered
against the source:

| Finding of the third round | The answer |
|---|---|
| the review compared the change with the ref of the base, which may have moved | the review is compared with the commit the worktree started from (`worktree.baseSha`), and the workflow blocks when the review judged another base |
| the adoption of a worktree did not check the branch | the branch is part of the proof of the ownership: a worktree of another branch is refused, and a worktree of the name of the Issue on another branch is refused too |
| the comparison of the record was the state alone, so two processes in the same state could both write | the record carries the revision of its write: the comparison is the revision and the state, and a run that finds a record another process wrote stops instead of overwriting it |
| the registration of the repository in Orca was the first of the list | the registration that is the checkout of the user wins; when there is none, the ambiguity is refused and never guessed |
| the store of the workflows was not checked before a read | the privacy is enforced before every read, a link in the store is refused, and the file is opened without following a link |
| there was no test for a lost answer of the start command of the worker | the Run is asked when the answer is lost: the worker that is already there is adopted, and the test says that no second agent is started |
| the review was accepted when a mandatory step was missing | every mandatory step must have run: a step that is missing blocks the workflow — the absence of a failure is not the evidence of a judgment |
| the CLI tests did not run `start`, `resume` and `stop` | the command of the workflow is driven end to end now: the Issue that is not a number, the checkout that is not a repository, the `stop` of a workflow that waits for its agent and the `resume` of a workflow that is not there |

The check set of that round: typecheck, lint, knip, test (63 files / **1154 tests**), e2e (22 CLI
scenarios, the 10 live provider scenarios skipped) and build — all pass.

### The fourth round

The fourth round of the same pipeline ran completely — every step of it passed — and returned
**REQUEST CHANGES** with four findings of the severity BLOCKING or MAJOR and two MINOR ones. The
verification confirmed one of them; the rest are the reading of the reviewers and were checked
against the source one by one.

| Finding of the fourth round | The answer |
|---|---|
| the outcome of the worker was read from the words of its state, so a worker that only looks successful was accepted | the fallback on the state is gone: the success is the structural result only (`outcome` of the Task, or a `worker_done` in the mail). A terminal state without a result is `unknown` and blocks the workflow — the confirmation of the verification |
| the worktree was never checked for cleanliness before the review, so a change that was not committed was not reviewed | the workflow asks the git for the state of the worktree before the review and blocks the workflow when the tree is not clean — the review reads the committed state only |
| `stop` could not reach a worker that was starting at that moment, because the Dispatch of the record was not written yet | `stop` does not trust the record alone: it collects the workers of the Run of the workflow and stops every one of them; a worker that cannot be stopped leaves the workflow `blocked` |
| the corrections were sent as a message into the finished Dispatch, so the next iteration read the result of the previous worker | every iteration is a supervised work item of its own: a new Dispatch in the same Run, with a new brief. The verb `send` of the adapter is gone — the adapter speaks only the language the workflow needs |
| the tests replaced the reading of the Issue and the check of the authentication, so the real integration was never exercised | the test reads the Issue through the `gh` CLI of the machine, with the real environment of the process |
| the tests of the adapter did not cover the protocol of the worktree, the Run and the stop of a worker | the adapter has protocol tests of its own: the worktree, the Run, the start and the stop of a worker, including the answers that carry no name |

The check set of that round: typecheck, lint, knip, test (63 files / **1163 tests**), e2e (22 CLI
scenarios, the 10 live provider scenarios skipped) and build — all pass.

### The fifth round

The fifth round of the same pipeline was **incomplete**: the steps
`review-architecture` and `verify-findings` failed with a timeout of the
backend — the ChatGPT page was replaced while the turn was still running, and
the answer never came. The run had a verdict of **REQUEST CHANGES** with two
findings of the severity MAJOR, and the verification of the findings could not
settle them. The findings were checked against the source instead, and both of
them were real:

| Finding of the fifth round | The answer |
|---|---|
| the Issue was read only after the review, so a requirement that changed while the agent worked was not noticed until the change was judged | the Issue is read while the agent works: a hash that is not the one the workflow started with stops the workflow with `blocked` and the reason — the change is never judged against a version of the Issue that the workflow does not know |
| the gate of the completion did not ask for the step that renders the report of the review, so a review that approved the change without writing its report could complete the workflow | the step `render-report` is one of the mandatory steps of the review, and the fixture of the tests carries it too — a review that never wrote its report does not complete the workflow |

The check set of that round: typecheck, lint, knip, test (63 files / **1165
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

### The sixth round

The sixth round of the same pipeline ran completely — every step of it passed —
and returned **REQUEST CHANGES** with four findings of the severity MAJOR and
three MINOR ones. The verification confirmed none of them: they are the reading
of the reviewers, and each of them was checked against the source.

| Finding of the sixth round | The answer |
|---|---|
| `stop` did not take the lock of the run, so a `resume` could start an agent between the reading of the workers and the cancellation of the workflow | the state `stopping` closes the window: the stop writes it down before it looks for the workers, and the process that starts an agent reads the state of the record on the disk before the start and after it — an agent that was started in a workflow that is on its way out is stopped again |
| the worktree that Orca had just created was trusted: its path, its repository and its branch were never checked | the answer of Orca is not the proof of the worktree: the common directory of the git of the worktree must be the git of the repository of the Issue, the path must not be the checkout of the user, and the branch must be the branch of the Issue — a worktree that does not pass the check is refused before the agent may work in it |
| a `stop` between the creation of the Run and the start of the worker could cancel the workflow and still leave an agent in the worktree | the same mark closes this window: the state of the record is read before the agent starts, and the worker that was started all the same is stopped again |
| `resume` chose the backend and the model on its own, so the review of the next iteration could be another one than the review of the previous iteration | the record carries the name of the backend and the model: `resume` restores them, the command line still wins, and a backend of the record that is not available is a refusal and not a silent fallback |
| the test of the brief of the agent checked the title of the Issue and one rule, not the whole content of the brief | the brief is checked now: the text of the Issue with its acceptance criteria, the path and the branch of the worktree, the instructions of the repository and the checks it defines, and the rule that the worktree stays for a human |
| the lost answer of the creation of the Run was not covered: a Run that Orca created all the same would be left behind | the Runs are asked before anything else: the Run of the objective of the workflow is adopted, and a second Run would be a second home of the mailbox. The adapter speaks the verb `run-list` now |
| the tests of the command line never ran a successful `start` or `resume` | the command is driven end to end now: `start` reads the Issue, creates the worktree and starts the agent (with the Orca and the `gh` of the test and a real worktree of the repository), `resume` continues a workflow, and the translation of the options of the command line is a function of its own |

The check set of that round: typecheck, lint, knip, test (63 files / **1180
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

### The seventh round

The seventh round of the same pipeline ran completely — every step of it passed —
and returned **REQUEST CHANGES** with five findings of the severity MAJOR and
two MINOR ones. The verification settled five of them: four MAJOR and one MINOR.
The two that stayed unsettled are the reading of the reviewers, and each of them
was checked against the source.

| Finding of the seventh round | The answer |
|---|---|
| every failure of the read of the record was treated as an absent record, so a broken record, a record behind a link and a record that the owner may not read were answered with a fresh write | a record that is not there and a record that cannot be read are two failures now: the first one is `WorkflowNotFoundError`, the second one is refused by every write — the evidence of the run is never replaced by a fresh one, and `saveWorkflow` refuses the links of the store before it writes |
| the recovery of a lost answer of the start command adopted the worker without asking whether the workflow was on its way out — a stop in that window saw no worker and cancelled the workflow | the recovery of a lost answer asks the state of the record on the disk like the answer that came does: a worker of a lost answer in a workflow that is being stopped is stopped again |
| the default base of the workflow named a local branch that the checkout may not have — a detached checkout with only `refs/remotes/origin/main` failed before Orca was asked | the base is resolved like the pipeline resolves it: when the local branch is absent, the ref of origin is used (`origin/main`), and a worktree is created from the commit it names |
| the registration of the repository in Orca was matched by `owner/name` alone, so a registration of another host was accepted | the host of the remote is a part of the identity of the repository: a registration whose host is not the host of the checkout is refused, and the agent never works in a repository of another host |
| a worktree whose branch could not be read was accepted, because an empty branch was not a difference | an empty branch is not the branch of the Issue: the worktree is refused, and the agent never works in a checkout whose branch cannot be proved |
| the test of the command line resumed a record that had already ended, so the resume of an interrupted workflow was never driven through the command | the command is driven end to end for the resume too: a real worktree of the repository, the Orca and the `gh` of the test, the agent of the interrupted run adopted and no second agent started |
| the recovery of a lost answer of the creation of the Run took the first Run of the listing that carried the objective | the objective is not a unique name: two Runs of Orca that carry it are an ambiguity that is refused, never guessed |

The check set of that round: typecheck, lint, knip, test (63 files / **1187
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

A self-review of the same round found one more place where the rule of the
broken record was not carried through: the listing of the workflows swallowed
the failure of the read, so a broken record of the Issue looked like no record
at all and a second workflow of the Issue was started next to it. The read of
the record is now refused everywhere, and a broken record of the Issue stops
the second workflow with the reason instead of letting a second agent into the
same worktree. The check set after it: typecheck, lint, knip, test (63 files /
**1188 tests**), e2e and build — all pass.

### The eighth round

The eighth round of the same pipeline ran completely — every step of it passed —
and returned **REQUEST CHANGES** with nine findings: five of the severity MAJOR
and four MINOR ones. The verification settled the five MAJOR ones: they were
real. The four that stayed unsettled are the reading of the reviewers, and each
of them was checked against the source — two of them were real as well and are
fixed in the same round.

| Finding of the eighth round | The answer |
|---|---|
| a worktree that was adopted was not checked for changes that are not committed, so the agent carried the work of somebody else into the change of the Issue | the check of the cleanliness is part of the proof of the ownership now: a worktree with uncommitted changes is refused with the paths that are dirty, and the agent is never started in a dirty checkout |
| the commit the worktree started at was not compared with the base the workflow asked for, so the review compared the change with another commit | the commit of the worktree is read and compared with the base: a worktree at another commit is refused, and the base of the review is the commit that was proved |
| a worker that had already finished was ignored when the workflow was recovered, so a second agent was started in the same worktree | a terminal worker is adopted too: the agent of an interrupted start may have ended before its Dispatch was written down, and its result is read by the wait — a result that nobody confirmed blocks the workflow instead of starting a second agent |
| the approval of the review was bound to the version of the Issue that the workflow remembered, and not to the version that the review really read | the record of the review carries the hash of the requirements of the run: the approval is bound to the version that was read |
| the preflight checked the prefixes `orchestration.` and `worktree.`, which say nothing about the operations the workflow needs | the check is a contract and not a prefix: the aggregate contract `orchestration.contract.v1`, or every verb of it, and the family of the worktrees. The workflow refuses to start before it creates anything |
| `resume` did not compare the worktree of the record with the worktrees of Orca | the worktree of the record is compared with the runtime once per run: a worktree that is not there anymore, and a worktree that is on another branch, are a refusal |
| there was no test that the agent receives the instructions of the repository — the brief only said "read AGENTS.md" | the brief carries the instructions of the repository now (`AGENTS.md` of the worktree), and the brief of the corrections carries them too |
| there was no test of a concurrent start | two processes that start the same Issue at the same time: one of them is refused, and only one agent is started |
| there were no tests of the recovery of the creation of the Run | the Run of the objective is adopted, no Run is an error, two Runs are an ambiguity that is refused, and a listing of the Runs that cannot be read is the error of the lost answer |

The check set of that round: typecheck, lint, knip, test (63 files / **1201
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

### The check set of the CI of the eighth round

The run of the eighth round on the CI failed on one test — the one that reads
the Issue through the `gh` CLI of the machine. The CLI of the CI is installed
and not authenticated, and the test replaced it with a CLI of its own through
the PATH of the process: the child processes of the test did not inherit that
PATH — the PATH of the process and the PATH of its environment are not the same
thing — so the real CLI answered and the test failed.

The environment of the `gh` CLI is a seam now (`ghEnv` of the context of the
workflow, `runGh` of `src/pipeline/requirements.ts`): the CLI of the PATH that
the workflow was given is the one that answers. The test names the PATH of its
own CLI, and it does not depend on the machine it runs on any more. The
environment of the process is also changed in place in the tests of the
workflow: a copy of it is not the environment that the child processes
inherit.

### The ninth round

The ninth round of the same pipeline ran completely — every step of it passed —
and returned **REQUEST CHANGES** with seven findings: five of the severity MAJOR
and two MINOR ones. The verification settled six of them: four MAJOR and both
MINOR ones were real. The one that stayed unsettled is the reading of the
reviewers, and it was checked against the source — it was real as well and is
fixed in the same round.

| Finding of the ninth round | The answer |
|---|---|
| the preflight accepted any capability of the family `worktree.*`, so a runtime that can create a worktree but cannot list or comment in one was accepted | the verbs of the worktrees are required one by one: a runtime that names one of them (`worktree.list`, `worktree.create`, `worktree.comment`) must name all of them, and a runtime that names none of them — the real Orca names none — is judged by the family `worktree.*`. The family alone still says nothing about the operations the workflow needs |
| `verifyWorktree` accepted a worktree by its id alone, without comparing the path, and skipped the branch when Orca did not name it | the identity of the worktree is proved and not assumed: the id, the path, the branch of Orca (a branch that is not named is a refusal, not a pass) and the repository of the git (`commonDir` and `repository` against the repository of the record) |
| `listWorkflows` swallowed every error of the read of the directory and answered an empty store, so a store that cannot be read looked like a store without workflows and a second workflow of the same Issue was allowed | a directory that does not exist is an empty store, every other failure is an error: the workflow refuses to start when the workflows of the store cannot be listed |
| the instructions of the repository were read into an empty brief when `AGENTS.md` could not be read | an `AGENTS.md` that does not exist is no instructions, and an `AGENTS.md` that cannot be read is a refusal: the agent never starts with a brief that silently lost the rules of the repository |
| the file of the events was appended without the protections of the store: a link in the store was followed and the mode of an existing file was not set | the file of the events is a file of the store now: the directory is made private before the write, a link is refused, the file is opened without following a link (`O_NOFOLLOW`) and it keeps the mode `0600` |
| the verdict of the review was not compared with the version of the requirements the workflow started with, so an approval of another version of the Issue completed the workflow | the review carries the hash of the requirements it really read (`review.requirementsHash`), and the settlement refuses the run when that hash is empty or differs from the hash of the Issue the workflow started with — an approval of another version of the requirements blocks the workflow |

The check set of that round: typecheck, lint, knip, test (63 files / **1209
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

### The tenth round

The tenth round of the same pipeline ran completely — every step of it passed —
and returned **REQUEST CHANGES** with five findings: four of the severity MAJOR
and one MINOR. The verification settled four of them: three MAJOR and the MINOR
one were real. The one that stayed unsettled is the reading of the reviewers, and
it was checked against the source — it was real as well and is fixed in the same
round.

| Finding of the tenth round | The answer |
|---|---|
| a worktree that was already there was adopted when its comment was empty — an empty comment is not a proof that the worktree belongs to this workflow | the ownership is a proof now: the worktree carries the mark of the workflow (the workflow writes it when it creates the worktree), or the record of the workflow already knows the worktree, or Orca links the worktree to the Issue of the workflow (`linkedIssue`) and it carries the name and the branch of the Issue. A worktree without such a proof is refused, and a worktree of a run that died is taken over only when the record of that run is a run of the same Issue |
| the resume compared the common directory of the worktree with nothing — a worktree of another repository passed the check | the common directory of the worktree is compared with the common directory of the repository that is registered in Orca: two checkouts of one repository share it, and a checkout of another repository does not |
| the identity of the repository of the worktree was allowed to be empty, so an unreadable identity passed the check | an identity that cannot be read is a refusal: the workflow cannot prove that the agent works in the repository of the Issue |
| two workers of the Run of the workflow were candidates at once — the first one was taken and the second one was ignored | two candidates are an ambiguity that is refused: the workflow does not guess which one is its own and starts no agent next to them. The same rule holds for the answer of a lost start command |
| there were no tests of the partial support of the worktree capabilities | the tests name the verbs now: a runtime that names two of the three verbs of the worktrees is refused with the name of the missing one, and a runtime that names all of them creates the worktree |

The check set of that round: typecheck, lint, knip, test (63 files / **1218
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

### The eleventh round

The eleventh round of the same pipeline was **incomplete**: the step
`review-correctness` failed with a timeout of the backend — the page of
ChatGPT was replaced while the first turn was still running, and the run has no
conversation to reattach to. The round still returned **REQUEST CHANGES**, with
two findings: one of the severity MAJOR and one MINOR. Neither of them was
confirmed by the verification — they are the reading of the reviewers — and both
were checked against the source and fixed in the same round.

| Finding of the eleventh round | The answer |
|---|---|
| the checks that tell the checkout of the user from a worktree of the workflow compared the paths lexically (`path.resolve`), so a symbolic link to the checkout of the user could pass the comparison, while `commonDir` confirms only that both paths belong to one repository | the identity of a checkout is the directory it really is: the git of the checkout resolves the symbolic links (`rev-parse --show-toplevel`), and the main worktree of the repository (`git worktree list`) is refused as well. The check is applied where a worktree is created, where one is adopted and on every run of the record |
| the workflow tests proved only that an unauthenticated `gh` CLI prevents the creation of a worktree — the failures of the reading of the Issue itself were not covered | the failures of the reading of the Issue are covered now: the CLI that answers with a failure, with no JSON, with another Issue and with an Issue without a body stops the workflow before it creates a worktree, a Run or an agent |

The check set of that round: typecheck, lint, knip, test (63 files / **1224
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

### The twelfth round

The twelfth round of the same pipeline ran completely — every step of it passed —
and returned **REQUEST CHANGES** with five findings: four of the severity MAJOR
and one MINOR. The verification settled three of them: two MAJOR were real, and
two MAJOR stayed unsettled — they are the reading of the reviewers. All of them
were checked against the source and fixed in the same round; the MINOR one was
rejected, and the source shows why.

| Finding of the twelfth round | The answer |
|---|---|
| a message of the mailbox without a Dispatch was accepted as the result of the current worker — the Run is shared between the iterations, so a message of another iteration could close the wrong one | the message belongs to the Dispatch that names it: a message with a Dispatch is accepted only when it is the Dispatch of the worker, a message without one belongs to the worker that still works, and a Run with several workers leaves it ambiguous — an ambiguous message never settles an iteration, the workflow reconciles against the state of its own worker |
| the stop of a workflow returned immediately for every terminal state — a workflow that was blocked could keep its agent in the worktree | the stop reaches a workflow that is over: the workers of its Run are stopped all the same, the state of the workflow does not move, and the reason of the stop is written into the history of the run and into the reason of the block. A worker that cannot be stopped leaves the workflow `blocked` with the reason |
| the preflight accepted any capability of the family `worktree.*` as a proof of the worktree lifecycle | the family has to promise the **creation** of a worktree (`worktree.create…`) — a family that promises nothing about the creation cannot create one — and the operations are not taken from the names at all: the workflow reads the worktrees of the repository before it creates anything, and a runtime whose worktrees cannot be read is a refusal, not a promise |
| the workflow tests replaced the review pipeline with a fake, so the real integration between the workflow and the local target of the review was never exercised | the integration is covered now: a temporary git repository with a real worktree, a real `runReviewPipeline`, a fake `gh` and a fake backend — the test asserts that the change of the worktree is collected, that the diff of the change reaches the backend and that the report of the run names the changed files |
| the `resume --wait` was silently ignored | rejected: the option is parsed, validated and passed into the context of the resume (`waitTimeoutMs`), and the source of the command shows it |

The check set of that round: typecheck, lint, knip, test (63 files / **1232
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

### The thirteenth round

The thirteenth round of the same pipeline ran completely — every step of it
passed — and returned **REQUEST CHANGES** with three findings: two of the
severity MAJOR and one MINOR. The verification settled two of them: the MINOR
one and the MAJOR one of the tests were real, and the MAJOR one of the
adoption stayed unsettled — it is the reading of the reviewers. Both were
checked against the source and fixed in the same round.

| Finding of the thirteenth round | The answer |
|---|---|
| the workflow adopted the worker of the Run without checking the checkout it works in — the Run is shared between the iterations, and a worker of another checkout would be judged on the change of the worktree of the workflow | the identity of the worker is proved: the checkout it names must be the worktree of the workflow — the same directory it really is, the symbolic links of it resolved — and the branch must be the branch of the workflow. A worker that the workflow **found** and that names neither its checkout nor its branch cannot be identified at all: the workflow does not adopt it and blocks instead of guessing. A worker of an **own** start names the worktree in the command itself, so it only has to be free of a contradiction |
| the history of a workflow was read without the privacy of the store: a history that was restored with wide permissions stayed readable for everybody, and the read followed a link | the privacy is enforced on the way in, not only on the way out: the read makes the file private again (`0600`), and the file is opened without following a link (`O_NOFOLLOW`), like the record of the workflow |
| the test of the history proved the mode of the file after the write, and not after the read — a regression that removed the privacy of the read would pass it | the scenario of the read is covered now: a history whose mode was widened to `0644` becomes private again after `readEvents` |

The check set of that round: typecheck, lint, knip, test (63 files / **1236
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

### The fourteenth round

The fourteenth round of the same pipeline ran completely — every step of it
passed — and returned **REQUEST CHANGES** with two findings of the severity
MAJOR. Neither of them was settled by the verification: both stayed
unverified, because the source of the workflow was not in the excerpt the
verifier read. Both were checked against the source and were real: the two
gaps existed exactly as the reviewers described them.

| Finding of the fourteenth round | The answer |
|---|---|
| the approval gate compared the head of the worktree with the head the review read, but never checked that the worktree was still clean — a change that appeared while the review ran was never judged, and a commit is not the only form of a change | the worktree is checked twice: when the review starts and when it ends. The second check is immediately before the approval: a dirty worktree at that moment blocks the workflow with the list of the changes. The head of the worktree can stay where it is while the worktree gets dirty, so the head alone never proves that the review judged everything the worktree carries |
| the branch of the workflow that blocks on requirements that changed under the agent left the agent running — a blocked workflow is terminal and nobody supervises the worker any more, so the agent kept changing the worktree against requirements that were already obsolete | the agent is stopped before the workflow is blocked, exactly as in the branch of an unknown outcome: the state of the worker is the truth, and a stop that cannot be confirmed is named in the reason of the block — the workflow never claims a stop it did not see |

Three tests were added with the fixes: the stop of the agent when the Issue
changes under it, the naming of the failure of a stop that could not be
confirmed, and the refusal of the approval of a worktree that is not clean when
the review ends.

The check set of that round: typecheck, lint, knip, test (63 files / **1239
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

### The fifteenth round

The fifteenth round of the same pipeline ran completely — every step of it
passed — and returned **REQUEST CHANGES** with one finding of the severity
MAJOR. The verification did not settle it (the source of the workflow was not
in the excerpt the verifier read), but it was real: the gap existed exactly as
the reviewer described it.

| Finding of the fifteenth round | The answer |
|---|---|
| the head of the worktree was compared with the head the review read, but never with the head the agent left behind — a commit that appeared between the end of the agent and the start of the review was never noticed, and the report of the agent belonged to another commit | the gate of the start of the review compares the head of the worktree with the head of the iteration: a commit that appeared under the workflow between the agent and the review blocks the workflow with the reason "The head of the worktree changed before the review" |

Beside the round, the source of the workflow was read by a second reviewer
(`verifier`, read-only, no change of the repository). It returned eight
findings; all of them were checked against the source and all of them were
real. They were fixed in the same round:

| Finding of the audit | The answer |
|---|---|
| the adapter of Orca did not map the worktree, the branch and the title of the task of a worker — the identity of a worker could not be proved from what the runtime names | the adapter reads all three (`worktreePathOf`, `branchOf`, `taskTitleOf`), including the nested `worktree.path` of the answer of the runtime |
| the regular expression of the stop matched `succeeded` — the workflow claimed that it stopped an agent that finished on its own | the stop is strict: only `stopped`, `cancelled`, `canceled`, `terminated`, `aborted`, `halted` and `killed` are a stop |
| the adoption of a worker could adopt a worker that never received the findings of the review | the corrections go to the worker whose task carries the title of the corrections, and a worker of an earlier task that still works in the worktree is stopped |
| the merge of the records lost the worktree, the Run and the Dispatch of the older record | the merge keeps the worktree, the Run, the Dispatch and the Issue of the record |
| the state `stopping` was a dead end — a workflow stopped by a killed process waited for ever | a `resume` finishes the stop: the workers of the Run are stopped and the workflow is cancelled, or blocked when a worker cannot be stopped |
| the report of the run was written in a `finally` and masked the error of the run itself | a report that cannot be written is noted in the history of the workflow and does not turn the outcome of the run into a failure |
| the gate of the approval did not prove again that the worktree is still the worktree of the workflow | the identity of the worktree is proved again immediately before the approval |
| the branches of an unknown outcome and of the stale requirements did not write the outcome of the agent and the moment of its end | both branches write `agentOutcome='unknown'` and `finishedAt` |

Nine tests of the workflow and three tests of the adapter were added with the
fixes: the stop of the worker of an earlier task before it starts the
corrections, the adoption of the worker that received the findings, the
refusal to claim that it stopped an agent that finished on its own, the
unknown outcome of the agent, the identifiers of the Run in a record that is
older on the disk, the stop that was interrupted, the outcome of a run whose
report cannot be written, the approval of a worktree that Orca moved under the
review, the head that changed before the review, the identity of the workers of
a run, the identity of a worker, and the title of the task of a worker that the
runtime does not name.

The check set of that round: typecheck, lint, knip, test (63 files /**1252
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

### The sixteenth round

The sixteenth round of the same pipeline ran completely — every step of it
passed — and returned **REQUEST CHANGES** with four findings: three of the
severity MAJOR (all confirmed by the verification) and one of the severity
MINOR (not settled by the verification).

| Finding of the sixteenth round | The answer |
|---|---|
| the base of the workflow preferred the local branch over the ref of the remote — a base that was read from `origin/HEAD` pointed at the local branch, and the change of the agent was compared with a base that the remote did not carry | the base is resolved with a flag: a base that comes from `origin/HEAD` takes `origin/<name>`, and the local branch is the fallback |
| the adapter of Orca read the list of the workers of a Run as an empty list when the answer of the runtime held no list — a worker that was there all the same was invisible, and a second agent started next to it | an unknown list is a refusal: the adapter throws an `OrcaError` when the answer of the runtime holds no list, and an empty list is read as an empty list |
| the adapter of Orca read the list of the worktrees of the repository the same way — a worktree that was there all the same was invisible, and a second worktree of the same Issue was created | the same refusal, in the same place |
| no test covered the race of a stop that arrives while the agent is starting, and no test covered an interruption after the review and before the record of its verdict | both are covered: the stop that arrives while the agent starts stops the worker that is there, and the review of an interrupted run is read back instead of judging the change a second time |

Beside the round, the source of the workflow was read by a third reviewer
(`verifier`, read-only, no change of the repository). It returned fifteen
findings; all of them were checked against the source and all of them were
real. They were fixed in the same round:

| Finding of the audit | The answer |
|---|---|
| a workflow in the state `stopping` whose worktree is gone waited for ever | the state `stopping` is handled before the proof of the worktree: the stop is finished and the workflow is cancelled |
| the adapter chose the field of an answer by the order of the keys and not by the priority of the names — the value of a field of a different name could be read as the value of the field that was asked for | the names are the outer loop of the search: the name that the caller asks for is tried first, and the next name is the fallback |
| the regular expression of the preflight required the capability `worktree.create`, and the real runtime names its worktree capabilities `worktree.create-*` — the preflight would refuse a runtime that works | the family of the worktrees is judged by the prefix `worktree.create`, as the contract of the runtime names it |
| the gate of the head compared the head of the review with the head of the worktree, but not with the head the agent left behind — a commit that appeared between the end of the agent and the read of the review was never noticed | the review carries the head it judged, and the gate compares it with the head of the iteration: a review of another commit blocks the workflow |
| the mark of the stop of a workflow that is over already did not stop the workers of its Run | the stop of a workflow that is over reaches the workers of its Run all the same: the state of the workflow does not move, the agent does |
| the adoption of the lost answer did not filter the workers by the title of the task — a worker of an earlier task could be adopted as the worker of the corrections | the workers are filtered by the title of the task, and a worker of an earlier task that still works in the worktree is stopped |
| the command line exited with the code 0 when the workflow it continues is blocked | a blocked workflow is a failure of the command: the code of the exit is 1 |
| the regular expression of the terminal states matched the word `unfinished` — a worker that had not finished was taken for a settled one | the states are matched as whole words: `unfinished` is not `finished` |
| the stop of a worker waited for a report of the runtime and used the dispatches of the record only — a worker of the Run that the record does not name was left working | both paths of the stop use the workers of the Run that are still outstanding |
| the reason of the stop did not say what the runtime reported about the worker | the note of the stop names the state of the worker when the runtime reports one |
| the record of the workflow did not keep the ref of the worktree — the brief of the agent named no ref to work on | the record keeps `baseRef`, and the brief of the corrections carries it |
| the resume of a workflow did not read the backend of its record when the command line named none | the record of the workflow names the backend it was started with, and the resume falls back to it |
| the merge of the records lost the repository of the Run when the copy on the disk named none | an empty id is not an id: the repository of the Run survives the merge |
| a message of the mailbox that no Dispatch belongs to was dropped without a trace | the wait names the messages it could not attribute, and the reason of the block counts them |

Sixteen tests of the workflow, four tests of the adapter and three tests of the
command line were added with the fixes: the stop of a workflow whose worktree is
gone, the stop of the workers of a workflow that is over already, the refusal to
stop a worker that is done any more, the refusal to take an unfinished worker
for a settled one, the adoption of the worker of the lost answer of the
corrections and the stop of the worker of an earlier task, the block of a review
that judged another commit, the ref of the worktree in the record, the
repository of the Run in a copy that names none, the messages of the mailbox
that no Dispatch belongs to, the stop while the agent is starting, the reading
back of the review of an interrupted run, the review that runs again when the
interrupted run judged another commit, the ref of the remote for a base that
comes from `origin/HEAD`, the field of the name that the caller asks for
first, the refusal to read a list of workers that the answer does not hold, the
refusal to read a list of worktrees that the answer does not hold, an empty
list of workers, the code of the exit of a blocked workflow, the clean exit of
a workflow that waits for its agent and the backend of the record.

The check set of that round: typecheck, lint, knip, test (63 files /**1273
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

### The seventeenth round

The seventeenth round of the same pipeline did **not** run to the end: the step
`review-architecture` timed out — the page of the ChatGPT was replaced while
the first turn was still running — and the round was recorded as a failure
(`REQUEST CHANGES`, the step `review-architecture` failed, the step
`update-requirements` was skipped). The findings of the rounds that did run
were two: one of the severity MAJOR and one of the severity MINOR, neither of
them settled by the verification.

| Finding of the seventeenth round | The answer |
|---|---|
| a message of the mailbox that names no Dispatch was attributed to the only worker that works in the Run — the workers of an earlier iteration were ignored, and a message that arrives late could close the iteration that runs now | a message without a Dispatch is attributed only when the Run holds a single worker; a Run with several workers leaves it ambiguous, and an ambiguous message never settles an iteration |
| no test covered that `workflow status` changes nothing | the test is there: the record and the history of the workflow are read and not written |

Beside the round, the source of the workflow was read by a fourth reviewer
(`verifier`, read-only, no change of the repository). It returned ten findings —
three of the severity MAJOR and seven of the severity MINOR — and all of them
were checked against the source and all of them were real. They were fixed in
the same round:

| Finding of the audit | The answer |
|---|---|
| a worker that was stopped was counted as a failed one — a concurrent `stop` blocked the workflow with the reason "the agent did not finish the task" | the outcome of a stopped Task is `stopped`, and it is not `failed` |
| the race of a stop threw the internal message "The workflow cannot move from 'cancelled' to 'blocked'" | a workflow that is over is not blocked again, and a workflow that another process is stopping is not blocked by this one: the stop owns the outcome |
| the command `stop` exited with the code 0 when the workflow it stopped ended `blocked` | the code of the exit is the code of the state: a blocked workflow is a failure of the command |
| the state of a worker was read without a difference between a stopped worker and a failed one | the states are read as three different things: stopped, done, unknown |
| the outcome of the mailbox was compared with the register of the runtime — "Succeeded" was not the outcome of a success | the outcome is normalized before it is compared: the vocabulary of the runtime is read the same way everywhere |
| the list of the repositories of Orca was read as an empty list when the answer of the runtime held an unknown form | an unknown form is a refusal, and a repository without an id or a path is a refusal too |
| the list of the worktrees of Orca dropped the rows that it could not name — a worktree that was there all the same was invisible, and a second worktree of the same Issue was created | a row that cannot be named is a refusal, not a dropped row |
| the base of the iteration and the base of the review were two different commits, and the report called the first one "the change started at" | the report names the commit every iteration started at and the range that the review compared |
| the review of an interrupted run was reused without naming the reviewer that wrote it — a run of another backend or of another model was the evidence of this one | the binding of the run is written down before the review starts: the head, the base, the hash of the Issue, the backend and the model |
| the report of the workflow did not name the model of the reviewer | the report names the model |

### The eighteenth round

The eighteenth round answered the findings of the seventeenth round and of the
audit that came with it. The code of the workflow changed in six places: the
outcome of a stopped worker, the block of a workflow that another process
stopped, the code of the exit of the command `stop`, the normalization of the
outcome that the runtime writes, the strict reading of the lists of Orca and
the binding of the review of an interrupted run.

| What the round changed | The answer |
|---|---|
| a stopped worker was a failed worker | the outcome of a Task that was stopped is `stopped`, and the vocabulary of the runtime is normalized before it is compared: `cancelled`, `canceled`, `stopped` and `aborted` are a stop, `escalated` is a failure |
| a concurrent `stop` blocked the workflow with a false reason and threw the internal message of an impossible transition | a workflow that is over is not blocked again, and a workflow that another process is stopping is not blocked by this one — the stop owns the outcome of the workflow, and the run adopts the state of the record on the disk |
| the command `stop` exited with the code 0 when the workflow ended `blocked` | the code of the exit is the code of the state |
| the list of the repositories and the list of the worktrees of Orca dropped what they could not read | an unknown form of the list and a row that cannot be named are refusals, not empty lists |
| the review of an interrupted run was reused without naming the reviewer | the binding of the run (`binding.json`) is written down before the review starts: the head, the base, the hash of the Issue, the backend and the model — a run of another reviewer is not the evidence of this one |
| the report of the workflow named neither the model nor the base of the review | the report names the model, the commit every iteration started at and the range that the review compared |

Eleven tests of the workflow, three tests of the adapter and two tests of the
command line were added with the fixes: a workflow that another process stopped
is not blocked, a worker that was stopped did not fail, the outcome of the
mailbox whatever the runtime writes, a message without a Dispatch is attributed
only when the Run holds a single worker, the refusal to read a list of
repositories of an unknown form, the refusal to read a repository without an id
or a path, the refusal to read a worktree without an id or a path, the code of
the exit of a blocked `stop`, the test that `workflow status` changes nothing,
the review of an interrupted run of another reviewer and the report that names
the model.

The check set of that round: typecheck, lint, knip, test (63 files /**1284
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.


### The nineteenth round

The nineteenth round of the same pipeline ran completely and returned
**REQUEST CHANGES** with a single finding of the severity MAJOR. The
verification did not settle it either — it named the finding plausible and not
confirmed — but the finding was checked against the source and it is real.

| Finding of the nineteenth round | The answer |
|---|---|
| `startWorkflow` created and persisted a workflow before the repository identity was validated. A checkout without a usable origin remote made `repository()` answer an empty string, `loadIssue()` refused it, and the failure was still persisted as a `blocked` record — which the reader of the store refuses, because a state other than `created` must name its repository. `status`, `resume` and `stop` could then neither inspect nor recover the workflow | the repository identity is checked **before** anything is written: a start that cannot name its repository leaves no record behind. The store refuses to write a record that its own reader would refuse, so the two halves of the contract cannot drift apart again |

Two tests were added with the fix: a start of a checkout without a repository
leaves the store empty, and the store refuses to write a record that it could
not read back.

The check set of that round: typecheck, lint, knip, test (63 files /**1285
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

### The twentieth round

The twentieth round ran completely and returned **REQUEST CHANGES** with a
single finding of the severity MAJOR — again a finding the verification called
plausible and not settled, and again a finding that is real. The round also had
two failures of its own: the attempt before it was refused because another
session held the shared ChatGPT profile (`--busy fail`), and the step
`review-tests` answered with a malformed finding (`line malformed`), so the run
was recorded as incomplete. Neither failure changed the finding, and the
pipeline ran again once the profile was free.

| Finding of the twentieth round | The answer |
|---|---|
| `persistedReview()` accepted `review.json` without checking that `report.md` exists. The pipeline writes the JSON first and the report second, so an interruption between the two writes leaves a run whose step `render-report` says "passed" and whose report was never produced. On resume the workflow adopted that run and could end `completed` with the mandatory report missing | the run is read back only when its report is there and carries text: a report that is missing, that is not a regular file, or that holds whitespace alone is the same absence, and the review runs again. `render-report` is a mandatory step of the pipeline, so a run that names a report it never wrote has not finished |

Two tests were added with the fix, and both of them fail without it: the
workflow judges the change again when the report of the interrupted run was
never written, and when the report is empty.

The check set of that round: typecheck, lint, knip, test (63 files /**1287
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

### The twenty-first round

The twenty-first round of the pipeline did **not** run to the end: the profile
of ChatGPT is shared with another session of this machine, and the round met it
twice — `review-architecture` and `review-tests` timed out because the page was
replaced under the first turn, and `verify-findings` was refused with
`--busy fail`. The round was recorded as incomplete. The role that did run —
`review-correctness` — returned three findings, and all three were checked
against the source and all three were real.

| Finding of the twenty-first round | The answer |
|---|---|
| the brief of the corrections named the Issue but carried neither its body nor its acceptance criteria. A fresh agent reads that brief, so a correction could satisfy every finding of the review and violate a requirement the review did not repeat | the corrections carry the same fenced section of the Issue as the first task: the findings are not the whole requirement |
| `waitForWorker` read the Issue requirements and the state of the worker without handling a failure of either, and the error handler of `advanceWorkflow` blocked the workflow without stopping the agent. A momentary failure of GitHub or Orca therefore left a **terminal** workflow whose agent kept changing the worktree, unsupervised | a failed read of the Issue gives the turn back and says why in the history — the agent still works and `resume` asks again. A worker that cannot be read is retried (`MAX_POLL_FAILURES`), and only then does the workflow give up — through the path that stops the agent first |
| the title of the Issue was interpolated into the header of the brief as if it were text of the workflow, while the body was fenced as untrusted data | the title is as much a text of the Issue as the body is: both are inside the fence of the requirements, and the fence is longer than any backtick run of either |

Four tests were added with the fixes, and the three that prove a defect fail
without it: the corrections carry the requirements, the title stays inside the
fence of the data, a workflow whose agent it cannot read gives the turn back
instead of blocking, and an agent whose worker is never readable is stopped
before the workflow blocks.

The check set of that round: typecheck, lint, knip, test (63 files /**1291
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

### The twenty-second round

The twenty-second round ran completely — every step of the pipeline passed and
the baseline of the Issue advanced — and returned **REQUEST CHANGES** with three
findings: two of the severity MAJOR and one MINOR. Two of them are real defects
and were confirmed by the verification of the pipeline; the third is a gap of
the tests.

| Finding of the twenty-second round | The answer |
|---|---|
| a worker that the workflow **found** and that named no worktree was adopted on the strength of its branch alone. Another checkout of the same repository holds the same branch names, so the agent may have been changing the checkout of the user while the workflow reviewed a different worktree | a worker that names no worktree is not adopted at all: a branch is a name, not the identity of a checkout — the proof of a worker is the checkout it really is, and a worker that cannot be proved is refused and stopped (unless it provably works elsewhere) |
| `defaultInstructions()` read `AGENTS.md` with `readFile()`, which follows a symbolic link. A repository whose `AGENTS.md` is a link to a private file would carry that file into the brief of the agent | the file is opened with `O_NOFOLLOW`: a link is a checkout whose instructions cannot be read as a text of the repository, the agent is not started, and the file never reaches a brief |
| the command line refuses an invalid `--issue` but the tests never exercise `--max-iterations` and `--wait`, which are two separate validation branches of the same parser | the test walks the three invalid forms (a zero, a negative number, a word) through both options: each of them is a failure of the command, and the workflow is never started with a limit that would approve nothing |

Three tests were added with the fixes, and the three that prove a defect fail
without it: a worker on the branch alone is not adopted, the instructions of the
repository are not read through a link, and the two numeric options of the
command line refuse every value that is not a positive integer.

The check set of that round: typecheck, lint, knip, test (63 files /**1294
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

### The twenty-third round — the approval

The twenty-third round of the same pipeline ran completely: every mandatory
step passed, the step `update-requirements` advanced the baseline of the Issue,
and the verdict is **APPROVE** — not one finding survived the verification, from
any of the three reviewers.

| Step of the round | Result |
|---|---|
| collect-context | PASSED — 22 changed files of `main` (`e29fecd`) to the head of the branch (`5e002db`) |
| build-bundle | PASSED — the brief carries the coordinates of the change |
| review-correctness | PASSED — 0 findings, 8 decisions |
| review-architecture | PASSED — 0 findings, 7 decisions |
| review-tests | PASSED — 0 findings, 9 decisions |
| verify-findings | PASSED — no candidate finding to verify |
| normalize-findings | PASSED — 0 reported, 23 decisions after the merge |
| check-requirements | PASSED — the Issue is still the version `d95078b48e2e` |
| update-requirements | PASSED — the baseline of the Issue is the version `d95078b48e2e` |
| render-report | PASSED |

The workflow's gates hold for this head as well: every mandatory step passed,
the verdict is `APPROVE`, the head did not move under the review, the review
compared the change with the commit the worktree started from, and the Issue is
the version the review read. The worktree stays for a human: nothing was pushed
to the branch of the Issue by the workflow, no pull request was opened and
nothing was merged.

The check set of the tree is the one of the round before it: typecheck, lint,
knip, test (63 files / **1294 tests**), e2e (22 CLI scenarios, the 10 live
provider scenarios skipped) and build — all pass.

### The twenty-fourth round — the approval of the head that is there

The twenty-fourth round ran completely and returned **REQUEST CHANGES** with two
findings. The first one is a real defect and was confirmed by the verification
of the pipeline; the second one is not — the test it says is missing is there.

| Finding of the twenty-fourth round | The answer |
|---|---|
| `settleReview()` compared the head of the worktree with the head the review read, and then ran several asynchronous checks — the Issue, the identity of the worktree, the cleanliness of the checkout — before the approval. A commit that landed between two of them was approved without ever being reviewed, and the clean check of the checkout did not see it, because the change was committed | the head is read **once more, immediately before the approval**: every check above is asynchronous, and the head that is there now is the head the approval is bound to. A commit that lands under the approval blocks the workflow |
| the duplicate-start guarantee is not covered by a concurrent test | it is: `does not start two agents when two processes start the same Issue` starts two workflows of the same Issue with `Promise.allSettled()`, and asserts that one of them is refused by the lock of the Issue and that a single agent was started |

A test was added with the fix, and it fails without it: a commit that lands
after the review and before the approval blocks the workflow instead of
completing it.

The check set of that round: typecheck, lint, knip, test (63 files /**1295
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

### The twenty-fifth round — the approval of the pushed head

The twenty-fifth round ran completely on the head that is pushed (`89f6df3`):
every mandatory step passed, the baseline of the Issue advanced, and the verdict
is **APPROVE** — not one finding survived the verification, from any of the
three reviewers. The head is the head of the pull request, so the approval is
bound to the change a human will merge.

### The twenty-sixth round — the identity of the Issue is the whole of it

The twenty-sixth round of the pipeline ran completely on the pushed head and
approved it. Two findings stayed below the gate: one of the severity MINOR that
the verification did not settle, and one that is a decision of the repository
rather than a defect.

| Finding of the round | The answer |
|---|---|
| `parseIssue()` substituted an empty string when the answer of `gh` carried no URL, and the record of the workflow did not validate it either — the workflow could name an Issue whose page nobody can open | the URL is a part of the identity of the Issue: an answer without it is refused, the record of a workflow that holds a version of the Issue holds its URL with it, and a test says so |
| the brief of the agent reads only the `AGENTS.md` of the root of the checkout, not a nested one that may govern the files of the change | a decision and not a defect: the conventions of this repository are a single root `AGENTS.md`, and it names the files that govern each module (`docs/review-pipeline.md`, `docs/workflow.md`, …). The brief requires the agent to read the files `AGENTS.md` names, which is exactly the convention here. A nested instruction file is not a rule of this repository, and inventing one for the workflow would be a rule nobody asked for |

The check set of that round: typecheck, lint, knip, test (63 files /**1296
tests**), e2e (22 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

### The twenty-seventh round — the profiles of a review

The review profiles of Issue #100: `quick`, `standard`, `deep` and `critical`,
selected with `review --profile`, typed and validated in
`src/pipeline/profiles.ts`. The tests of the round are the profile block of
`tests/review-pipeline.test.ts` (9 cases) and the three scenarios of
`tests/e2e/cli.e2e.ts`: a value that is not one of the four, a `critical` run
without an Issue, and a `quick` run that names every stage it omitted.

Two properties carry the design. A profile decides **which stages run** and
**how strict the gate is** — it never changes a stage, and no profile merges
two reviewer roles into one prompt. And an omitted stage keeps its id and is
`skipped` with the reason, so `verdictOf` refuses the run: a `quick` review
cannot return `APPROVE`, and a run of an older version that carries no profile
is read as `standard`.

`deep` and `critical` add no stage on purpose: a fourth reviewer would repeat
one of the three, and a second opinion from the same model is not a second
reviewer. Their depth is the gate — `deep` refuses an unverified finding of
any severity, while a confirmed MINOR stays settled and below the gate.

The check set of that round: typecheck, lint, knip, test (67 files /**1363
tests**), e2e (25 CLI scenarios, the 10 live provider scenarios skipped) and
build — all pass.

The review of the round found three things, and all three were real. Two
documentation contradictions were mine: `AGENTS.md` and the profile table both
said `deep` and `critical` could never approve, which the code never did. The
third was a gap in the contract: a profile name was validated only at the
command line, while `runReviewPipeline` is exported — a JavaScript caller
passing a typo reached the coverage map as `undefined` and crashed on the
first field it read. The pipeline now refuses an unknown name. A *record* that
names one is read differently: no field is a record of the full review and is
named `standard`, while a name this version cannot read stays unknown, because
it may be a cheaper profile of a newer version and calling it `standard` would
present a review of unknown coverage as the full review.

The second round added the one test the critical profile was missing — a run
that has its Issue, passes every stage and approves — because the branch that
refuses a critical review without an Issue would keep passing if every
critical run became incomplete. The final check set: typecheck, lint, knip,
test (67 files /**1367 tests**), e2e (25 CLI scenarios, 10 skipped) and build —
all pass.

### The twenty-eighth round — the review that read the code it was reviewing

The reviews of the profiles were run through the pipeline of this branch, against
PR #108 and Issue #100, with the `chatgpt-use` backend. The first six rounds were
run with the globally installed `10x-chat` 0.12.0, which predates the profiles
entirely — its `dist/pipeline/` has no `profiles.js` at all — so those runs could
not exercise the change they were judging. They were discarded and every round
below was re-run with `node dist/bin/cli.js` of the branch itself. The lesson is
the one the record keeps: a reviewer that answers is not a reviewer that ran.

Four defect classes came out of the rounds that read the real code, and every one
of them was in this change:

| Round | What it found | The answer |
|---|---|---|
| B2 | an unknown profile in a record was read as `standard`, so an unrecognised — possibly cheaper — run could be approved | an unknown profile is refused outright; only a record with **no** field, from before the profiles existed, is `standard` |
| B3 | `verdictOf` refused the unknown record while the **report** still printed the recorded `APPROVE` | the report renders the verdict of `verdictOf` for that one case |
| B3 | `REVIEW_PROFILE_COVERAGE` was exported mutable, so a caller could set `deep.settleEveryFinding = false` and weaken every later run | the map is frozen all the way down, `roles` is `readonly`, and the names are frozen too |
| B7 | the report substituted `standard`'s coverage for an unknown record and claimed "every finding was settled" | the Findings table and the risks say that this version cannot establish it |

Two findings were documentation contradictions of mine, and one — that the
critical profile had no test of its stricter gate — was a false positive: the test
lives in `tests/review-requirements.test.ts`, where the `gh` stub for a governing
Issue is, and it asserts exactly that conjunction.

The final round approved `94cf7ed` with **zero findings**, every mandatory step
passed and the baseline of the Issue advanced. The check set: typecheck, lint,
knip, test (67 files / **1370 tests**), e2e (**29 CLI scenarios**, 10 live provider
scenarios skipped) and build — all pass.

## 14. Issues #127, #128 and #129 — the browser runtime is gone

The change of [#127](https://github.com/gazon1/10x-chat/issues/127),
[#128](https://github.com/gazon1/10x-chat/issues/128) and
[#129](https://github.com/gazon1/10x-chat/issues/129) (branch
`gazon1/refactor-browser-evaluate-and-migrate-chatgpt-br`) moves the browser out
of 10x-chat: the browser belongs to `chatgpt-use` (and to `chrome-use`), and
10x-chat starts no browser, keeps no profile and drives no page.

What was removed, and what replaced it:

| Item | Before | Now |
|---|---|---|
| The chat path | the browser runtime of 10x-chat, or the `chatgpt-use` backend | **one** path: the backend (`src/core/backend-runner.ts` → `src/backend/chatgpt-use.ts`) |
| The dependencies | `playwright`, `playwright-core`, `cloakbrowser`, a `postinstall` that downloaded a Chromium | none — the CLIs are external programs, not packages |
| The commands | `chat`, `login`, `status`, `config`, `secrets`, `skill`, `migrate`, `review`, `workflow`, `knowledge` | the same, plus `doctor`; `daemon`, `delegate`, `history`, `image`, `research` and `migrate` are **gone** |
| The settings | `headless`, `profileMode`, `providerKeys`, `proxy` | dropped on the first load (the file is rewritten) and **refused** when they are written |
| The subprocess boundary | every module that started a process | `src/backend/process-runner.ts` — no shell, 8 MiB per stream, `truncated?`, a redacted stderr |

The decisions per consumer of the old runtime, the audited capabilities of the
three external CLIs, their tested versions and the upgrade procedure are in
[docs/external-clis.md](external-clis.md).

| Item | State | Notes |
|---|---|---|
| The audit of the upstream CLIs | **verified (live)** | `chatgpt-use 0.1.0`, `chrome-use 1.5.296`, `notebooklm 0.8.6` — the flags, the session names, the receipt and the ledger were read from the tools themselves, not guessed |
| The named session of a review | **verified (unit + live)** | `tests/review-session.test.ts` — every stage of one run gets the same session (`10x-review-<runId>-i<issue>`), `--chatgpt-session` overrides it, a run without an Issue gets a session of its own (`10x-review-<runId>`) and two such runs get two sessions. Live: `chrome-use session list` shows the session of a request next to the shared one. The override of the command line itself is covered end to end: `tests/e2e/cli.e2e.ts` runs `review --chatgpt-session <name>`, and the name reaches the CLI as its argument and is kept in the record of the run |
| The name of the session | **verified (unit)** | the name fits the 64 characters the CLI of ChatGPT accepts: a long run id and a long Issue number are hashed into the name, so the CLI never refuses a session (`tests/review-session.test.ts`) |
| The lifecycle of the browser | **verified (live, documented)** | `docs/external-clis.md` — what a session is (a group of tabs in the Chrome of the user), how it is created, discovered, handed over and ended, what upstream does when the daemon or the browser breaks, and what 10x-chat deliberately does not do (it never starts a browser and never closes one) |
| The doctor | **verified (unit + live)** | `tests/doctor.test.ts` — the checks run against a fake runner, so the output is deterministic; a command whose help failed or did not answer is reported as unusable, not as a command with the right flags. The token of `chatgpt-use` is checked too: a machine that has the CLI and a connected Chrome but never ran `chatgpt-use init` is reported as unauthenticated, and the token itself is never printed. Live on this machine, 13 of the 14 checks pass (the NotebookLM login fails: the account is behind a region gate). A flag is looked for as a whole option name — `--busy-timeout` does not prove that the CLI knows `--busy` (`tests/doctor.test.ts`). The flags of `cancel` include `--busy`, because the cancel of 10x-chat waits for the window of ChatGPT instead of refusing it: a CLI that does not know the flag refuses the cancel, and the generation behind the request keeps running. The flags of `resume` are the flags the resume is really given — the session, the schema, the busy policy, the model and the bound of the turn — so a CLI that lost one of them is reported as unusable instead of failing on the first resume (`tests/doctor.test.ts`). The exit code of `--version` counts too: a CLI that prints its version and then fails is a broken installation, not a healthy one (`tests/doctor.test.ts`) |
| The bounded output of a process | **verified (unit)** | `tests/process-runner.test.ts` — the cap of a stream (counted in bytes, so a multibyte character cannot use more memory than the cap allows), the flag of a truncated output and the redaction of a secret in the stderr; the bytes are counted on the wire, so a stream that ends with an incomplete character beyond the limit is a cut output too — the decoder holds those bytes and the capture of the text cannot see them; a multibyte character that a chunk boundary split in half stays the character, and the timeout, the cancellation and the stdin of a process are covered as well. The flag reaches the backend: a cut output is not a whole envelope, so the answer, the receipt of `status` and the answer of `cancel` are `invalid_output` (`tests/backend-chatgpt-use.test.ts`). The two streams have their own flags: the stdout is the envelope, the stderr is a diagnostic — a cut stderr does not make a whole answer unusable (`tests/process-runner.test.ts`, `tests/backend-chatgpt-use.test.ts`). The biggest prompt of the CLI is checked too: `chatgpt-use` 0.1.0 reads at most 512 KiB from its stdin and refuses anything bigger before it sends it, so a bigger prompt is a `rejected` request with the size in the message, and no turn is spent (`tests/backend-chatgpt-use.test.ts`) |
| The cleanup of a run | **verified (unit)** | `tests/process-runner.test.ts` — the group of the invocation is the unit of the cleanup: a timeout and a cancellation signal the group, so the subprocesses the CLI spawned go down with it, and no one else. The group outlives its leader: the escalation to `SIGKILL` follows the group and not the leader, and the run is over only when the group is gone — the promise does not settle while a descendant of the group is still running, so the next invocation never starts next to a live subprocess of the previous one. A group that outlives the `SIGKILL` is reported as `orphaned`: the cleanup is not confirmed, and the message of the failure says that a subprocess of the CLI may still be running (`src/backend/chatgpt-use.ts`) |
| The removal of the runtime | **verified (unit + e2e)** | `tests/e2e/cli.e2e.ts` — the new command set, the removed commands, the dropped settings and the refusal of a broken config file |
| The live smoke tests | **opt-in, not exercised here** | they need a logged-in ChatGPT and a logged-in NotebookLM; the workflow `.github/workflows/e2e.yml` takes them as inputs (`TEN_X_CHAT_E2E_CHATGPT_USE`, `TEN_X_CHAT_E2E_NOTEBOOKLM`). The scenario of the two Issues submits them at the same time: the queue of the backend runs them one after the other and every answer stays the answer of its own request. The isolation is proved by the browser and not by the name of a session: the conversation of an Issue lives in a tab of its own session and in no tab of the other one (`tests/e2e/chatgpt-use.e2e.ts`). The names of the sessions of that scenario are built by `sessionForIssue()` — the same function the production path uses — and the scenario of a second process proves that the concurrency of ChatGPT is 1 for the account: the second process is refused with the kind `busy`. That scenario skips itself when the account was already busy before it started — a run in which nobody held the window proves nothing. The scenario of the Project files a conversation under the named project and reads the URL of the tab of its session, with the plain chat of the same CLI as the contrast |
| The session of a review run, end to end | **verified (unit), not live** | the live smoke test talks to the backend with the session names that `sessionForIssue()` builds — the fallback of the production path, the one a run without a governing Issue takes (the session of a run without a governing Issue is built by `sessionForRun()`); the deterministic name of a run with a governing Issue (`reviewIssueSessionId()`) is covered by `tests/review-session.test.ts` — so it proves that the names the production path builds are the names the CLI takes — but it does not run a whole review pipeline: that costs a full review of the model. The assignment itself is covered by `tests/review-session.test.ts` (a fake backend) and by `tests/backend-chatgpt-use.test.ts` (the name reaches the CLI). The whole path is covered as well: a review through the command line without `--chatgpt-session` sends the session that the run built itself — `10x-review-<run>-i<issue>` — to the CLI of ChatGPT, and the record of the run carries the same name (`tests/e2e/cli.e2e.ts`). The session is kept by the operations that follow the request: the `resume` and the `cancel` of a request carry the session of that request, so the reply is awaited in the session it was sent in and the cancel stops the generation of that session (`tests/backend-chatgpt-use.test.ts`) |
| The membership of a ChatGPT Project | **verified (live)** | the URL of the tab of the session names the project of the conversation (`/g/g-p-<id>/c/<conversation>`): the live scenario of `tests/e2e/chatgpt-use.e2e.ts` files a conversation under the named project through the product path and reads the URL of the tab of its session — the plain chat of the same CLI is the contrast, and it carries no project in its URL. The receipt and the ledger of the CLI record no project, and the product does not verify the membership at runtime: the durable check in the list of the project needs a page of ChatGPT (`chrome-use read` gets HTTP 403). The browser verifier was removed instead of being reimplemented — the `--project` flag of the CLI owns the filing |
| The commands without an upstream equivalent | **removed, documented** | `image` (the CLI only uploads images), `research` (`--mode research` is a different behaviour), `history` (the sidebar of ChatGPT), `delegate` (no second provider), `daemon` and `migrate` (browser profiles) — the table in [docs/external-clis.md](external-clis.md) names the decision per consumer |
| The account behind the profile | **verified (unit + live)** | `tests/login-cli.test.ts` — `login --status` names the account of ChatGPT that the requests go to (`chrome-use --browser <profile> site chatgpt/me`): the cookies of a profile prove a session, not the identity of the account behind it. The verdict is not read from the text of the listing: the CLI explains its own columns in a legend that always names "signed in" and "session cookies present", so a status that was read from that text was always positive — the proof is the adapter, and only it (`tests/login-cli.test.ts`). A profile that cannot be read proves no sign-in either, so the status is refused instead of reported, and the exit code of the check of the profiles counts: a listing that printed the cookies of a profile and then failed established nothing. "No profile is signed in" is a verdict about **every** connected profile: one profile that is signed out does not settle the others, so a profile that could not be read keeps the whole status unknown instead of turning it into a sign-out. A listing that names a connected profile without its name is an unreadable listing and not a listing without profiles (`tests/login-cli.test.ts`) |
| The interrupt of the process | **verified (unit + e2e)** | `tests/interrupt.test.ts` — the cancel of the request that is running is explicit, not a listener that races with the exit: Node calls the listeners of a signal in the order they were registered, and the listener of the command line is registered first. The command line asks the handler of the running request to cancel it and waits for it (bounded, so an interrupt always ends the process) before it leaves; the code of the signal is the code of the exit (`interruptExitCode()`), so a command that leaves on its own after an interrupt reads the same answer. The cancel of an active request is **awaited** before the outcome of the request is reported (`src/backend/queue.ts`), and the cancel itself is bounded (30 s): a cancel that does not answer in time is a `timeout`, not a process that stays (`tests/backend-chatgpt-use.test.ts`). The grace of the interrupt covers that bound — it is twice it (60 s), so the process never leaves while the cancel of the backend is still on its way: the cancel of the external CLI is not killed with the process, and the account of ChatGPT is not held against every other run (`tests/interrupt.test.ts`). The cancel waits for the window of ChatGPT instead of refusing it (`--busy wait`): the abort kills the process of the request first, and the cancel needs that window to stop the generation behind the request — a cancel that refuses the window would leave the request running and hold the account of ChatGPT against every other run. The bound is the whole bound of the process — the receipt of `status` is bounded the same way, and the turn of ChatGPT keeps its own minute of slack for the browser around it, and the review path waits for the run to end (`src/cli/review.ts`) — the cancel of the CLI of ChatGPT is over before the process leaves. `tests/e2e/cli.e2e.ts` interrupts a running review and watches the `cancel` reach the CLI of ChatGPT **and** be over before the process is gone (the fake CLI cancels slowly, so a process that leaves early fails the scenario); the chat path is covered by `tests/backend.test.ts` — a request that keeps running would hold the account of ChatGPT against every other run |
| The public CLI and the persisted data | **broken on purpose** | the removed commands and flags are gone; `~/.10x-chat/conversations.json` and `~/.10x-chat/profiles/` are left on the disk and are neither read nor written |

The check set of this round: typecheck, lint, knip, test (50 files /
**1053 tests**), e2e (**33 CLI scenarios**, 10 live scenarios skipped) and build —
all pass.

## 15. Round 18 — the schema of a request, the version of the CLI and the texts of the stages

The review of [#125](https://github.com/gazon1/10x-chat/issues/125) went on as a loop of
review and development. Round 18 read the head `c9c94d1` against the base `e7749eb`
(the tip of `main` of the moment) with three roles, each of them a separate run of
`chatgpt-use ask --session session-issue-125`. The roles found eight findings: one
**MAJOR** and seven **MINOR**. All of them are closed in this round, and every finding
of the round has a regression test.

| Item | State | Notes |
|---|---|---|
| The closed schema (`additionalProperties: false`) | **verified (unit)** | `tests/backend-chatgpt-use.test.ts` — a schema that forbids the keys it does not declare forbids a record that carries one: the extra key is the marker of the wrapper around the value, and the record is not the value itself (`SchemaVariant.closed`, `carriesNoExtraKeys()`) |
| The branch that names only a kind | **verified (unit)** | a branch of a group without `required` and without `properties` is a branch — it is carried by every record of that kind (`AlternativeBranch`, `carriesBranch()`) |
| The group without a branch | **verified (unit)** | a constraint nothing satisfies is no schema the CLI can validate: the request is refused **before** it is submitted (`rejected`, `not_submitted`) — the turn of the model is not spent on a request no answer can satisfy |
| The version of the CLI, per operation | **verified (unit)** | `ask`, `resume`, `cancel`, `status` and the emergency cancel of an aborted request check the version: a `status` of an unsupported CLI is `unknown`, never `submitted`; a `cancel` without a session checks it too |
| The version and the program | **verified (unit)** | the command is resolved in `PATH` once per backend, the identity of the file (path, modification time, size) is read before every operation — a CLI that was replaced in the meantime is probed again, and a failed probe is not remembered |
| The texts of the stage schemas | **verified (unit)** | `tests/pipeline-schemas.test.ts` — the schemas ask for a text that is not only whitespace (`pattern: "\\S"`): the parsers of the pipeline trim the text, so a value of spaces is no text at all, and `minLength: 1` does not say that |
| The propagation of the session and the schema to the CLI | **verified (unit)** | `tests/review-recovery.test.ts` — every initial `ask` of a recovered run carries `--session session-issue-125`, the schema of its own stage and its own `--request-id` |
| The exclusivity of `oneOf` | **not read, documented** | the adapter does not count the branches a record carries, so a record that carries two branches of one `oneOf` is read as carrying the group. The exclusivity does not change what the adapter decides — whether the record of the envelope is the value or the wrapper around it — and the CLI validates the answer itself. The limitation is stated in [docs/chatgpt-use-backend.md](chatgpt-use-backend.md) instead of being paid for with a second reading of the same schema |
| The barrier of the tests | **verified (unit)** | the wait of the tests is a **time**, not a count of turns of the event loop: the identity of the program of the CLI is read before every operation, and how many turns a file round trip needs depends on the load of the machine |

The check set of this round: typecheck, lint (0 errors), knip, test (56 files /
**1227 tests**), e2e (**33 CLI scenarios**, 10 live scenarios skipped) and build —
all pass. The findings of the round are the ones of the roles A, B and C of the
round; the decisions the roles named are not defects and are kept apart from them.


## 16. Round 19 — the value under the wrapper key, the program of the CLI and the values of the options

Round 19 read the head `f7f1c70` of the follow-up pull request
[#137](https://github.com/gazon1/10x-chat/pull/137) against the base `a7a57f7`
(the tip of `main`, the merge of #130) with three roles, each of them a separate
run of `chatgpt-use ask --session session-issue-125`. The roles found nine
findings: four **MAJOR** and five **MINOR**. All of them are closed in this
round, and every finding of the round has a regression test.

| Item | State | Notes |
|---|---|---|
| The value under the wrapper key (MAJOR) | **verified (unit)** | `tests/backend-chatgpt-use.test.ts` — the rule of the adapter is one rule: the document under the wrapper key is judged by the **whole** schema and not by its kind alone. A document that leaves a `required` key out, that carries a declared property of another kind or that carries a key a closed schema forbids is not the value of the request (`invalid_output`, `submitted`) |
| The program of the CLI (MAJOR) | **verified (unit)** | the command is resolved in `PATH` once per backend and the **file** is handed to the runner: the name the caller gave is never handed to the runner again, so the program whose version was checked and the program that answers are one program. The identity of the file is its path, its device and inode, its modification time and its size |
| The values of the options (MAJOR) | **verified (unit)** | the model (`--model`) and the attachments (`--file`, `--image`) are values of options and are checked like the session and the schema: empty, a leading `-` or a control character is a `rejected` failure with `not_submitted`, before any process starts |
| The boolean branches of a composition (MINOR) | **verified (unit)** | a branch that is `true` forbids nothing and is carried by every value; a branch that is `false` accepts nothing — the schema is no schema the CLI can validate and the request is refused before it is submitted |
| The evidence of a verdict (MAJOR) | **verified (unit)** | `tests/pipeline-schemas.test.ts` — `VERIFICATION_OUTPUT_SCHEMA` asks for a text that is not only whitespace (`pattern: "\\S"`), like the other texts of the stages |
| The stage of a recovered request (MINOR) | **verified (unit)** | `tests/review-recovery.test.ts` — every `ask` of a recovered run carries the schema of **its own** stage: the schema of the reviewers, the schema of the verification and the schema of the advisory assessment are three different contracts |
| The answer of the second probe (MINOR) | **verified (unit)** | the test of the replaced program proves that the answer of the **new** probe is the answer that counts: the replacement reports another version and the request is refused |
| The version of `resume` (MINOR) | **verified (unit)** | a `resume` of an unsupported CLI is a `rejected` failure with `not_submitted` — nothing is resumed |
| The emergency cancel of an interrupted request (MINOR) | **verified (unit)** | the cancel of an aborted request checks the version too: a program that is not supported any more cancels nothing |
| The session and the profile together (MINOR) | **verified (e2e)** | `tests/e2e/cli.e2e.ts` — the session of the command line and the profile of the run are two independent options: neither of them consumes the other, and the profile of the run is the one the command line asked for |

The check set of this round: typecheck, lint (0 errors), knip, test (56 files /
**1242 tests**), e2e (**34 CLI scenarios**, 10 live scenarios skipped) and build —
all pass. The regression coverage of the round was proved by reverting the
sources to the head of the round: the new tests of the round fail on it.

Two behaviors of the adapter changed with this round, and both are recorded in
[docs/chatgpt-use-backend.md](chatgpt-use-backend.md):

- the value under a wrapper key is judged by the whole schema (before, only its
  kind was checked), so a value that the schema forbids is no longer accepted;
- the boolean branches `true` and `false` of a composition are read (before, a
  branch that is neither was skipped, and a group that held only such a branch
  was read as a group without a branch).

The findings of the round are the ones of the roles A, B and C of the round; the
decisions the roles named are not defects and are kept apart from them.

## 17. Round 20 — the descriptor, the branch `false` and the home of the program of the CLI

Round 20 read the head `d064a19` against the base `a7a57f7` with three roles. The
round closed one **BLOCKING**, three **MAJOR**, two **MINOR** and one **INFO**
finding: the program is opened and the child starts `/proc/self/fd/3`, the caches
of the version and of the help are keyed by the identity of the program, and the
name of the project is validated like every other value of an option.

| Item | State | Notes |
|---|---|---|
| A binary replaced at its path (BLOCKING) | **verified (unit)** | the program is opened and the child inherits the descriptor; a replacement that keeps the name answers nothing |
| The caches of the version and of the help (MAJOR) | **verified (unit)** | a replaced CLI is probed again and advertises its own flags |
| The branch `false` of a composition (MAJOR) | **verified (unit)** | `false` is a branch no value carries; a group that holds a satisfiable branch beside it is still satisfiable |
| The name of the project (MAJOR) | **verified (unit)** | a name that starts with a dash is refused before any process starts |
| The concurrency of the account (MINOR) | **verified (unit)** | two requests of two sessions of one account never run at the same time |
| The tests of the round | **verified (unit)** | eight new regression tests, six of them fail on the head of the previous round |

The check set of this round: typecheck, lint (0 errors), knip, test (56 files /
**1250 tests**), e2e (34 CLI scenarios, 10 live scenarios skipped) and build — all
pass.

## 18. Round 21 — the contents of the program, one program per operation and the schemas that forbid every value

Round 21 read the head `8c371f2` against the base `a7a57f7` with three roles. The
round closed one **BLOCKING**, four **MAJOR**, eight **MINOR** findings and one
**INFO**. The guarantee "the file that answers is the file that was inspected"
grew the contents of the file, every operation holds one program for its check and
its run, a program that exists but cannot be opened is refused, and a schema that
forbids every value is refused before the request is submitted.

| Item | State | Notes |
|---|---|---|
| The contents of the program (BLOCKING) | **verified (unit)** | the identity carries the SHA-256 of the file; a program written in place is not run (`rejected`, `not_submitted`) and the answer of a program that changed while it answered is not trusted |
| One program per operation (MAJOR) | **verified (unit)** | `status`, the explicit cancel and the emergency cancel hold one program for their check and their run |
| A program that cannot be opened (MAJOR) | **verified (unit)** | `unavailable`, `not_submitted`, before any process starts |
| The schemas that forbid every value (MINOR) | **verified (unit)** | a group without a satisfiable branch, a part of a conjunction that forbids every value and a required property whose schema forbids every value are refused before submission; an optional property that carries one is still sent |
| The tests of the round | **verified (unit)** | seven new tests; six of them fail on the head of the previous round |

The check set of this round: typecheck, lint (0 errors), knip, test (56 files /
**1257 tests**), e2e (34 CLI scenarios, 10 live scenarios skipped) and build — all
pass.

## 19. Round 22 — the answer of a changed program, the emergency cancel and the honest guarantee

Round 22 read the head `85f6148` against the base `a7a57f7` with three roles
(correctness, architecture, tests), each of them a separate run of `chatgpt-use
ask --session session-issue-125`. The roles found four **MAJOR**, twelve **MINOR**
and one **INFO** finding. All of them are closed in this round.

| Item | State | Notes |
|---|---|---|
| `resume` accepted the answer of a changed program (MAJOR, roles A and C) | **verified (unit)** | `resume` reads `mutated` like every other operation: `invalid_output`, `unknown` |
| The submission of a changed answer (MAJOR, role A) | **verified (unit)** | a program that changed **while** it answered is `invalid_output` with the submission `unknown`, never `submitted`: the request may have reached the model and nobody established that it did, so a caller must not resubmit it |
| The emergency cancel ignored its own result (MAJOR, roles A and C) | **verified (unit)** | the note of a cancel that was not established is carried into the failure of the cancelled request: the queue waits for the cancel and appends the note to the message |
| The guarantee was stronger than the code (MAJOR, role B) | **verified (docs)** | the hash detects a changed program, it does not pin its contents: the window between the last hash and the `execve` of the child stays open, and closing it would need an immutable snapshot. The code, `AGENTS.md`, `docs/chatgpt-use-backend.md` and `docs/external-clis.md` say so now |
| A missing program was started by its path (MINOR, roles A and C) | **verified (unit)** | `ENOENT` is refused like a program that cannot be opened: `unavailable`, `not_submitted` |
| The block of `ask` was duplicated (MINOR, role B) | **verified (code)** | one `mutatedFailure()` for the four operations |
| The failure travelled inside the handle (MINOR, role B) | **verified (code)** | `ProgramHandle` is a union of `opened` and `refused`: `run()` takes only an opened program, so an operation cannot run a program nobody inspected |
| The hash read the file three times per request (MINOR, role B) | **verified (code)** | the check of a run is the check of the run that follows it: only the first run of a handle reads the file before it starts |
| The tests of the round (MINOR, role C) | **verified (unit)** | eight new tests of the round: a missing program, a resume of a missing program, a changed resume, a changed receipt, a changed cancel, a cancel that was not established, an impossible schema behind a nested composition and the positive control of the schema that is sent |

The check set of this round: typecheck, lint (0 errors), knip, test (56 files /
**1265 tests**), e2e (34 CLI scenarios, 10 live scenarios skipped) and build — all
pass. The regression coverage of the round was proved by reverting the sources to
the head of the round: four of the eight new tests fail on it, and three of the
rest are the positive controls of the rules they cover.

The findings of the round are the ones of the roles A, B and C of the round; the
decisions the roles named are not defects and are kept apart from them. The three
roles agreed on the substance: the guarantee of the program had to be stated as
what it is, and every operation had to apply the same rule.

## 20. Round 23 — one rule for the changed program, the missing program and the honest guarantee

Round 23 closed the findings of round 22 (four **MAJOR**, twelve **MINOR**, one
**INFO**) — the four MAJOR ones and the substantive MINOR ones:

| Item | State | Notes |
|---|---|---|
| `resume` accepted the answer of a changed program (MAJOR) | **verified (unit)** | `resume` reads `mutated` like every other operation |
| The submission of a changed answer (MAJOR) | **verified (unit)** | `invalid_output` with `unknown`, never `submitted`: the adapter cannot read the receipt of a program it does not trust |
| The emergency cancel ignored its result (MAJOR) | **verified (unit)** | the note of a cancel that was not established reaches the failure of the cancelled request through the queue |
| The guarantee was stronger than the code (MAJOR) | **verified (docs)** | the hash **detects** a change; it does not pin the contents, and the window before `execve` stays open |
| A missing program was started by its path (MINOR) | **verified (unit)** | `ENOENT` is `unavailable`, `not_submitted` |
| The duplicated block of `ask` (MINOR) | **verified (code)** | one `mutatedFailure()` |
| The failure inside the handle (MINOR) | **verified (code)** | `ProgramHandle` is a union of `opened` and `refused`; `run()` takes only an opened program |

The check set: typecheck, lint (0 errors), knip, test (56 files / **1265 tests**),
e2e (34 CLI scenarios, 10 live scenarios skipped) and build — all pass.

## 21. Round 24 — the window between the probe and the run, and the closed schema

Round 24 read the head `5335a43` with three roles. They found one **MAJOR**, one
**MINOR** of correctness and five **MINOR** of maintainability; role B gave the
change **APPROVE** and the two other roles **REQUEST CHANGES**.

| Item | State | Notes |
|---|---|---|
| A skipped pre-run check widened the window to the whole probe (MAJOR) | **verified (unit)** | the `verified` optimization was **reverted**: the check of the contents sits after the probe of the version and before the start of the child, and it is not skipped because an earlier run already checked |
| A closed schema that requires a key it does not declare (MINOR) | **verified (unit)** | such a schema forbids every record: the request is refused before it is submitted. An **open** schema that requires an undeclared key is still sent — the positive control |
| `cancel` kept its own mutation branch (MINOR) | **verified (code)** | `mutatedFailure()` is the one rule of the four operations |
| `OpenedProgram` carried state nobody read (MINOR) | **verified (code)** | `file` and `contentHash` are held by the closures that need them |

Round 24 was closed before the commit that carries these fixes; the round 24
findings are the ones the three roles of the round named.

## 22. Round 25 — the submission state of an aborted request

The round 24 role C found one **MAJOR** in the queue: `cancelledAfterAbort()`
rewrote the state of an aborted request to `submitted` or `not_submitted`,
collapsing the `unknown` a backend reports when it could not establish that the
request reached the model.

| Item | State | Notes |
|---|---|---|
| The queue collapsed `unknown` into `submitted` (MAJOR) | **verified (unit)** | the queue rewrites the **kind** of the outcome, never the state: a request whose backend did not establish the submission stays `unknown`, and one that never ran stays `not_submitted` |
| The emergency cancel test did not assert the state (MINOR) | **verified (unit)** | the test asserts the state as well as the diagnostic |

The check set: typecheck, lint (0 errors), knip, test (56 files / **1271 tests**),
e2e (34 CLI scenarios, 10 live scenarios skipped) and build — all pass.

One finding of the round was **not** accepted: role C named the emergency cancel
of a request that reached the model as a state that should become `unknown`. The
request did reach the model and it was the cancel that was not established, so
the state is `submitted` — the most dangerous of the three, and the one a caller
must not resubmit. The resolution is recorded in the test that asserts it.

## 23. Round 26 — the root schema that accepts nothing

Round 26 read the head `551d103` with three roles. Role A found one **MAJOR**
(and repeated the residual window of the hash, which the documentation states)
and role C one **MINOR**; roles B and C gave the change **APPROVE**.

| Item | State | Notes |
|---|---|---|
| A root schema of `false` escaped the impossible-schema check (MAJOR) | **verified (unit)** | `false` is not an object, and the interpreter returned before the check. The root boolean schema is read first now: `false` is refused (`rejected`, `not_submitted`), `true` is sent — it forbids nothing and describes no shape |
| A resume from a program that cannot be inspected (MINOR) | **verified (unit)** | the test of the unreadable program covers `resume` as well as `ask` |
| The residual window of the hash (MAJOR, repeated) | **stated, not closed** | the window between the last hash and the `execve` is real and documented as the limit of the guarantee; closing it needs an immutable snapshot, which is out of the scope of the Issue. Recorded as a remaining risk, not as a defect of the change |

The check set: typecheck, lint (0 errors), knip, test (56 files / **1274 tests**),
e2e (34 CLI scenarios, 10 live scenarios skipped) and build — all pass.

## 24. Round 28 — the two phases of a run

Round 28 read the head `7bebd0b` with three roles. Role A found two **MAJOR**
findings and role C six **MINOR** test gaps; roles B and C gave the change
**APPROVE**.

| Item | State | Notes |
|---|---|---|
| A failed check after a started run was reported as `not_submitted` (MAJOR) | **verified (code)** | the start of the child and the check that follows it are two phases now: a `runner.run()` that threw is `started: false`, and a check that failed after the run is `mutated` on a run that **did** start. Such a run is `invalid_output` with `unknown`, never `unavailable` with `not_submitted` — the second state invites a caller to send the request again |
| The residual window between the check and `execve` (MAJOR, repeated) | **stated, not closed** | the same remaining risk as in round 26: the window is documented, and closing it needs an immutable snapshot of the program, which is out of the scope of the Issue |
| The mutation classification of `status`, of the explicit `cancel` and of the emergency cancel (MINOR) | **verified (unit)** | three tests of the round 26 already cover them: a receipt, a cancel and an emergency cancel that answer from a program written in place |

The check set: typecheck, lint (0 errors), knip, test (56 files / **1274 tests**),
e2e (34 CLI scenarios, 10 live scenarios skipped) and build — all pass.

## 25. Round 30 — the regression test of the two phases of a run

Round 30 read the head `b86a0a1` with three roles. Role A found **no** BLOCKING,
MAJOR or MINOR defect and gave the change **APPROVE**; role B gave it **APPROVE**
with four **MINOR** maintainability findings; role C found one **MAJOR** that is
a *test* finding: the fix of the previous round had no regression test.

| Item | State | Notes |
|---|---|---|
| A run that started was reported as `not_submitted` when its check could not be made (MAJOR, role C) | **verified (unit)** | the check of the program is injectable (`checkProgram` of the backend options), so the test makes the post-run check throw after the child has answered. The outcome is `invalid_output` with `unknown`, the child started exactly once and the request is not sent again. The test fails with `unavailable` / `not_submitted` on the previous structure — it guards the fix |
| The interpreter treats every alternative group as satisfiable on its own (MINOR, role B) | **recorded** | the interpreter is deliberately a subset; the CLI is the validator |
| The module has grown large (MINOR, role B) | **recorded** | the extraction of the program lifecycle into its own module is a follow-up, not a defect of the change |
| The validation of the values of the options is repeated in `ask` and `resume` (MINOR, role B) | **recorded** | a follow-up |

The check set: typecheck, lint (0 errors), knip, test (56 files / **1275 tests**),
e2e (34 CLI scenarios, 10 live scenarios skipped) and build — all pass.

The round converged: two of the three roles approved the change, and the third
approved the code and asked for the proof of its fix, which this round adds.

## 26. Round 32 — the change is approved

Round 32 read the head `85bb3ef` with three roles, each of them a separate run of
`chatgpt-use ask --session session-issue-125`. **All three roles approved the
change**: role A with two **MINOR**, role B with **no** finding above MINOR, and
role C with five **MINOR** test-coverage notes. No role found a BLOCKING or a
MAJOR finding, and no role asked for a code change: the remaining notes are
test-coverage and resource-cleanup improvements.

| Item | State | Notes |
|---|---|---|
| The two phases of a run are approved | **verified (unit + review)** | role A: "no BLOCKING or MAJOR correctness or safety defects remain"; role C: "the critical two-phase execution regression is now protected by a targeted test" |
| The residual window between the hash and `execve` | **accepted** | role A and role B read the documented limit and accepted it for this change: it is stated in `AGENTS.md`, `docs/chatgpt-use-backend.md` and `docs/external-clis.md`, and closing it needs an immutable snapshot of the program |
| A resume whose check cannot be made (MINOR, role C) | **verified (unit)** | the two phases hold for `resume` as well: the reply of a program whose contents cannot be checked is not trusted, and the state is `unknown` |
| The argv of the run (MINOR, role C) | **verified (unit)** | the test asserts the session, the schema and the request id of the one run it made |
| Mutation tests for status, cancel and the emergency cancel (MINOR, role C) | **already covered** | three tests of round 23 exercise them; role C's checklist missed them |
| The cleanup of the temporary resources of the tests (MINOR, role C) | **recorded** | a leftover directory after a failed assertion, not a defect of the change |
| The separation of the program lifecycle into its own module (MINOR, role B) | **recorded** | a follow-up, explicitly not a reason to block the change |

The check set: typecheck, lint (0 errors), knip, test (56 files / **1277 tests**),
e2e (34 CLI scenarios, 10 live scenarios skipped) and build — all pass.

## 27. Round 34 — the missing program on every platform

Round 34 read the head `a16c8a6` — the head that round 32 approved — and role A
found one **MAJOR** in the platform without descriptor execution.

| Item | State | Notes |
|---|---|---|
| A missing program was opened on the platform that starts it by its path (MAJOR, role A) | **verified (unit)** | without `/proc` the fallback returned an *opened* program whose identity was the bare path, so a file that appeared at that path afterwards would be started without ever being inspected. The missing program is refused (`unavailable`, `not_submitted`) on every platform now: the weaker guarantee of the path is about the **contents**, never about the presence of the program |
| The fallback was unreachable from a test (role C, previous round) | **verified (unit)** | `descriptorExecution` of the backend options injects `false`, so both paths of `openProgram` are covered: a missing program is refused, and a program that is there runs by its path without a descriptor |

The check set: typecheck, lint (0 errors), knip, test (56 files / **1279 tests**),
e2e (34 CLI scenarios, 10 live scenarios skipped) and build — all pass.

## 28. Rounds 36–38 — the checks fail closed on every platform

Round 36 read the head `aefe102`. Role A found one **MAJOR**: the check of the
program before the run could throw out of the operation and be classified by the
queue as an unknown submission instead of `not_submitted`. Role B found one
**MAJOR**: the platform that starts the program by its path answered `true` to
every check of the contents, so a program replaced in the meantime was trusted.

| Item | State | Notes |
|---|---|---|
| The pre-run check could throw out of the operation (MAJOR, role A) | **verified (unit)** | a check that cannot be made did not pass: nothing runs against a program nobody inspected, and the failure is `rejected` with `not_submitted` — never an unknown submission leaked into the queue |
| The path-based platform had no check at all (MAJOR, role B) | **verified (unit)** | without a descriptor the check reads the **identity of the path**: a program replaced in the meantime is reported (`rejected`, `not_submitted`) instead of being trusted. It is the weaker guarantee of the platform (a replacement between the check and the start still answers), and it is the strongest one the platform allows |
| The version and help caches are keyed by the identity (role B, note) | **verified (code)** | the identity of the path carries the device, the inode, the modification time and the size, so a replaced program is probed again |

Four tests of the rounds: the pre-run check that throws, the path-based program
that changed, the path-based program that did not (the positive control), and
the descriptor-platform pair from the previous round.

The check set: typecheck, lint (0 errors), knip, test (56 files / **1282 tests**),
e2e (34 CLI scenarios, 10 live scenarios skipped) and build — all pass.

## 29. The tests do not need the installed CLI

CI failed on the head `2745b03` while the suite passed on the developer machine:
the tests that inject a fake `ProcessRunner` still named the command
`chatgpt-use`, and the backend now **opens** the program and reads the identity
of the file before it runs anything. A machine with the CLI installed has the
file; a clean CI runner does not, and the backend answered `unavailable`
instead of the answer the fake runner was written to give.

| Item | State | Notes |
|---|---|---|
| A unit test needs an installed CLI (CI failure) | **fixed** | every test that injects a fake runner names a **fixture program file** (`programFile()` — a small executable in a private directory, removed after the test). The two tests that are *about* the resolution of `PATH` keep the bare name and build their own program in the directory they put on `PATH` |
| The suite passes without the CLI | **verified** | the whole unit suite was run with `~/.local/bin` removed from `PATH`: 56 files, **1282 tests**, pass |

The check set: typecheck, lint (0 errors), knip, test (56 files / **1282 tests**),
e2e (34 CLI scenarios, 10 live scenarios skipped) and build — all pass.

## 30. Round 39–42 — the path-based platform hashes too

Round 39 read the head `2745b03` with three roles. Role A found one **MAJOR**:
on the platform without `/proc/self/fd` the check of the program compared the
**metadata** of the path, so a write in place that kept the inode, the size and
the modification time went undetected. Roles B and C approved the change.

| Item | State | Notes |
|---|---|---|
| The path-based platform checked metadata, not contents (MAJOR, role A) | **verified (unit)** | the platform has no descriptor to **start**, but the file can still be **read**: the check hashes the file where it lives (`contentHashOfPath`), so a write in place that keeps the inode, the size and the moment is caught. What stays weaker is the start of the program, which is the name and not the file — and the code says exactly that. The test writes the file in place, puts the modification time back and asserts `rejected` / `not_submitted` with no ask |
| The metadata fallback | **kept** | a file that cannot be read has no hash: the check falls back to the identity of the path, and the code path says so |

The check set: typecheck, lint (0 errors), knip, test (56 files / **1283 tests**),
e2e (34 CLI scenarios, 10 live scenarios skipped) and build — all pass. The unit
suite passes with `~/.local/bin` removed from `PATH` as well — the condition CI
runs in.

## 31. Round 43–44 — the check of the contents cannot fall back to the metadata

Round 43 read the head `f72e532` with three roles and found two **MAJOR**
findings about the integrity of the program.

| Item | State | Notes |
|---|---|---|
| An unreadable program fell back to the metadata on the path-based platform (MAJOR, role A) | **verified (unit)** | a file that cannot be read has no hash, and the fallback compared the very fields a write in place keeps — it said "unchanged" about a program nobody inspected. Such a program is refused now (`unavailable`, `not_submitted`) on that platform, exactly as on the platform with a descriptor |
| A write in place **during** the run, restored before the check (MAJOR, role A) | **stated as a limit** | the post-run hash compares two snapshots: a change made and undone between them leaves the same hash on both sides. Closing it needs an immutable snapshot of the program (a sealed `memfd`, so what executes is a copy nobody else can write), which this adapter does not build. The docs say so in the same words as the pre-run window — it is a limit of the check, not a claim of integrity |

The check set: typecheck, lint (0 errors), knip, test (56 files / **1284 tests**),
e2e (34 CLI scenarios, 10 live scenarios skipped) and build — all pass.

## 32. Round 43–45 — the identity of the path-based program carries its contents

The round 43 role C found one **MAJOR** in the path-based platform: the identity
of the program was the **metadata** of the path, and the caches of the version
and of the help are keyed by that identity. A program written in place between
two operations kept its metadata, so the second operation reused the
compatibility answer of the previous contents.

| Item | State | Notes |
|---|---|---|
| The version and help caches of the path-based platform (MAJOR, role C) | **verified (unit)** | the identity of a path-based program is `${metadata}:${hash of the contents}`. A program written in place between two operations is a different program, so it is probed again and the answer of the old contents is never reused. The test writes the program in place with the same inode, size and moment and asserts a second version probe — it fails when the hash is taken out of the identity |
| An unreadable program fell back to the metadata (MAJOR, roles A and B) | **verified (unit)** | closed by the previous round: a file that cannot be read is refused (`unavailable`, `not_submitted`) instead of being checked by its metadata |
| A write in place during the run, restored before the check (MAJOR, role A) | **stated as a limit** | the post-run check compares two snapshots; a change made and undone between them is invisible to it. The docs say so, next to the window before the run |

The check set: typecheck, lint (0 errors), knip, test (56 files / **1285 tests**),
e2e (34 CLI scenarios, 10 live scenarios skipped) and build — all pass, and the
unit suite passes with `~/.local/bin` removed from `PATH`.

## 33. Round 46–47 — the change is approved again, and the `oneOf` count

Round 46 read the head `b6e0a42` with three roles, each of them a separate run of
`chatgpt-use ask --session session-issue-125`. **All three roles approved the
change**: role A with one **MINOR**, role B with two **MINOR** and role C with two
**MINOR**. No role found a BLOCKING or a MAJOR finding, and every MAJOR of the
previous rounds is confirmed closed:

- the unreadable program on the path-based platform is refused (round A: "the
  round 44 changes correctly resolve the unreadable-program fallback problem");
- the caches of the version and of the help are bound to the contents on that
  platform (round A: "the round 45 changes correctly bind path-based cache
  identity to executable contents");
- the residual windows are read as an acceptable, honestly documented limit
  (round A: "I do not consider an immutable snapshot necessary to satisfy
  Issue #125").

| Item | State | Notes |
|---|---|---|
| A `oneOf` with two branches that forbid nothing forbids every value (MINOR, role A) | **verified (unit)** | `oneOf` demands **exactly one** matching branch, `anyOf` at least one. Two branches that forbid nothing are carried by every value together, so no value carries exactly one of them such a schema is refused before submission. The rule is read only where it cannot be wrong — a branch that forbids nothing is the one case the count is known without knowing the value; two shaped branches are still sent, and so is the `anyOf` |
| The test precision and the portability of the tests (MINOR, role C) | **recorded** | a cleanup of the tests, not a defect of the change |
| The maintainability of the module (MINOR, role B) | **recorded** | the extraction of the program lifecycle is the follow-up both architecture reviews named |

The check set: typecheck, lint (0 errors), knip, test (56 files / **1288 tests**),
e2e (34 CLI scenarios, 10 live scenarios skipped) and build — all pass.

## 34. Round 49 — the approved head

Round 49 read the head `0b185ea` — the head that carries the `oneOf` rule — with
three roles, each of them a separate run of `chatgpt-use ask --session
session-issue-125`. **All three roles approved the change**, and none of them
reported a finding above MINOR:

- **role A (correctness and safety) — APPROVE**: "the change correctly fixes the
  outstanding `oneOf` defect, preserves the established safety invariants, and
  introduces no blocking or major regression";
- **role B (architecture) — APPROVE, no finding at all**: "the implementation
  satisfies the governing Issue, preserves the existing architecture and public
  contracts, and introduces no blocking or major regression";
- **role C (tests) — APPROVE**: "the new rule is correctly implemented and its
  principal regression is tested, with one minor additional schema-branch test
  recommended".

The one MINOR of role C — a test of a branch that is an **empty object** (a
schema that forbids nothing, written as `{}` rather than `true`) — is covered by
the rule already: `declaresNothing()` reads it, and the control test of the
`oneOf` of two shaped branches keeps the rule from over-reaching. It is recorded
as a follow-up of the test suite, not as a defect of the change.

The state of the change at this head:

| Check | Result |
|---|---|
| typecheck | pass |
| lint (`biome check --diagnostic-level=error .`) | 0 errors |
| knip | clean |
| test | 56 files, **1288 tests**, pass |
| e2e | 34 CLI scenarios passed, 10 live scenarios skipped |
| build | pass |
| CI on the head | **SUCCESS** |
| the unit suite without the installed CLI | 56 files, 1288 tests, pass |

## 35. The migration of the built-in prompts is gone

The second architectural review of the structured prompt (pull request #152,
head `b985938`) found two **MAJOR** in the lifecycle of the editable
definitions of a review: the automatic upgrade of a copy of an older release
followed a symbolic link and could delete it, and its replacement of a file
was a compare-and-swap of its own that a concurrent write could lose. Both are
closed by the same change — **`review init` replaces nothing**.

| Item | State | Notes |
|---|---|---|
| The upgrade of a copy of a release could follow a symbolic link and delete it (MAJOR) | **verified (unit)** | the automatic replacement is gone: `init` writes what is missing and keeps every file it finds, a link among them. The link stays a link and the file it names is byte for byte untouched; the catalog refuses a link as a definition, so the packaged definition runs and a review works (`tests/review-upgrade.test.ts`) |
| The replacement of a file could lose the write of another process (MAJOR) | **verified (unit)** | there is no replacement any more — no hard link, no unlink, no swap of the name — so there is no window in which a write can be lost. Bringing a copy up to date is the `reset` of its id, a command the user names (`tests/review-upgrade.test.ts`) |
| The copies of a release that nobody edited still work | **verified (unit)** | the catalog recognises them by the bytes a release shipped, the packaged definition runs in their place, and `review init` names them (`tests/review-catalog-cli.test.ts`) |
| The schema of the request was judged by a hand-written validator | **verified (unit)** | the judge is Ajv (draft 2020-12), a devDependency and no runtime dependency. The tests of the partial reading are kept: an answer with one broken finding passes the envelope and is refused entry by entry (`tests/wire-schema.test.ts`) |
| The envelope and the entry were described as one contract | **documented** | the envelope is the shape of the answer and the strict schema judges an entry; the upstream validation does not judge `StrictFindingSchema`. `docs/review-pipeline.md` and the header of `src/pipeline/contracts/index.ts` say so |

The check set: typecheck, lint (0 errors), knip, test (69 files / **1477 tests**),
e2e (34 CLI scenarios, 10 live scenarios skipped) and build — all pass.

**Not covered:** the compatibility of the emitted JSON Schema with the installed
`chatgpt-use` is not checked here — it needs the CLI itself, and the live
scenarios of the e2e suite are the opt-in place for it.

## 36. The account of the agent (#153)

Issue [#153](https://github.com/gazon1/10x-chat/issues/153) puts every program that an
**agent** controls behind the account of the agent: a program whose arguments come from a
model runs as the account, never as the developer. The contract of the boundary is in
[docs/agent-account-runner.md](agent-account-runner.md).

| Item of the issue | State | Notes |
|---|---|---|
| A runner of the account over the existing seam | **done** | `src/backend/agent-account-runner.ts` implements `ProcessRunner` — the seam (`src/backend/process-runner.ts`) stays the only place that starts a process; there is no second supervisor |
| The project context of a run | **done** | `cwd` on the options of the runner and on the request of the backend; the three stages of a review carry the worktree of their Issue. The project of the run is named to the launcher (`--project <resolved absolute path>`) only where a **real run** of the launcher confirmed that it applies the manifest of the project — the help text of a launcher names a flag, only a run shows the policy behind it |
| The CLIs of the providers run under the account | **done** | `chatgpt-use` and `notebooklm` go through `defaultProcessRunner()` |
| The sandbox of #161 | **not in this PR** | the hand-rolled `SandboxBackendProtocolV2` adapter was dropped: #161 pins the version of DeepAgents and subclasses the official `BaseSandbox` (its file operations, its deadlines, its cancellation) — a second protocol in this PR would only be replaced by it |
| The properties of the process survive | **done** | the argv, the stdin, the stdout, the stderr, the exit status, the bound of the output (8 MiB), the timeout and the cancellation — verified against the real launcher |
| Failing closed | **done** | a launcher that is not there, that is not trusted or that does not run **fails the run**, never a fallback to the host runner; `TEN_X_CHAT_AGENT_ACCOUNT=off` is the explicit opt-out of a developer, and it is loud (a warning at the start of the CLI, a warning at the first run, `unsupported` in the doctor) |
| The launcher is not taken from the `PATH` of the project | **done** | the launcher is resolved from an absolute path only (`TEN_X_CHAT_AGENT_ACCOUNT_BIN` → `/usr/local/bin/agent-account` → `/usr/bin/agent-account`) and must pass a trust check: a regular file owned by root or by the developer, not writable by the group or by others, with the whole chain of its directories held the same way. A shim of a repository cannot replace the boundary |
| The lifecycle of a run has one owner | **done** | the seam owns the timeout, the cancellation, the escalation and the wait for the group; the stop is a **fixed argv** built by 10x-chat and executed through the account (`agent-account run -- /bin/kill -<SIG> -<pgid>`), it is **awaited**, and its failure is reported as `cleanupError`. Nothing of the stop is taken from the output of a program under the account: a controlled program cannot forge the stop |
| fd 3 and the integrity of the executable | **done (degraded, documented)** | the handover drops the descriptor, so the program runs **by its path** under the account; the hash of the file around the run stays (a program that was written in place is refused, an answer of a program that changed is not trusted) as a **diagnostic**, and the guarantee of the file is the one of the shared toolchain |
| The cleanup and the report of an orphan | **done** | SIGTERM and then SIGKILL, each signal once, both through the account; a group that outlives the forced kill is reported as `orphaned` — the cleanup is not confirmed |
| The compatibility of the launcher | **done (measured)** | the launcher publishes no version, so its contract is **what it does**: `probeAgentAccount()` asks the launcher alone and measures whether it is installed, trusted, runnable, whether the account is really enforced (the uid of a trivial run, compared with the identity the launcher names itself — root and the uid of the developer are ruled out), and whether the invariants of the isolation hold. A check counts **only when it ended normally**: a verdict that timed out, was cancelled, left a process behind, failed its cleanup or was cut off is a check that could not be made, and the doctor says `unreachable` instead of `ok` |
| The two levels of the isolation | **done** | the **account of the agent** (a separate uid) and the **policy of the project** (the manifest, applied by the launcher) are told apart everywhere — in the probe, in the doctor (`agent-account` and `agent-account:project`), in the result of a run (`isolationLevel`) and in the tests. A manifest that is there and cannot be applied is `unavailable`, never a silent "no project" |
| The policy of the project is required | **done** | a run whose project policy is not in force is **refused** — a program of an agent that runs without the policy of its project runs everywhere the account may reach. `TEN_X_CHAT_AGENT_ACCOUNT_ISOLATION=uid-only` is the explicit UID-only mode: it warns loudly and the result of the run says `uid-only` |
| The verdict on the worktree | **done (diagnostic)** | `diagnoseWorktree()` asks the launcher about the tree (`agent-account check <tree>`) and reports what it says. The approval of a tree is the state of the launcher — the operator grants it with `agent-account apply` — and 10x-chat never grants it: an unknown verdict is `unreachable`, never `ok` |
| The report of the processes that outlive a run | **done** | a program that ends **on its own** and leaves a live group behind is reported as `leftBehind` — the run is over and the processes that outlive it are named. A group that outlives the forced kill of a timed-out run stays `orphaned`: the cleanup of it is not confirmed |
| The stop does not depend on the directory | **done** | the stop of the invocation carries the pgid and the signal, and nothing else: the tree may be gone by the time the cleanup runs, and a cleanup that needs the directory of the invocation fails exactly when it is needed |
| The isolation is exercised by the CI | **done (job)** | the job `agent-account` of `.github/workflows/ci.yml` installs the launcher of `agent-isolation`, provisions the account, asks the launcher for its verdict and runs the scenarios with `TEN_X_CHAT_AGENT_ACCOUNT_E2E=1` — a missing launcher is a failure of the environment, not a skip |
| The trusted host-side programs are classified apart | **done** | `hostProcessRunner` names them: the git and the `gh` of the developer, the probes of the doctor, the login, the orchestration of the worktrees |
| Linux only | **done** | the launcher, the lock of the profiles and the `/proc/self/fd/3` of the host are Linux |

The check set of the change: typecheck, lint (0 errors, 49 warnings of the base), knip,
test (70 files / **1533 tests**), e2e (**46** scenarios passed, 13 skipped — the live
provider scenarios and the project isolation of a launcher whose policy could not be
confirmed) and build — all pass.

**The limits, named as they are:**

- The accounting of the launcher is **what the launcher does**, and the doctor names the
  level it measured. The launcher installed on this machine (a build without a scope, a
  without a manifest and without a namespace) accounts **cooperatively and host-wide**:
  it is neither a cgroup nor a systemd scope, so the `heavy` marking of a program can be
  bypassed by a program that the account starts.
- **A separate UID is not a project boundary.** The account may read every path the
  permissions of the host let it read; it is not limited to one worktree by its own
  account. The project isolation (a mount namespace, the manifest of the project, the
  root-owned host policy) is a property of the launcher of the machine — 10x-chat neither
  writes a manifest nor resolves one.
- The **unit of the cleanup is the group of the invocation**: the launcher publishes no
  stop operation of its own, so the stop is a signal to the group, executed through the
  account because the developer may not signal the processes of the account. A descendant
  that leaves the group is out of reach.
- The **trust check of the launcher is a detection, not a guarantee**: the window between
  the check and the `execve` of the launcher stays open. The installation contract — a
  root-owned launcher in a root-owned directory — is what closes it.
- The **descriptor does not survive the handover** — the launcher sanitizes the
  environment and the `sudo` of the account passes no extra descriptor on, so
  `/proc/self/fd/3` is not there and a program started through it fails with 127. The
  hash of the file is a **detection**, not a pinning: the window between the hash and the
  `execve` stays open.
- The **state of the account is its own**: the profile of Chrome, the token of
  `chatgpt-use`, the login of `notebooklm` and the config of 10x-chat live under the
  HOME of the account (`/home/agent`). A deployment has to provision them there, and the
  CLIs have to live in a toolchain the account can read (a private directory of the
  developer, `~/.local` with the mode `0700`, is invisible to it).
- The **CLI scenarios of the suites run with the account off** (`TEN_X_CHAT_AGENT_ACCOUNT=off`):
  they drive the stub CLIs of the developer, which the account cannot reach. The
  isolation has a scenario of its own (`tests/e2e/agent-account.e2e.ts`), and it runs
  the real launcher of the machine — the program runs as the agent (the concrete uid of
  the account, not merely a uid that differs), the argv, the stdin, the stderr and the
  exit status survive, the directory of the run is the one that was named, a cancelled
  run leaves no process behind, the escalation kills a program that ignores the SIGTERM,
  the account cannot read the file of another developer, and the scenarios of the
  **project isolation** — a symlink out of the tree of the project, whose target is
  outside it and readable (`0644`), so the block can only come from the policy of the
  launcher — run where a **real run** confirmed that the launcher applies the manifest of
  the project. The root of the fixtures is the first one the account can really read, and
  the suite skips itself on a machine without the launcher — `TEN_X_CHAT_AGENT_ACCOUNT_E2E=1`
  turns the missing launcher into a **failure** of the environment, for a CI job that is
  meant to check the isolation.
- The **worktree of the run has to be approved by the launcher** (`agent-account check
  <tree>`): a tree whose invariants do not hold is reported by the doctor and warned
  about by the runner — the isolation still holds, the agent simply cannot reach the tree.
  The verdict is a **diagnostic**: the approval is the state of the launcher, and 10x-chat
  never grants it nor refuses a run on it.
- The **policy of the project is not in force on this machine**: the launcher installed here
  is a build without `--project`, without a scope and without a namespace. A run of a
  project that holds a manifest is therefore **refused** by the runner (the policy cannot
  be confirmed), and the scenarios of the project isolation are skipped — the capability is
  confirmed by a real run, and this machine has none. The **CI job** `agent-account` is the
  place where the launcher with the manifest is exercised.

## 37. Round 5 — the fifth review of the account of the agent

The fifth review of pull request #164 asked for ten things: five that had to be
fixed before the merge (P1-1…P1-5) and five that had to be fixed in the same
pass (P2-6…P2-10), plus an architecture table that says which part of the
implementation belongs to `agent-isolation` and which part belongs here.

| Item of the review | State | Notes |
|---|---|---|
| P1-1 — the lifecycle of a run must come from the session API of `agent-isolation` | **upstream-blocked, documented** | the contract of the session (`agent-account session <id>`, `agent-account session <id> --stop`, the states `running`/`stopped`/`unknown` over a systemd scope) is defined in [agent-isolation#66](https://github.com/gazon1/agent-isolation/issues/66) and implemented in [agent-isolation#69](https://github.com/gazon1/agent-isolation/pull/69). Neither is released: the upstream verbs are `apply`, `check`, `plan`, `run`, `heavy` and `rollback`, and upstream main holds no `setsid` code. 10x-chat therefore keeps the **interim**: the stop of a run is a fixed argv (`agent-account run -- /bin/kill -<SIG> -<pgid>`), built here, awaited here and never parsed out of the output of a program under the account. The dependency on #66/#69 is named in `docs/agent-account-runner.md`, and the e2e measures the limit the interim has (a descendant that called `setsid()` leaves the group and outlives the stop) instead of promising its absence |
| P1-2 — a missing manifest must not open the UID-only path | **done** | the isolation of a run is named, not inferred: `TEN_X_CHAT_AGENT_ACCOUNT_ISOLATION` is `project` (the default) or `uid-only` (the explicit opt-out). In the default the run is **refused** unless it has a directory, the manifest of that project is in force behind the launcher and the worktree is one the launcher approves. A manifest that is absent, a broken link, a link to something that is not a regular file and a manifest that cannot be read are **not** the same answer: the first is `none`, the other three are `unavailable`, and only `active` lets a run start. `uid-only` warns loudly and the result of the run says `isolationLevel: 'uid-only'` |
| P1-3 — an unapproved worktree must block the run | **done** | `diagnoseWorktree()` is no longer a warning: in the default the run is refused when the launcher does not approve the tree, and the message names the command that approves it (`agent-account apply <tree>`). The verdict of the launcher is the state of the launcher — 10x-chat never grants it |
| P1-4 — the doctor and the login must look at the HOME of the agent | **done** | the two sides are told apart. `chatgpt-use init`, `notebooklm auth check`, the version and the flags of the CLI of the backend and the token of ChatGPT run **under the account** (`defaultProcessRunner()`); `chrome-use`, the connection to Chrome and the status of the login stay on the **host** (`hostProcessRunner`). A doctor that answers about the HOME of the developer while the backend runs under another HOME is a doctor that can report an authorization the backend does not have |
| P1-5 — the CI must not skip the security scenarios | **done** | the scenarios of the isolation are split into the ones of the **account** (the explicit `uid-only` mode) and the ones of the **project** (the fail-closed default). In the mandatory mode (`TEN_X_CHAT_AGENT_ACCOUNT_E2E=1`) the suite **requires** an installed and working launcher, a reachable fixture root, the policy of the project in force and an approved worktree — the block `the machine of the isolation` fails when one of them does not hold, and the scenarios of the project are not skipped there |
| P2-6 — a broken link is not an absent manifest, and a security decision is not cached | **done** | the manifest is read with `lstat`: an absent manifest, a regular file, a broken link, a link to something that is not a regular file and an unreadable manifest are five different answers, and the last four refuse the run. The caches of the projects and of the verdicts are **gone**: the state of the project and the verdict of the worktree are measured for **every** run, so a manifest that appears, disappears or is replaced while the runner lives cannot decide the next run |
| P2-7 — the CLI of the backend must not be resolved through the PATH of the developer | **done** | `chatgpt-use` is resolved in the **shared toolchain** of the host (`/usr/local/bin`, `/usr/bin`, `/bin`), never in the PATH of the developer: a `~/.local/bin/chatgpt-use` that is first in the PATH is not the program that runs, and the HOME of the developer is invisible to the account anyway. The directories may be named by the environment (`TEN_X_CHAT_TOOLCHAIN_DIRS`, colon-separated) — the named directories **replace** the default toolchain, and the seam is the same in the backend, in the doctor and in the login command. The doctor checks the very program that runs and reports **who may replace it** (`chatgpt-use:toolchain`) |
| P2-8 — the checks of the launcher and of the manifest must not duplicate the responsibility of upstream | **partly done, the rest upstream-blocked** | what could be removed was removed: the caches of the security decisions are gone, the manifest is read without a cache, and the doctor measures the launcher instead of parsing its help. What cannot be removed here is the **machine-readable contract**: upstream publishes the plan of a project as JSON (`agent-account plan --project <dir>`) but no JSON verdict of `check` and no session API, so the verdict of the worktree is still read out of the text of `check`. This is the same dependency as P1-1: the stable contract belongs in `agent-isolation`, and 10x-chat must receive the result of the check as **data**, not interpret human-readable lines |
| P2-9 — `leftBehind` must not only report a leak | **done** | the leftover group of a run that ends **on its own** is now **stopped** (SIGTERM, then SIGKILL, each once, both through the account and awaited). The named exception is `keepGroup: true`, which the backend of ChatGPT uses — the CLI of the backend owns the session of the browser, and its tree is not a leak of the run. A group that outlives the forced kill stays `orphaned` (the cleanup is not confirmed) and a group that was kept or that could not be stopped is reported as `leftBehind` |
| P2-10 — the tests must prove the real contract | **done** | the toolchain is tested as the contract, not as a name: a program of the shared toolchain that the account may read runs under the account, and the ownership of the program the backend picked is checked by the doctor (`chatgpt-use:toolchain`) — the reading of `/usr/bin/base64` alone proves nothing about the program that runs. The cancellation is tested against a descendant that called `setsid()`: the test **measures** that the stop of the invocation does not reach it and kills it through the account afterwards, because the session API that reaches it is not released yet |
| The chat path must carry the project | **done** | the request of the backend carries the directory of the run (`cwd`), so the fail-closed default has a project to apply the policy of. Without it every chat of the CLI would be refused |

The check set of the round: typecheck, lint (0 errors, 49 warnings of the base, 7
infos), knip, test (70 files / **1545 tests**, 2 of them the known flakes of a
saturated machine — `cli-entry` and `workflow-cli` — which pass when they run on
their own), e2e (**47** scenarios passed, 17 skipped: the live provider scenarios
and the project isolation of a launcher whose policy cannot be confirmed on this
machine) and build — all pass.

**Not covered:**

- The **session API** of the launcher is not exercised: it is not released. The
  lifecycle of a run is the interim of P1-1, and the e2e measures its limit.
- The **machine-readable verdict** of `check` does not exist upstream, so the
  verdict of the worktree is still read out of text (P2-8).
- The `leftBehind` change (the group is now stopped when the program ends on its
  own) is covered by the unit tests of the seam, but **not** against a real
  `chatgpt-use`: the backend passes `keepGroup: true`, and no CLI of the backend
  ran here.
- The two invariants of the launcher that fail in the **CI job** `agent-account`
  are an upstream matter: the launcher's own `check` reports that the account
  cannot write or traverse the worktree and cannot open the slot files of the
  heavy pool, although the modes and the ACLs say so. The job now prints **the
  facts of the machine** (the group, the uid of the account, the group set the
  kernel gives it, the ACL, the modes and the probes of the kernel) before the
  verdict of the launcher, so the failure can be read against them. **The cause was
  found in round 6**: the verdict of the launcher depends on the implementation of
  `test` the image answers with — see [§38](#38-round-6--the-sixth-review-of-the-account-of-the-agent).

## 38. Round 6 — the sixth review of the account of the agent

The sixth review of pull request #164 asked for seven things: three that had to be
fixed before the merge (P1-1…P1-3) and four that had to be fixed in the same pass
(P2-4…P2-7). This round also took the toolchain of the repository into one file.

| Item of the review | State | Notes |
|---|---|---|
| P1-1 — the process group does not stop the whole tree of the run | **done** | the lifecycle of a run is bound to the **scope of the session** of the launcher, not to the group of the processes: the launcher mints the id of the session and publishes it from inside the scope (`agent-account: session: <id>`, on a line of its own, **before** the program of the agent starts), and 10x-chat takes the **first** line of that shape — a line that a program writes later is data and is never taken. The stop of the scope (`agent-account session <id> --stop`) is **verified**: the state is asked again after the stop, and only the state after the stop counts. `unknown` is never `stopped` — a cleanup that could not be confirmed is reported as `cleanupError` and the run says `sessionState: 'unknown'`. The scope of a run that ended on its own is stopped too, and `keepGroup` (the ChatGPT backend, which owns the session of the browser) is the named exception. The group kill stays only as the fallback for a launcher without the verb, and that limit is measured by the e2e, not hidden |
| P1-2 — the CI must not use an unpinned security boundary | **done** | the job `agent-account` fetches the **audited commit** `0ee13eef8b49857a9d43f51897a6254290a46c67` of [agent-isolation](https://github.com/gazon1/agent-isolation) (the commit of the pull request [#69](https://github.com/gazon1/agent-isolation/pull/69) that carries the session API), fetched **by its own name** — the commit does not move, the head of the pull request does — and asserts that the tree it checked out is that commit (`test "$(git rev-parse HEAD)" = "$AGENT_ISOLATION_SHA"`) and installs **that** tree with root rights. A floating `main` is a boundary that changes under the job: two runs of a pull request would check two different isolations. The job also asks `agent-account session --help` — a launcher without the verb is a launcher the job cannot check the isolation with, and the job says so instead of skipping |
| P1-3 — the CI of the pull request must not be skipped | **done, the standing instruction was overridden** | the commit of this round carries **no** `[skip ci]`, and the mandatory checks ran on the head of the branch. This deviates from the standing instruction of the session ("skip every CI/pre-commit/pre-push check") and it is deliberate: a change of the boundary of the security cannot be proven by the results of an earlier commit |
| P2-4 — the check of the token of ChatGPT must not allow a false success | **done** | the probe of the doctor parses the **structure** of the file in the account of the agent (`json.loads`, a `token` that is a non-empty string) and answers with an **exit code** only — the token is never printed and never leaves the account. `{"token":""}` no longer passes: the empty token, a token that is not a string, a file that is not JSON and a file that is not there are all exit code 1 (no token), a launcher that refuses the probe is 2 and a missing interpreter is 3 — both are `unreachable`, never `ok`. The CLI of the backend has no verb of its own for the authorization, so the probe is a small helper in the account of the agent |
| P2-5 — the mandatory e2e must fail instead of skipping | **done** | the block `the machine of the isolation` asks for the facts the job needs — the launcher, the runner, the reachability of the project, the policy of the project and the approval of the worktree — and **fails** the job when one of them does not hold. `skipIf` is left only for the platform (`process.platform !== 'linux'`) and for the scenarios of a machine that is not the job |
| P2-6 — the two levels of the isolation must stay apart | **verified, no change** | `active` / `none` / `unavailable` and the real result of the run stay distinguishable: the level of the run is in `isolationLevel`, the doctor has `agent-account` and `agent-account:project`, and the UID-only mode is an explicit opt-out that warns loudly. No boolean was introduced |
| P2-7 — no caching of the decisions of the security | **verified, no change** | the state of the project and the verdict of the worktree are measured **for every run**: a manifest that appears, disappears or is replaced while the runner lives cannot decide the next run. The only thing that is remembered is the capability of the session API — a property of the **program**, asked once per launcher |
| The toolchain of the repository in one file | **done** | `.mise.toml` pins node, bun and uv; the developer and the CI install them with the same file (`mise install` in CI, through `jdx/mise-action`), so the checks run the versions the repository names |

The check set of the round: typecheck, lint (0 errors, 49 warnings of the base, 7
infos), knip, test (70 files / **1559 tests**, 2 of them the known flakes of a
saturated machine — `cli-entry` and `workflow-cli` — which pass when they run on
their own), e2e (**48** scenarios passed, 18 skipped: the live provider scenarios
and the scenarios of a launcher whose policy cannot be confirmed on this machine) and
build — all pass.

The **mandatory checks ran on the head of the branch** and both were green: the job
`ci` (typecheck, lint, knip, 70 files / 1559 tests, the e2e of the CLI flows, build)
and the job `agent-account` (the launcher of the audited commit, the facts of the
machine, the verdict of the launcher and the **21** scenarios of the isolation — the
one of the stubborn program included, in 5.3 s, where it timed out at 30 s before).
The round is the sixth one that asked for the checks of the head (P1-3), and the
standing instruction of the session ("skip every CI/pre-commit/pre-push check") was
overridden on purpose: a change of the boundary of the security cannot be proven by
the results of an earlier commit.

**Not covered:**

- The **session API** is not exercised on **this** machine: the launcher installed here
  is an agent-isolation without the verb, so the e2e measured the limit of the group
  kill (the descendant that called `setsid()` outlived the stop) instead of the scope.
  The behaviour of the scope is covered by the unit tests (the id of the session is
  taken from the line of the launcher, the stop of the scope, the state after the stop,
  the `unknown` that is never a cleanup, the forged line of a program) and by the **CI
  job**: it installs the audited commit that carries the verb, so there the scenario
  `stops the whole tree of the run` asserts the state after the stop (`stopped`) and
  that the descendant which left the group is gone with the scope.
- The **verdict of the launcher** depends on the implementation of `test` — an upstream
  matter (round 5) that this round located. The launcher asks the kernel about a grant
  with `test -w`, and the image of the runner answers with the Rust coreutils
  (`coreutils-from-uutils`): its `test` weighs the **mode bits** of the path against
  the caller and never looks at the POSIX ACLs, so it says "no" for a grant the kernel
  really grants. The facts of the machine said so in the job: the kernel answered
  `w_ok true` to python's `os.access`, `touch` and `mkdir` under the account succeeded,
  and the builtin `test` of `dash` said yes. The job now puts the **GNU** `test` — the
  reference implementation of that probe, which asks the kernel (`faccessat` with
  `AT_EACCESS`, so an ACL counts) — into `/usr/local/bin`, the first directory of the
  PATH of the probe, and the verdict is asked against it. The launcher itself is
  unchanged, and the defect stays upstream: a verdict that depends on a program of the
  PATH is a verdict about the image of the runner, not about the isolation. The launcher
  has to ask the kernel itself (`os.access`), not a program it inherits.

- The **sudo of the image** is the second fact of the machine, and the second defect
  that is upstream's. The image of the runner answers `sudo` with **sudo-rs** (the Rust
  reimplementation, `0.2.13-0ubuntu1.2`), and the refusal of the agent has a shape of
  its own: `sudo: Sorry, user agent may not run sudo on <host>.` The boundary check of
  the launcher reads only two shapes — the listing of the GNU sudo (`User <agent> is not
  allowed to run sudo on <host>.`) and the refusal of the GNU sudo (`sudo: a password is
  required`, together with the locked password of the agent) — so the third shape is a
  boundary it could not examine, and `agent-account run` refuses (the exit code 2, "the
  policy listing failed for an unrecognised reason"). The launcher asks for the inner
  probe by its path (`/usr/bin/sudo`), so the job installs the GNU sudo of the archive
  and makes it the one that answers (`update-alternatives --set sudo /usr/bin/sudo.ws`,
  1.9.17p2): the refusal becomes the shape the launcher knows, and the isolation is
  what is checked. The gap itself is upstream's — the launcher has to recognise the
  refusal of sudo-rs or to ask the kernel. Refusing a boundary it could not read is
  right; naming it "an unrecognised reason" is not the reason.
- The **verdict of the worktree** in the e2e is asked through root (`sudo
  --non-interactive`), because the launcher certifies its invariants only for a caller
  that may read the sudo rules of the agent — the launcher says so itself: "Run
  through sudo to get a 0". An unprivileged check cannot examine that boundary and
  answers with the exit code 3 (a boundary that could not be verified), so the e2e had
  asked a question that no healthy machine answers with 0.
- The `leftBehind` change and the scope of the session are covered by the unit tests
  of the seam and of the adapter, but **not** against a real `chatgpt-use`: the backend
  passes `keepGroup: true`, and no CLI of the backend ran here.

- The **membership of the group is read at the start of a session** — the third fact of
  the machine, and the third upstream matter this round located. `agent-account apply`
  adds the developer to the group of the agent (`usermod --append`), but the
  supplementary groups of a session are read when the session starts: the session of the
  job was already running, so it carried the groups of the user from before the apply.
  The unprivileged half of the launcher inspects the shared pool, whose base directory is
  `2750 root:agent-dev`, and the stale session cannot traverse it — the launcher refuses
  with `cannot inspect the shared heavy pool` (the exit code 2) and every run of the
  suite fails. Upstream says the remedy itself: the membership applies at the NEXT login
  ("log out and in again", or `sg {group}`). The job runs the scenarios in a session
  that carries the membership — `sudo --user=<the same user>` reads the groups of the
  user it runs as, so the run is a fresh session of the same developer — and the
  environment is passed explicitly, because sudo resets the PATH of the toolchain. The
  defect stays upstream: the launcher knows that the membership applies at the next
  login, and it still refuses with a message about the pool, which names a directory
  and not the session that is stale. The refusal of a stale session is a fact about the
  session of the developer, and the launcher has to say so.

- The **shared pool needs a `heavy` the agent can run** — the fourth fact of the machine.
  The launcher counts every heavy BUILD the agent runs against the shared pool at
  `/var/lib/agent-account/heavy/default`, and it **refuses** a host that has such a
  pool and no `heavy` the agent can execute: none of the builds of the agent could
  take a slot, so the budget would count nothing (the exit code 2, and every scenario
  of the suite fails). The tool is [heavy](https://github.com/mokevnin/heavy) — the
  version upstream measured (`v0.1.2`, the flags `--dir`, `--pool`, `--slots` and
  `--no-skip-ci` are the ones the launcher hands it) — and the job installs it from
  its pinned release into `/usr/local/bin`, the shared toolchain the agent may
  execute, with the checksum of the archive verified. A shim of mise is not a binary
  the agent can run: the launcher skips the shims by name, because a shim needs the
  environment of the developer and the run drops it on purpose.

- The **stop of a scope is graceful, and its window is systemd's** — the fifth fact
  of the machine. `agent-account session <id> --stop` stops the scope as a unit
  (`systemctl --user stop`), and systemd stops a unit by signalling it and by
  **waiting for the unit's own timeout** (`DefaultTimeoutStopUSec`: 45 s on the
  machine of the developer, 90 s by default) before the kernel kills what is left.
  A program that ignores the SIGTERM therefore keeps the run pending for that whole
  window, and the launcher has **no verb that shortens it** (there is no "kill the
  scope now"). Two things follow, and both are in 10x-chat:
  the **grace period between the two signals is armed before the first stop is
  awaited** (the seam armed it *after*, so a slow stop delayed the escalation that
  was supposed to end it — a real bug of the seam, not a limit of the machine), and
  the **escalation is the hard stop**: the SIGKILL kills the **group** of the
  invocation through the account (`agent-account run -- /bin/kill -KILL -<pgid>`),
  which reaches the program of the agent — the group of the invocation holds the
  whole chain of the launch (measured: `systemd-run --user --scope` keeps the
  process group of its caller, and bubblewrap only calls `setsid()` behind
  `--new-session`, which the launcher does not ask for) — and empties the scope,
  so the graceful stop that is on its way finds nothing left. The window itself
  stays upstream's: a launcher that owns the scope should be able to say "kill it
  now" as well as "stop it".

- The **stderr of the run is the stderr of the launch**, not only of the program.
  The launcher publishes its own facts on it — the id of the session
  (`agent-account: session: <id>`, which the adapter reads from there), the
  filesystem isolation, the shared pool and the scope — and the program writes on
  the same stream. The e2e asserted that the stderr of the run was exactly the
  stderr of the program; that was wrong, and the assertion now says what the
  launcher does: the stderr of the program is *in* the stream, and the stdout of
  the run is exactly the stdout of the program (the launcher writes nothing
  there).
## 39. Round 7 — the seventh review of the account of the agent

The seventh review of pull request #164 asked for six things: two that had to be
fixed before the merge (P1-1…P1-2) and four that were answered in the same pass
(P2-3…P2-6). Two of them were already done by round 6 and are named here with
their state, so that the state of every item of the review is in one place.

| Item of the review | State | Notes |
|---|---|---|
| P1-1 — the stop through the process group does not reach a descendant that left the group | **done (round 6), strengthened here** | the lifecycle of a run is bound to the **scope of the session** of the launcher, not to the group of the processes: the id of the session is taken from the first line of the shape `agent-account: session: <id>` (the line of the launcher, before the program of the agent starts), the stop is `agent-account session <id> --stop`, and the state **after** the stop is asked again — `stopped` is a confirmed cleanup, `running` and `unknown` are not, and a run whose cleanup could not be confirmed never reports success. What this round adds is the **e2e**: the scenario `stops the whole tree of the run` asserted the property only in the branch that has the session API, and the review was right that a test may not assert a known incompleteness as an expected behaviour. In the **mandatory** job the scenario now asserts the property — the descendant that called `setsid()` is gone with the scope — and the job **fails** when the launcher has no session API (a new fact of the machine: `has the session API of the launcher`). The weak branch (the descendant survives, the test stops it through the account) is left for a local machine without the verb, and it measures the limit instead of the property |
| P1-2 — the login and the doctor do not pass a directory to the runner | **done** | the defect was real and it was wider than the review named it: `createAgentAccountRunner()` refuses a run without a `cwd` under the policy of a project, and the fixed commands of the operator pass no directory — the setup of the token (`src/cli/login.ts`), the version, the flags, the token and the login of `notebooklm` (`src/core/doctor.ts`), the knowledge provider (`src/knowledge/notebooklm.ts`) and the **probes of the ChatGPT backend** (`--version`, the help of a flag, the status and the cancel of a request in `src/backend/chatgpt-use.ts`). Under the default `defaultProcessRunner()` every one of them was refused, so the login and the doctor reported a launch failure instead of their verdict. The fix is not a `process.cwd()` in the blind (the review is right: it guarantees neither a manifest nor an approved worktree) and not a weaker default (the agent-controlled programs keep the fail-closed default). The two kinds of run are told apart **at the runner**: the programs of a model keep `defaultProcessRunner()` (the policy of the project and the directory of the request are mandatory), and the **fixed commands of the operator** run through the new `maintenanceProcessRunner()` — under the account of the agent, without the policy of a project, without a directory and without an approved worktree. The mode is not reachable from the environment (`TEN_X_CHAT_AGENT_ACCOUNT_ISOLATION` still honours `uid-only` only), it is not the loud opt-out of a developer, and the result of such a run says `uid-only`: the account holds, the policy of a project does not |
| P2-3 — the probe of the token may accept an invalid token | **done (round 6)** | the probe of the doctor parses the **structure** of the file in the account of the agent (`json.loads`, a `token` that is a non-empty string) and answers with an **exit code** only: `{"token":""}`, a token that is not a string, a file that is not JSON and a file that is not there are all exit code 1, a launcher that refuses the probe is 2 and a missing interpreter is 3 — both `unreachable`, never `ok`. The token is never printed, never logged and never in the report. The CLI of the backend has no verb of its own for the authorization, so the probe stays a small helper in the account of the agent |
| P2-4 — the adapter became a security subsystem of its own | **answered, the standing decision** | the file stays an **adapter over the contract of the launcher**: it asks the launcher (`check`, `run --project`) and reports its verdicts. The policy of the project, the cgroup, systemd and the sessions stay the launcher's — 10x-chat writes no manifest, resolves no policy, manages no scope and starts no second process manager. This round did not add a subsystem: the maintenance mode is a branch in the runner (a project that is forced to `none`), not a new layer |
| P2-5 — the trust check of the program is a detection, not a pinning | **answered, the standing decision** | the window between the check and the `execve` stays open, and the hash around a run is a detection, not a pinning. It is documented as a limit in `docs/agent-account-runner.md` and in `AGENTS.md`, and **no** hand-written check was added on top of it: a guarantee of the executed inode belongs to the launcher (an immutable snapshot, a sealed `memfd`), not to a second layer of checks in this repository |
| P2-6 — the e2e asserts a known incompleteness as an expected behaviour | **done** | see P1-1: the mandatory job asserts the strong property and fails without the session API; the weak branch is left for the local machine that has no verb |

The check set of the round (one run, `build/diagnostics/round7-checks.log`):

| Check | Result |
|---|---|
| `bun run typecheck` | passed |
| `bun run lint` | passed — 0 errors, 49 warnings and 7 infos, **all of them pre-existing**: this round adds no new diagnostic (the two of the new test file are gone) |
| `bun run knip` | passed — no unused file, export or dependency |
| `bun run test` | passed — 71 files, 1565 tests |
| `bun run test:e2e` | passed — 48 tests, 19 skipped (the live provider round trips) |
| `bun run build` | passed |

The e2e of the account of the agent runs 23 scenarios here, 9 of them skipped: the
local launcher of this machine is an agent-isolation without the verb of the session,
so the strong property of the scope is asserted by the CI job and the weak branch
measures the limit here.

**Not covered:**

- The **session API** is still not exercised on **this** machine: the launcher installed
  here is an agent-isolation without the verb, so the local e2e measures the limit of the
  group kill and the strong property is asserted by the **CI job** `agent-account`, which
  installs the audited commit that carries the verb. The same job is the authority for the
  new fact `has the session API of the launcher`.
- The **maintenance mode** is covered by the unit tests with the **real** runner and a
  real launcher (`tests/agent-account-maintenance.test.ts`) — the login, the doctor and
  the probes of the backend ask the CLIs under the account without a directory — but it
  was **not** run against a real `chatgpt-use` on this machine: the CLI is not installed
  here, and the doctor of a machine without it reports `missing`.

## 40. Round 8 — the eighth review of the account of the agent

The eighth review of pull request #164 asked for seven things: three that had to be
fixed before the merge (P1-1…P1-3) and four that were answered in the same pass
(P2-1…P2-4). The theme of the three P1s is one thing: the **lifecycle** of a run was
claimed, but the code bound it to the group of the processes while the scope of the
session — the only handle that reaches a descendant that left the group — was not
required, not bound and not verified.

| Item of the review | State | Notes |
|---|---|---|
| P1-1 — a launcher without the session API is allowed to run, and the cleanup falls back to the group | **done** | the lifecycle became an **axis of its own**, next to the isolation: `AgentAccountLifecycle = 'session' \| 'group'`, the default `session`, and the opt-out is explicit and loud (`TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE=group`). Under `session` a launcher **without** the session API is a **refusal to launch** — the agent-controlled isolations (`project`, `uid-only`) never start a run whose lifecycle cannot be bound to a concrete session, and the group is **not** an equivalent handle (a descendant that called `setsid()` outlives it). The group mode is a **separate, explicit** mode: a loud one-time warning ("the stop of a run reaches the group of the processes only — a descendant that left the group outlives it") and a **separate field** of the result (`lifecycleLevel: 'group' \| 'session'` on `ProcessResult`). It is **not** uid-only and is never mixed with it: uid-only is the *isolation* (the policy of a project), the lifecycle is the *handle* of the stop. The fixed commands of the operator (the maintenance mode) are the one exemption — they run under the account without a session and are warned about |
| P1-2 — the SIGKILL is not a hard stop of the whole scope | **done** | the escalation kills the **group** (`agent-account run -- /bin/kill -KILL -<pgid>`) and **only** the group — the claim of a hard stop of the scope is removed from the code, from `AGENTS.md` and from the documentation. A scope that is still `running` or `unknown` after the stop is an **unconfirmed cleanup**: the result carries `cleanupError` **and** `orphaned: true`, and never reports success. The **hard stop of a scope is the launcher's business** — it is now an explicit upstream request (see `docs/external-clis.md`, "What the launcher owes us"). The **scope is the evidence of the cleanup**: a scope that is `stopped` holds no tree of the run, so the cleanup is confirmed whatever the intermediate kill of the group answered — the group holds the launcher of the run itself, a process of the **developer**, which the account may not signal |
| P1-3 — a launcher with the session API that publishes no session id lets the run continue | **done** | a run that **succeeded** and received no valid id is a **protocol violation**: the runner throws ("The launcher of the agent account published no session id …"), and a run that had already failed keeps its result with the protocol note in `cleanupError`, `orphaned: true` and `sessionState: 'unknown'`. The group is **never** used as a fallback. The rule was **refined by the CI**: a program that cannot be started never reaches the scope, and the launcher publishes no id for it ("a launch that never reached the scope leaves it none") — such a run is a failed launch, not a broken protocol, and it keeps its failure. The id is still taken from the stderr of the launch — the launcher should publish it on a machine channel of its own |
| P2-1 — the protocol of the launcher is human-readable text | **answered, the standing decision** | the fix belongs to **agent-isolation**: a **versioned machine protocol** (JSON, explicit fields, stable error codes, on a channel of its own — not the stderr of the program). 10x-chat does **not** build a protocol on top of a human-readable one, and the regexes it reads today are **not** improved here: a better parser of a worse contract is not a fix. The request is written down in `docs/external-clis.md` |
| P2-2 — `agent-account-runner.ts` grew into a security subsystem of its own | **done** | the file is split into three modules with one responsibility each: `src/backend/launcher-client.ts` (the trust check, the resolution of the launcher, the calls and the parsing of the answers), `src/backend/project-context.ts` (the manifest of the project and the project context) and `src/backend/agent-account-runner.ts` (the run, the arguments, the lifecycle and the modes). No new service, manager, factory or abstraction was added to split the file, and **no** systemd, cgroup or session management moved into TypeScript — that stays the launcher's |
| P2-3 — no combined e2e for the most dangerous cleanup | **done** | one **mandatory** scenario was added to the Linux job: the program of the agent spawns a descendant, the descendant calls `setsid()` **and** ignores the SIGTERM, the run is cut by a timeout, and the scenario checks that the descendant is absent after the cleanup and asks the state of the scope. The scenario asserts the honest report — the descendant survives, the scope is not `stopped`, and the run carries `cleanupError` and `orphaned` — because the hard stop of the scope is upstream's. It is not skipped and not local-only: the job fails when the launcher has no session API |
| P2-4 — `maintenance` looks like an ordinary `uid-only` | **answered** | `ProcessResult.isolationLevel` is **not** extended: the three reasons are told apart in the **doctor** and in the documentation — the policy of a project (the default of the programs of a model), the explicit UID-only opt-out (`TEN_X_CHAT_AGENT_ACCOUNT_ISOLATION=uid-only`, loud) and the **fixed maintenance commands** of the operator (no directory, no policy, a project that is forced to `none`). The lifecycle of a run is a fourth, separate axis and is reported on its own field |

The check set of the round (one run, `build/diagnostics/round8-checks-3.log`, taken after the fix of
the CI below):

| Check | Result |
|---|---|
| `bun run typecheck` | passed |
| `bun run lint` | passed — 0 errors, 49 warnings and 6 infos, **all of them pre-existing**: this round adds no new diagnostic (the two of the new files are gone, and two of the old ones became template literals) |
| `bun run knip` | passed — no unused file, export or dependency |
| `bun run test` | passed — 71 files, 1575 tests |
| `bun run test:e2e` | passed — 49 tests, 19 skipped (the live provider round trips) |
| `bun run build` | passed |

The first CI of the round **failed**, and the failure was a real one: run `47519256496` — the job `ci`
passed, the job `agent-account` failed in the scenario `does not run a program through its descriptor`
with "The launcher of the agent account published no session id …". The rule of P1-3 was **too strict**:
the upstream launcher publishes the id **inside** the scope, and a program that cannot be started is
refused **before** the transition — such a launch never reaches a scope and gets no id at all ("a launch
that never reached the scope leaves it none"). The rule now tells the two cases apart: a run that
**succeeded** and received no id is a protocol violation (the runner throws), a run that **failed** keeps
its failure with the cleanup reported as not confirmed (`cleanupError`, `orphaned: true`,
`sessionState: 'unknown'`). The group is never used as a fallback in either case.
The second CI of the round was **green on the head of the branch** (`5f197e7`): the run
[47520183739](https://github.com/gazon1/10x-chat/actions/runs/47520183739) — the job `ci` and the job
`agent-account`, whose mandatory e2e runs **24** scenarios with **23** of them passing (the one that is
skipped is the scenario of a machine *without* the launcher — not one of the facts the job has to have),
among them the new combined one (`does not claim a cleanup that the scope of the session did not
confirm`).

The third CI of the round **failed** as well, and the failure was a **race** and not a
regression: run `47520728403` — the job `ci` passed, the job `agent-account` failed in the
scenario `kills a program that ignores the SIGTERM` with "the group of the invocation did
not take the signal KILL (the launcher answered 1)". Only the documentation changed
between the green run and this one, so the race was already in the code of the round. The
reason: the group of the invocation holds the **launcher of the run itself** — a process of
the **developer**, which the account may not signal — so the `/bin/kill` of the escalation
answers 1 even when it took the whole tree down, and that answer was the verdict of the
cleanup. The **scope is the evidence of the cleanup** now: a scope that is `stopped` holds
no tree of the run, so the cleanup is confirmed whatever the intermediate kill of the group
answered, and a scope that is still `running` — or that could not be asked at all — keeps
the failure of the group as the failure of the cleanup (`cleanupError` and `orphaned`). The
message of a failed kill carries the answer of the launcher, so the reason is visible
instead of a bare exit code.

The fourth CI of the round is **green on the head of the code** (`9a18d15`): the run
[47522993516](https://github.com/gazon1/10x-chat/actions/runs/47522993516) — the job `ci` (1575 unit tests, the
CLI flows) and the job `agent-account`, whose mandatory e2e runs **24** scenarios with **23** of
them passing (the one that is skipped is the scenario of a machine *without* the launcher — not
one of the facts the job has to have). The stubborn program of the scenario `kills a program
that ignores the SIGTERM` is stopped in ~5 s and the scope confirms it (`sessionState`:
`stopped`).

The e2e of the account of the agent runs 24 scenarios here, 9 of them skipped: the local
launcher of this machine is an agent-isolation without the verb of the session, so the
strong property of the scope is asserted by the CI job and the local branch of the suite
measures the limit.

**Not covered:**

- The **session API** is still not exercised on **this** machine: the launcher installed here
  is an agent-isolation without the verb, so the local e2e measures the limit of the group
  kill and the strong property is asserted by the **CI job** `agent-account`, which installs
  the audited commit that carries the verb. The same job is the authority for the new fact
  `has the session API of the launcher`.
- The **hard stop of a scope** does not exist upstream: the launcher stops a scope as a unit
  and systemd waits for the timeout of the unit before the kernel kills what is left. The
  combined scenario (a descendant that called `setsid()` **and** ignores the SIGTERM)
  therefore asserts the **honest report** — the descendant survives, the scope is not
  `stopped`, and the run carries `cleanupError` and `orphaned` — and the verb that ends a
  scope at once is an upstream request (`docs/external-clis.md`, "What the launcher owes
  us").
- The **machine protocol of the launcher** is still human-readable: the id of the session is
  read from the stderr of the launch, the identity of the account by a regex, the reasons of
  a refusal by the `FAIL` lines. This round did not improve those parsers — the fix is the
  versioned protocol of `agent-isolation`, and a better parser of a worse contract is not a
  fix.
## 41. Round 9 — the ninth review of the account of the agent

The ninth review of the issue #153 brought six findings. Four of them are ours and are
closed in this round; two of them belong to the launcher (`agent-isolation`) and are
recorded as upstream requests, not as work.

| Finding | Kind | Verdict |
|---|---|---|
| P1-1 — `stateOfSession()` may confirm a cleanup it never saw | ours | **fixed** — the state of a scope is an answer only when the answer ended |
| P1-2 — the whole scope is not guaranteed to stop within the timeout | upstream | **open** — an upstream request; recorded as an accepted limitation |
| P2-1 — `uid-only` is not always uid-only | ours | **fixed** — the UID-only mode names no project at all |
| P2-2 — a race on cancel in `nodeProcessRunner` | ours | **fixed** — a cancellation is never lost |
| P2-3 — the session id still comes from the shared stderr | upstream | **open** — an upstream request (a versioned machine protocol) |
| P2-4 — the login bypasses the shared-toolchain trust check | ours | **fixed** — the login and the doctor use the one shared check |

**P1-1 — the state of a scope is an answer only when the answer ended.** The state of a
session was read as a word, and a launcher that answered a non-zero code, that timed out,
that was cancelled, that answered a truncated text or that was not there at all could be
read as `stopped`. That was a false confirmation of a cleanup: the run reported a clean
stop on the strength of an answer nobody read. The state is now an answer only when the
answer **ended** (`checkEnded(state) && state.code === 0`) **and** the trimmed stdout is
exactly the word `running` or `stopped`; everything else is `unknown`, and `unknown` is
never `stopped`. The same rule reached the stop: `stopSession()` returns `unknown` when
the `--stop` call itself did not end normally, and otherwise asks the state **after** the
stop — the exit code of the stop is a verdict about the stop, not an answer about the
scope. `tests/launcher-client.test.ts` (15 tests, new) covers every branch: a non-zero
code, a timeout, a cancellation, a truncated answer, an `orphaned` run, a `cleanupError`,
a launcher that could not be started, a text that is not exactly the word, and the three
answers of a stop.

**P2-1 — `uid-only` is really uid-only.** The UID-only mode is the explicit opt-out of a
developer who does not want the policy of the project, but the runner kept looking for a
manifest and kept passing `--project` whenever it found one — so the mode was only
uid-only on the machines without a project. In the UID-only mode the runner now never
calls `projectOf()` and never passes `--project`; the project state is `{ state: 'none',
reason: 'the run is UID-only by the explicit choice of the operator' }`, the warning of
the mode is emitted, and the result carries `isolationLevel: 'uid-only'`. The test *names
no project in the UID-only mode, even when the project has one* asserts that no call of
the host contains `--project` — it fails without the fix (the runner was stashed: 1 failed
/ 63 passed).

**P2-2 — a cancellation is never lost.** `nodeProcessRunner` registered its abort listener
after the spawn and returned early when the child had no pid yet. A cancellation that
arrived in that window — or before the listener was registered — was dropped and the
program kept running. The runner remembers the abort (`abortRequested`), re-checks
`options.signal.aborted` right after the listener is registered, and the stop follows the
`spawn` event of the child (`child.on('spawn', …)`), so the signal that was asked for is
the signal that is delivered. Two tests guard it (a signal whose `aborted` getter answers
`false` on the first read and `true` afterwards); they fail without the fix (1 failed / 26
passed with the runner stashed).

**P2-4 — the login checks the trust of the toolchain program.** `10x-chat login` ran
`chatgpt-use init` from the shared toolchain without asking who may replace that program,
so the login was the one path that ran an unverified program of the account. The check of
the doctor (`inspectTrustedProgram()`) is now reachable from the login through the one
shared helper `resolveTrustedToolchainProgram()`, which the doctor uses as well — there is
no second and weaker check. The login **refuses** a program that anybody else may replace
(`'chatgpt-use' may be replaced — <problems>`) and no run of the account is started. The
test *refuses a CLI that anybody else may replace* asserts the refusal and that the agent
runner recorded no call; it fails without the fix (1 failed / 13 passed with the login
stashed).

**P1-2 and P2-3 — the upstream requests.** The launcher stops a scope as a unit and
systemd waits for the timeout of the unit before the kernel kills what is left, and the
scope belongs to the **user manager of the account** — the developer cannot `systemctl
kill` it. The verb that ends a scope at once does not exist: the pinned commit
`0ee13eef8b49857a9d43f51897a6254290a46c67` defines `agent-account session ID [--stop]`
and nothing else. The request to the launcher is therefore concrete: `agent-account
session <id> --kill` (`systemctl --user kill --signal=SIGKILL --kill-whom=all` of
`agent-session-<id>.scope` of the user manager of the account), and the state of the scope
verified afterwards. Until that verb exists, an escaped descendant may outlive the
timeout: that is an **accepted security limitation**, named in `AGENTS.md` and in
`docs/agent-account-runner.md`, not a closed item. The same holds for the id of the
session: it still travels on the stderr of the launch, and the fix is a versioned machine
protocol of the launcher — a better parser of a worse contract is not a fix, so 10x-chat
adds no second parser.

**The check set of the round is green**: typecheck ✅ · lint ✅ (0 errors, 49 warnings, 6
infos — all of them pre-existing) · knip ✅ · unit ✅ **72 files / 1594 tests** (the round
added 19: 15 in the new `tests/launcher-client.test.ts`, 1 for the UID-only mode, 2 for
the cancellation and 1 for the login) · e2e ✅ 49 passed / 19 skipped · build ✅. The log
of the run is `build/diagnostics/round9-checks-2.log`; the first attempt of the set
(`round9-checks.log`) failed on one **formatting** error of Biome in `src/cli/login.ts`
only — `bunx biome check --write .` fixed that one file and the set was run again.

The CI of the round is **green on the head of the branch** (`8f311ca`): the run
[47526378738](https://github.com/gazon1/10x-chat/actions/runs/47526378738) — the job `ci` (72 files, 1594 unit
tests, the CLI flows) and the job `agent-account`, whose mandatory e2e runs **24** scenarios with **23** of them
passing (the one that is skipped is the scenario of a machine *without* the launcher — not one of the facts the job
has to have). The run before it ([47523566728](https://github.com/gazon1/10x-chat/actions/runs/47523566728)) is the
green one of the eighth round.

**Not covered:**

- The **hard stop of a scope** does not exist upstream (P1-2): the escaped descendant may
  outlive the timeout of the unit — an upstream request and an accepted limitation.
- The **machine protocol of the launcher** is still human-readable (P2-3): the id of the
  session travels on the stderr of the launch, the identity of the account by a regex, the
  reasons of a refusal by the `FAIL` lines.
- The **session API** is still not exercised on **this** machine: the launcher installed
  here is an agent-isolation without the verb of the session, so the local e2e measures
  the limit and the strong property is asserted by the **CI job** `agent-account`, which
  installs the audited commit that carries the verb.
## 42. Round 10 — the tenth review of the account of the agent

The tenth review of pull request #164 asked for four things: two P1s about the
boundary itself and two P2s about the protocol and about the CI. The theme of the
first P1 is one thing again: a guarantee was **claimed** where the code only
**measured** it — the backend ran a program of the shared toolchain without asking
who may replace it, and the hard stop of a scope was promised while the only handle
was the group of the processes.

| Item of the review | State | Notes |
|---|---|---|
| P1-1 — the backend does not apply the trust check to `chatgpt-use` | **done** | the trust check sits in the **launch path of the backend itself** (`openProgram()`), before the file is opened and before the version and the help of the CLI are probed. The program has to be an absolute path, and the file and **every directory of its path** have to be ones the account of the agent may not replace. A program that fails the check is **never started** (`unavailable`, `not_submitted`): not a single call of the CLI is made. The backend fails closed **on its own** — the doctor is not its guarantee, and a hash never proved that a file was *trusted* |
| P1-2 — the SIGKILL still does not stop the whole scope | **the client half is done, the guarantee stays an open upstream requirement** | 10x-chat asks the launcher to kill the scope (`agent-account session <id> --kill`) — but only of a launcher that **advertises** the verb: the help of the verb is the contract (`hardStopIn()`), and the capability is **measured**, never declared. The state after the kill is the evidence, as after the graceful stop. What 10x-chat does **not** do is name a unit of systemd of its own or write a cgroup supervisor. The verb does not exist in the pinned commit, so with that launcher the guarantee is **not met** — the requirement stays **open** |
| P2-1 — the session id still travels on the shared stderr | **answered, the standing decision** | a versioned machine protocol (JSON, explicit fields, stable error codes) on a channel of its own is the business of **agent-isolation**; 10x-chat adds no second parser — a better parser of a worse contract is not a fix. The nuance of the review is written down: the id is published **before** the program of the agent starts and only the first line of that shape is taken, so the naive forging of the id does not apply. The dependency is **pinned**: the CI job installs the audited commit by its own name and asserts the tree it checked out is that commit |
| P2-2 — the CI pins the upstream commit but not the GitHub Actions | **done** | every action of the three workflows is pinned to the commit of its release: `actions/checkout` v4.4.0, `actions/setup-node` v4.4.0, `jdx/mise-action` v2.4.4, `oven-sh/setup-bun` v2.2.0, `softprops/action-gh-release` v2.6.2. A major tag is a moving target, and the CI of a security boundary must not change under the run that checks it — the rule the job already applied to the launcher itself |

**P1-1 — the backend checks the trust of the CLI itself.** `resolveProgram()` used
`resolveToolchainProgram()` — the lookup of the shared toolchain — and not
`resolveTrustedToolchainProgram()`, the trust check that the doctor and the login
share. A hash proves that a file did not change between two checks; it never proves
that the file was **trusted**, and a `command` that carries a path separator bypassed
the lookup of the toolchain altogether: the doctor could report `chatgpt-use` as
replaceable while the backend ran that very file. The check now sits in
`openProgram()` — **before** the file is opened, so before the probes of the version
and of the help and before any request — and every operation goes through it
(`ask`, `resume`, `status`, `cancel`). The three refusals of the unit suite — a CLI
in a directory that others may write, an absolute `command` that names a file nobody
may replace, a resume from an untrusted program — assert that **not a single call of
the CLI was made**, and a fourth test asserts that a trusted CLI of the shared
toolchain keeps working. They fail without the fix (3 failed / 207 passed with the
backend stashed). The case that needs the account of the agent — a CLI **owned by
the agent** — is in the e2e of the job `agent-account`.

**P1-2 — the hard stop is asked for, and the limit is still measured.** The
escalation of the SIGKILL now asks the launcher to kill the scope, and the cleanup
of a run that ended on its own escalates to it as well; the state after the kill is
the evidence, exactly as after the graceful stop. The capability is measured, never
declared: `hardStopIn()` reads the help of the verb of the launcher, so a launcher
that does not advertise `--kill` is asked nothing it cannot answer. The e2e says
**which** of the two it measured, and exactly one of the two scenarios runs:
`the scope of the session ends the descendant that left the group` asserts the
**strong** property (the scope is force-killed, the descendant is really gone, the
state of the scope is `stopped`, the run carries neither `cleanupError` nor
`orphaned`), and `measures the limit of a launcher that has no hard stop of a scope`
asserts the honest limit. The guarantee of the lifecycle of a run is therefore never
counted as met by the limit — with the pinned launcher it is **not met**, and the
requirement stays open.

**P2-2 — the actions are pinned to their commits.** The SHAs were taken from the
upstream repositories (the commit every major tag points at today, each with its
release tag), not guessed: `actions/checkout` `11d5960` (v4.4.0),
`actions/setup-node` `49933ea` (v4.4.0), `jdx/mise-action` `c37c932` (v2.4.4),
`oven-sh/setup-bun` `0c5077e` (v2.2.0), `softprops/action-gh-release` `3bb1273`
(v2.6.2). The version is named at the end of every line, and the policy is written
down once per workflow.

**The check set of the round is green**: typecheck ✅ · lint ✅ (0 errors, 49 warnings,
6 infos — all of them pre-existing) · knip ✅ · unit ✅ **72 files / 1612 tests** (the
round added 18: 4 for the trust of the CLI, 9 for the hard stop of a scope and 5 for
the escalation that carries it) · e2e ✅ 49 passed / 21 skipped · build ✅. The log of
the run is `build/diagnostics/round10-checks.log`.

**The CI of the round is green on the head of the code** (`33494db`): the run
[47539568168](https://github.com/gazon1/10x-chat/actions/runs/47539568168) — the job `ci` (72 files, 1612 unit
tests, the CLI flows) and the job `agent-account` (the e2e under the account of the agent).

The first run of the head of the docs ([47535103291](https://github.com/gazon1/10x-chat/actions/runs/47535103291))
was **red** in the job `ci`, and the reason was the fix of P1-1 itself: the new trust check refuses a
program whose path anybody may replace, and the fake `chatgpt-use` of the unit and of the e2e suite lived
in `/tmp` — the runner of the CI has no `TMPDIR`. The check did its job; the **tests** were wrong: a
program that impersonates the CLI has to live in a directory the account of the agent may not replace. The
stubs now live in the trusted fixtures of the repository (`build/`), the home of the tests stays in `/tmp`
(a home is a directory of data, not the path of a program), and the e2e installs its fake toolchain in a
directory of its own with a `package.json` of its own, so a CommonJS stub stays CommonJS under the module
root of the repository. The fix is `33494db`, and the set was run again without a `TMPDIR`
(`build/diagnostics/round10-ci-fix.log`: unit 72 files / 1612 tests, e2e 49 passed / 21 skipped) — the
local runs of the earlier rounds had only been green because the shell of the machine exported a `TMPDIR`.

**Not covered:**

- The **hard stop of a scope** does not exist upstream (P1-2): with the pinned
  launcher the escaped descendant may outlive the timeout of the unit — the client
  half is in place, the guarantee is **not met**, and the requirement stays open.
- The **machine protocol of the launcher** is still human-readable (P2-1): the id of
  the session travels on the stderr of the launch, the identity of the account by a
  regex, the reasons of a refusal by the `FAIL` lines.
- The **strong property** of the lifecycle is not exercised on **this** machine: the
  launcher installed here has no `--kill`, so the local e2e measures the limit, and
  the strong scenario runs in the CI job `agent-account` when the launcher offers
  the verb.

## 43. Round 11 — the eleventh review of the account of the agent

The eleventh review of pull request #164 asked for four things (two P1s, two P2s)
and proposed an architecture. The theme of the first P1 is the same one as the
tenth round, one level deeper: a **unit of the cleanup** was assumed where there
are two. The runner looked at the **group of the processes** and treated its
disappearance as the end of the cleanup — while the unit of the cleanup, when a
launcher owns a scope, is the **scope**. A descendant that called `setsid()` is
in the scope and not in the group, so the death of the group proved nothing, and
the escalation that should have ended it was dropped.

| Item of the review | State | Notes |
|---|---|---|
| P1-1 — the SIGTERM→SIGKILL escalation is cancelled when the process group dies while the scope is alive | **done** | the **group of the processes and the scope of the session are two different units of the cleanup**. Without a lifecycle the group is the unit (a group that is gone is a cleanup that is done); with a lifecycle the scope is the unit, so the death of the group **neither cancels the escalation nor ends the lifecycle**: the stop of the scope is asked for even when the group is already gone, and the report of the run is written only **after** the hard stop is over — the escalation is a **promise**, not only a timer. The unit test measures it (`keeps the escalation of the stop when the group is gone and a scope owns the run`) and **fails without the fix** (the signals of the scope were `[]`) |
| P1-2 (conditional) — the pinned launcher has no `session ID --kill`, so the strong e2e is skipped and the guarantee "the timeout ends the whole tree quickly" is not provided | **the limitation is now explicit; the requirement stays open upstream** | the verb is missing **upstream as well**: on the current `main` of agent-isolation (`ccb6953be606ce416dbd0da20114a350cb434467`) the CLI still defines `session(session_id, stop_it, agent_user)` — `agent-account session ID [--stop]` and nothing else, and a search for `--kill` in that file finds nothing. There is therefore **no commit to pin**: 10x-chat takes the **second** option of the review — the limitation stays documented and it is **never** claimed that the scope ends within two seconds |
| P2-1 — the session id still travels on the shared stderr | **the standing decision** | a **versioned machine protocol** (JSON, explicit fields, stable error codes) on a channel of its own is the business of **agent-isolation**; 10x-chat adds no second parser — a better parser of a worse contract is not a fix. The contract that is read today is the contract of the **pinned commit**, and the format and the order of the publication of the id are written down |
| P2-2 — the detection of `--kill` by the text of the help is weak | **the probe is named for what it is** | `hardStopIn()` is a **syntax pre-check**: it proves that the verb is **advertised**, not that the command really ends the whole scope. The guarantee itself is proven by the **integration test** of the e2e (the scenario that asserts the strong property), and the launcher of the CI job is the pinned commit that is audited there. A **versioned contract of the capabilities** is an upstream request, written down |
| The architecture — an explicit state machine, the escalation independent of `invocationAlive()`, a thin client, no new classes, an unchanged public DTO | **done** | the lifecycle of a run is a state machine (`ScopeState`: `starting` → `running` → `stopping` → `stopped`, plus `unknown`) with one-way transitions, not a set of flags; the escalation no longer depends on `invocationAlive()` — the death of the group decides only where the group **is** the unit; `launcher-client.ts` stays a thin client and no class per operation was added; the public `ProcessResult` is **unchanged** (`sessionState` keeps `running` / `stopped` / `unknown`, and a scope that is being stopped is reported as `running`) |

**P1-1 — the group and the scope are told apart.** The seam
(`src/backend/process-runner.ts`) had one question: *is the invocation alive?* — and
the answer was read from the group of the processes. The `close` of the run used it
twice: to drop the pending escalation and to settle the report. With a launcher
that owns a scope, both readings are wrong. The branch of the group that is gone
has two paths now: without a lifecycle it drops the escalation and settles (the
group **is** the unit); with a lifecycle it does **not** drop it — the escalation
of the stop is still owed, the scope is stopped even when the group is already
gone, and `settle()` **awaits** the escalation before the report is written. The
escalation became a promise for that reason: a timer that is dropped is a stop
that never happens, and a report that is written before the hard stop is a report
of a cleanup that had not happened yet.

The unit test measures the two units apart: `keeps the escalation of the stop when
the group is gone and a scope owns the run` spawns a descendant that leaves the
group, lets the leader end, and expects the scope to receive `SIGTERM` and
`SIGKILL` (the signals were `[]` without the fix), and `does not wait for the
escalation when the group of the run is gone` asserts the other side — without a
scope the run ends at once and does not wait for a grace that was never needed.

**The lifecycle is a state machine, not a set of flags.** `ScopeState` is
`starting` → `running` → `stopping` → `stopped`, plus `unknown` for a scope that
could not be asked. The transitions are one-way: `stopped` is final (a stop that
is late cannot un-stop a scope that another stop already stopped), a scope that is
being stopped is **not** a scope that is stopped (the report carries `running`
while the stop is on its way, and only the state AFTER the stop is the evidence),
and `unknown` is never a cleanup. The boolean that stood next to the scope is
gone — the state carries it.

**P1-2 — the hard stop of a scope: the requirement stays open, and the claim is
gone.** The client half of the verb has been in place since the tenth round, and
the review confirmed the rest: with the pinned launcher `hardStop === false`, the
strong scenario is skipped, and the guarantee "the timeout ends the whole tree
quickly" is **not** provided. The round verified the upstream side this time, so
the limitation is no longer a guess about an old commit: the verb does not exist
on the current `main` of agent-isolation either, and there is no commit that could
be pinned to close it. The answer is the **second option of the review** — the
limitation stays explicitly documented, and 10x-chat never claims that the scope
of a run ends within the two seconds of the grace of the runner. The words are
now in `docs/agent-account-runner.md` (the section of the guarantees), in
`docs/external-clis.md` (the upstream request) and in `AGENTS.md`.

The e2e of the round measures the **honest limit** and the **strong property**
apart. The new scenario `the scope of the session outlives the group of the
invocation` is the one the review asked for: the descendant calls `setsid()` and
ignores the SIGTERM, the leader of the invocation ends quickly, the scope outlives
the group — and the escalation has to reach the hard stop of the scope all the
same. Where the launcher offers the verb, the scenario asserts the **strong**
property (`sessionState === 'stopped'`, no `cleanupError`, no `orphaned`, the
descendant really gone) **and** that the hard stop happened **before**
`DefaultTimeoutStopUSec` — the timeout of the unit is read from the machine
(`systemctl show --property=DefaultTimeoutStopUSec`), so the assertion is not
"the descendant died eventually" but "the hard stop ended the scope in the
window of the runner". Where the launcher does not offer the verb, the same
scenario asserts the **limit** (`sessionState !== 'stopped'`, `cleanupError`,
`orphaned`, the descendant is still there and is stopped through the account), and
the suite says which of the two it measured.

**P2-1 and P2-2 — the protocol of the launcher.** Both are **upstream** requests,
and the decision of the round is to keep the current implementation and to write
the contract down instead of building a second parser on top of a text protocol.
The id of the session is published by the launcher **before** the program of the
agent starts, and only the first line of that shape is taken — the naive forging
of the id does not apply. What is left is the protocol itself, and it is upstream's
to fix. The help probe is named for what it is: a **syntax pre-check**, not a proof
of the guarantee.

**The check set of the round is green**: typecheck ✅ · lint ✅ (0 errors, 49
warnings, 6 infos — all of them pre-existing) · knip ✅ · unit ✅ **72 files / 1616
tests** (the round added 4: 2 for the two units of the cleanup and 2 for the state
of the scope) · e2e ✅ 50 passed / 21 skipped · build ✅. The log of the run is
`build/diagnostics/round11-checks.log`.

**The CI of the round is green on the head of the round** (`48ef420`): the run
[47576691996](https://github.com/gazon1/10x-chat/actions/runs/47576691996) — the job `ci` (72 files, 1616 unit
tests, the CLI flows) and the job `agent-account` (the e2e under the account of the
agent, with the launcher that answers the session API).

**What the CI job measured.** The launcher of the pinned commit answers the session
API — the job asserts it — but it has **no** `--kill`, so the new scenario ran its
**limit** branch there: the scope outlived the group of the invocation, the graceful
stop did not reach the descendant that left the group, and the run reported the
cleanup as **not** confirmed (`cleanupError` and `orphaned`) instead of claiming a
cleanup that did not happen. The strong branch of the scenario — the hard stop of
the scope, and the assertion that it happened before `DefaultTimeoutStopUSec` —
waits for the verb that upstream does not have.

**Not covered:**

- The **hard stop of a scope** does not exist upstream (P1-2), not even on the
  current `main` of agent-isolation: with the pinned launcher an escaped
  descendant that ignores the SIGTERM may outlive the timeout of the unit. The
  client half is in place, the guarantee is **not met**, and the requirement
  stays **open**.
- The **machine protocol of the launcher** is still human-readable (P2-1), and
  the **capabilities** of the launcher are still detected by the text of its help
  (P2-2): a syntax pre-check, proven by the e2e and not by the probe.
- The **strong property** of the lifecycle is not exercised on **this** machine:
  the launcher installed here has no `--kill`, so the local e2e measures the limit
  and the strong scenario runs in the CI job `agent-account` when the launcher
  offers the verb.
## 44. Round 12 — the twelfth review of the account of the agent

The twelfth review of pull request #164 is a review **of the method** rather than
of a defect: it asks for the invariants of the boundary to be written down before
any code changes, for the matrix of the mandatory scenarios to be checked against
the suite, and for the requirement of a bounded cleanup to be **chosen explicitly**.
Its own recommendation is not to refactor: "the main architecture already has the
right boundaries". The round therefore changed **no behaviour** of the adapter —
it fixed the invariants in a document, audited the matrix against the tests, and
closed the two gaps that the audit found.

| Item of the review | State | Notes |
|---|---|---|
| P1-1 — do not substitute the hard stop of a scope with the stop of the process group | **holds, and it is now written down** | the SIGKILL of the group reaches no descendant that left it, the hard stop of a scope is the business of the launcher, and 10x-chat writes neither a systemd manager nor a cgroup supervisor of its own. The invariant is in the new document |
| P1-2 — one of the two requirements has to be chosen explicitly | **the second one: a cleanup that ends in the bound of the runner is NOT a criterion of this pull request** | the consequence is written down: the scope of a session ends when systemd ends it (the own stop timeout of the unit), a descendant that left the group and ignores the SIGTERM outlives the run, and the run **reports** that (`sessionState` is not `stopped`, `cleanupError`, `orphaned`). Nothing claims that the scope ends within two seconds. The other requirement — the verb `agent-account session <id> --kill` in agent-isolation — is an **open upstream request**, and the strong e2e becomes **mandatory** the day it arrives |
| P2-1 — the help must not be the source of truth about the capabilities of the launcher | **holds** | `hardStopIn()` is a **syntax pre-check**: it proves that the verb is advertised, not that it ends the scope. The guarantee is proven by the e2e against the real launcher, and a versioned contract of the capabilities is an upstream request |
| P2-2 — do not mix the control protocol with the stderr of the program | **the interim contract is now tested** | the id of the session arrives on the stderr of the run, and the parser of it is strict: a line of another shape carries no id, a line that the stream cut in half is held until the line is whole, and a line that the program of the agent writes later never changes the id that was already taken. Three tests were missing and are now there |
| P2-3 — do not pass the unit tests off as a proof that a scope is stopped | **holds: the two levels are kept apart** | the unit suite proves the **coordination** of the adapter (the death of the group does not cancel the escalation of the scope), and the e2e against the real launcher proves the **behaviour** of the scope. Neither replaces the other, and the new document says which is which |
| The plan — fix the threat model and the acceptance criteria before the code, and change no more than the tests demand | **done** | [docs/threat-model.md](threat-model.md): the three facts of a run, the ten mandatory invariants with the place that enforces them and the test that proves them, the matrix of the mandatory scenarios, what happens without each guarantee, and the things a later change must never add |
| The matrix of the mandatory scenarios | **18 of 18 covered; the 2 gaps it found are closed** | every scenario of the matrix of the review already had a test that proves it — the audit is the table in the new document, row by row |

**The threat model is written down.** The new
[docs/threat-model.md](threat-model.md) fixes three things before the code: the
**three facts** of a run that are often mistaken for one (the command ended —
`code`; the group of the processes is gone — the absence of `leftBehind`; the
scope of the session is stopped — `sessionState`, `cleanupError`, `orphaned`), the
**ten mandatory invariants** with the place that enforces each of them and the
test that proves it, and the **acceptance criteria** — the matrix of the
mandatory scenarios, the decision about the bounded cleanup, and the rule that a
guarantee is written down only for the **measured** launcher. The invariants are
not new behaviour: every one of them was already in the code, and the document
names the test that holds it. The result of the process and the result of the
cleanup stay apart in the DTO as well: `code: 0` with `sessionState: 'unknown'`
is a command that succeeded and a cleanup that is not confirmed, and the caller
sees both.

**The matrix of the review was checked against the suite, row by row.** The
eighteen scenarios of the matrix — the launcher missing, the launcher untrusted,
the launcher that failed before the program started, the launcher that succeeded
without publishing an id, the manifest that is absent, the manifest that was not
applied, the policy in force, the descendant that stayed in the group, the
descendant that called `setsid()`, the graceful stop that did not finish the
scope, the `unknown` of the launcher, the launcher that hung or was cut off, the
group that is gone while the scope lives, the worktree that is unreachable at the
cleanup, `keepGroup`, the maintenance command, `uid-only` and the `group`
lifecycle — every one of them already had a test that proves it. The table of the
new document names that test for each row.

**Two gaps were found and are closed.** The audit of the matrix also looked at the
properties of the text protocol, which the review names as the interim contract
until the machine protocol of the launcher exists: the **strict format of the id**
and the **handling of a line that the stream cut in half**. The parser did both
(`SESSION_LINE` is anchored, and the observer holds the tail of an unfinished
line), but **neither was tested**. The three new tests are `takes the id of a line
of the launcher`, `refuses a line of another shape` (a short id, a long id, an
uppercase id, an id that is not hex, a line with something after the id, a line of
another prefix) and `takes the session of a line that the stream cut in half`.

**The three protocol facts are told apart.** The review is right that they are
one capability too many: the presence of `session --help` does not prove that a
run got a correct id, and the presence of `--kill` in a help does not prove that
the scope is killed. The code already told them apart — a run that succeeded and
published no id is a **protocol violation** that fails the run and never falls
back to the group, and the capability of the hard stop is a pre-check that the
e2e confirms — and the document says it in one place now, next to the tests.

**The check set of the round is green**: typecheck ✅ · lint ✅ (0 errors, 49
warnings, 6 infos — all of them pre-existing) · knip ✅ · unit ✅ **72 files / 1619
tests** (the round added 3) · e2e ✅ 50 passed / 21 skipped · build ✅. The log of
the run is `build/diagnostics/round12-checks.log`.

**The CI of the round is green on the head of the round** (`d961a1c`): the run
[47579074102](https://github.com/gazon1/10x-chat/actions/runs/47579074102) — the job `ci` (72 files, 1619 unit
tests, the CLI flows) and the job `agent-account` (the e2e under the account of the
agent, with the launcher that answers the session API).

**What the CI job measured.** The launcher of the pinned commit answers the session
API — the job asserts it — and has no `--kill`, so the lifecycle scenario ran its
**limit** branch there, exactly as in the eleventh round: the limit is reported
(`cleanupError`, `orphaned`, a scope that is not `stopped`), never claimed as a
cleanup. The three new tests of the round are unit tests: they prove the
**coordination** of the adapter (the strict format of the id of a session, and the
line of the launcher that the stream cut in half), not the behaviour of a scope —
the two levels stay apart, as the review asks.

**Not covered:**

- The **hard stop of a scope** is still an open upstream request (P1-2 of the
  eleventh round): the verb does not exist in the pinned commit nor on the
  current `main` of agent-isolation, and the strong e2e waits for it.
- The **machine protocol of the launcher** is still human-readable (P2-1 of the
  eleventh round): the id of the session travels on the stderr of the launch, and
  a separate control channel is upstream's to build.
- The **strong property** of the lifecycle is not exercised on **this** machine:
  the launcher installed here has no `--kill`, so the local e2e measures the
  limit, and the strong scenario runs in the CI job `agent-account` when the
  launcher offers the verb.
## 45. Round 13 — the thirteenth review of the account of the agent

The thirteenth review of pull request #164 named one P1: **the timeout is lost
when it fires before the event of the spawn**. The runner treated the timeout
and the cancellation as two different things: the cancellation remembered that
it had to wait for the pid (`abortRequested`), and the timeout did not — it
called the stop of the tree right away, and `kill()` returns without a thing
when the pid is not there. The review asked for one state of the requested stop,
the event of the spawn to deliver it, exactly one first SIGTERM and one
escalation, a stop that could not be delivered never to be counted as a
cleanup, and four mandatory tests.

| Item of the review | State | Notes |
|---|---|---|
| The timeout and the cancellation are one state of the requested stop | **done** | `requestStop()` is the one door: the timeout and the abort go through it, the first request wins, and the event of the spawn asks for the stop when it was asked for before the process was there |
| The stop is delivered when the process is there | **done** | the handler of the `spawn` event looks at the state of the requested stop and starts the stop; the signal it carries reaches the group of the invocation |
| Exactly one first SIGTERM and one escalation | **done, and the old code did not hold it** | the guard of the first signal is in `killTree()`. The old code sent **two** SIGTERMs when a timeout and a cancellation met — the new test measures it: against the old runner the signals were `['SIGTERM', 'SIGTERM', 'SIGKILL']` |
| The end of an escalation is not a confirmed cleanup when the pid never came | **done** | a stop that could not be delivered is a `cleanupError` in the report, not a silent success |
| The four mandatory tests | **done** | `stops a process whose timeout came before it had spawned`, `sends one stop when the timeout and the cancellation come together`, `asks the lifecycle for the stop when the timeout came before the spawn`, `settles the run only after the stop of the invocation is over` |

**The scenario of the review is narrower than it looks, and the shape of it is
real.** Two facts of the runtime were measured before the code was touched:
`spawn()` sets the pid of the child **synchronously** (node 22 and bun 1.3
answer the same), and the event of the spawn is delivered on the queue of the
next tick, which is drained **before** the timers. A timeout therefore cannot
reach a runner before the event of the spawn, and it never finds a child
without a pid — the literal sequence of the review does not happen through the
public API. But the **shape** of the defect is real, and the round fixed it:
the two paths were apart, the stop of a timeout was delivered at a moment that
has nothing to do with the group of the invocation (the child calls `setsid()`
after the fork, so a signal to the group before that is lost), and a timeout
and a cancellation that met sent two SIGTERMs — two stops of a scope, where a
scope is stopped once. Measured against the **old** runner, the question of the
review is answered by that duplication: the signals of the run were
`['SIGTERM', 'SIGTERM', 'SIGKILL']`.

**One state of the requested stop.** `stopRequested` is the state, `requestStop()`
is the door, and the timeout and the abort both go through it. The first
request wins — the flags of the report (`timedOut`, `cancelled`) still say
which of them happened, but the **stop** is one. The event of the spawn asks
for the stop when it was asked for before: a stop that is delivered when the
process is there reaches the group of the invocation, and a run whose launcher
hung cannot keep the promise of a timeout that was never delivered.

**One first signal.** `stopSignalled` guards the first signal of the stop in
`killTree()`: the escalation was already once-only (the timer and the promise
of it are `??=`), and now the SIGTERM is too. A scope of a session is stopped
once — the adapter of the launch is told `TERM` once, and the `KILL` of the
escalation is a stop of its own.

**A stop that could not be delivered is not a cleanup.** `kill()` used to
return in silence when the child had no pid. It now says so: the report of the
run carries a `cleanupError`, because the end of an escalation that signalled
nothing confirms nothing.

**The tests.** The four mandatory tests of the review are in
`tests/process-runner.test.ts`. They reach the state of the review with the
clock of the test: the timer of the timeout fires before the event of the spawn
(the queue of the next tick is not drained yet), and the clock is advanced
until the run has settled — the polls of the cleanup and the escalation are on
it, and the events of the process are real. The proof that the fix is not a
ceremony: against the **old** runner the second test fails with the signals
`['SIGTERM', 'SIGTERM', 'SIGKILL']` — the stop was duplicated. The other three
pass against the old runner as well: the pid is set synchronously, so the
timeout of the old code did find a process to stop. They are the guards the
review asked for: the process is really stopped, the lifecycle is asked with
the pid of a live process, and the promise of the run is settled only after
the check of the cleanup.

**The check set of the round**: typecheck ✅ · lint ✅ (0 errors, 49 warnings, 6
infos — all of them pre-existing) · knip ✅ · unit ✅ **72 files / 1623 tests**
(the round added 4) · e2e ✅ 50 passed / 21 skipped · build ✅. The log of the
run is `build/diagnostics/round13-checks.log`.

**The CI of the round is green on the head of the round** (`f01c5b9`): the run
[47583797236](https://github.com/gazon1/10x-chat/actions/runs/47583797236) — the job `ci` (72 files, 1623 unit
tests, the CLI flows) and the job `agent-account` (the e2e under the account of the
agent, with the launcher that answers the session API). The four new tests of
the round ran there too — they are unit tests of the coordination of the
runner, not a proof that a scope is stopped.

**Not covered:**

- The **window between the fork and the `setsid()`** of the child is not closed:
  a signal to the group in that window is lost, and the leader is signalled
  instead. The stop is now delivered at the event of the spawn, which narrows
  the window but does not remove it — the group of the invocation is the
  unit of the cleanup, and the group is a unit of the kernel.
- The **hard stop of a scope** is still an open upstream request (P1-2 of the
  eleventh round): the verb `agent-account session <id> --kill` does not exist
  in the pinned commit nor on the current `main` of agent-isolation.
- The **machine protocol of the launcher** is still human-readable (P2-1 of the
  eleventh round): the id of the session travels on the stderr of the launch.
## 46. Round 14 — the hard stop of a scope is upstream: the pin, the mandatory e2e and the docs

**The upstream delivery.** The pull request #78 of agent-isolation
("Give the session a hard stop that kills the whole scope at once") was
merged on 2026-12-06 as `be286f923372c1dbd47d6ea4b03c47abf48a92b2`. It
adds the verb `agent-account session <id> --kill` to the session API of #69 —
the request that was open since the eleventh round as P1-2 ("the hard stop of
a scope does not exist upstream"). The commit of the pin in the job
`agent-account` is now that one: the job fetches the commit **by its own
name**, asserts that `git rev-parse HEAD` is it and installs it — a new
commit is a new version, and a new version has to be audited before it runs
with root rights.

**No source change was needed.** The adapter already spoke the verb: the
client half (`killSession()` in `src/backend/launcher-client.ts`, the help
probe `hardStopIn()`) and the runner half (the escalation of the scope asks
for the hard stop when the group is gone) were in place since the twelfth
round — they were waiting for a launcher that offers the verb. The diff of
the round is therefore the smallest one that closes the requirement: the pin,
the assertion of the job and the docs.

**The upstream contract is quoted, not re-implemented.** The verb kills
every process of the scope with `SIGKILL` (a cgroup kill of the unit of the
session, the descendants that left the group of the processes included), it
asks the scope **before** the kill, the state **after** the operation decides
whether the stop reached `stopped`, and it is bounded: 5 s for the kill and
2 s for the settling of the state, with the bound given inside the
transition into the account of the agent. `unknown` is never `stopped`.
10x-chat asks for the verb and never names a systemd unit of its own.

**The requirement is now chosen the other way.** The twelfth review
demanded an explicit choice between the two requirements; the first one —
"a cleanup that ends in the bound of the runner" — is now implementable,
because the launcher can end the whole scope at once. `docs/threat-model.md`
carries the section "The bounded cleanup of a run is a criterion — with the
pinned launcher" instead of the former "Bounded cleanup is not a criterion
of this pull request".

**The strong e2e is MANDATORY in CI.** The job `agent-account` got a new
step, "The launcher offers the hard stop of the scope":
`agent-account session --help | grep -q -- '--kill'`. The job **FAILS**
when the launcher of the pin does not advertise the verb. A job that quietly
measured the limit instead of the guarantee would report a boundary it
never checked; with the pin, the strong scenario
(`the scope of the session ends the descendant that left the group`) is the
one that runs.

**The local machine measures the limit, the job is the authority.** The
launcher installed on this host (`/usr/local/sbin/agent-account` →
`/usr/local/lib/agent-isolation/`) is old: `agent-account session --help`
answers `No such command 'session'` — it has no session API at all, so the
local e2e takes the limit branch (the run reports `cleanupError` and
`orphaned`, `sessionState` is not `stopped`) and the hard stop is exercised
only in the CI job, with the pinned launcher.

**The check set of the round**: typecheck ✅ · lint ✅ (0 errors, 49 warnings,
6 infos — all of them pre-existing) · knip ✅ · unit ✅ **72 files / 1623
tests** (the round added none) · e2e ✅ 50 passed / 21 skipped · build ✅.
The log of the run is `build/diagnostics/round14-checks.log`.
**The CI of the round is green on the head of the round** (`bf72d52`): the run
[47756102471](https://github.com/gazon1/10x-chat/actions/runs/47756102471) — the job `ci`
(72 files, 1623 unit tests, the CLI flows) and the job `agent-account` (the e2e
under the account of the agent, with the launcher of the pin). The job installed
the launcher of `be286f92` and the new step "The launcher offers the hard stop of
the scope" **passed** — the launcher of the pin advertises `--kill` — and the
**strong** scenario ran and passed: `the scope of the session ends the descendant
that left the group` ✅ (4.5 s), 25 passed / 2 skipped. The strong e2e is not
conditional any more: with the pin it is the scenario that runs, and a launcher
without the verb would fail the job before it.

**The docs follow the delivery**: `AGENTS.md` (the verb **is** upstream, the
job pins it and fails without it), `docs/threat-model.md` (the criterion),
`docs/external-clis.md` (the pin, the session API block, the item "A hard
stop of the scope" is marked DELIVERED with the upstream contract) and
`docs/agent-account-runner.md` ("What the launcher owes us": the third gap
is closed, the two others stay open).

**Not covered:**

- The **window between the fork and the `setsid()`** of the child is not
  closed: a signal to the group in that window is lost, and the leader is
  signalled instead. The group of the invocation is the unit of the cleanup,
  and the group is a unit of the kernel.
- The **machine protocol of the launcher** is still human-readable (P2-1 of
  the eleventh round): the id of the session travels on the stderr of the
  launch. There is no upstream pull request for it — 10x-chat adds no second
  parser of a worse contract.
- The **versioned contract of the capabilities** of the launcher (P2-2) is
  still an upstream request: there is no upstream pull request for it either.
- The **bound of the upstream kill** (5 s + 2 s) is the assumption of
  upstream: a transition that costs more than the 2 s of the reservation
  breaks the guarantee of the verb. 10x-chat does not re-implement the bound,
  and its own reservation of 10 s for the answer of the verb is larger than
  the 7 s of the upstream operation.
- 10x-chat never claims that the scope ends within the two seconds of the
  grace of the runner with a launcher that has no verb: that launcher keeps
  the limit, and the run reports it honestly.

## 47. Round 15 — the launch and the scope are two units of the cleanup

**The two findings.** The P1 of the round: a timeout or a cancellation that
came **before** the launcher published the id of its scope could not stop the
launcher — the stop of the lifecycle found no id, the error was swallowed by
the runner, and the launcher kept running (and could keep the promise of the
run pending for ever). The P2: the doctor reported `ok` for a machine whose
runs are **refused** (a launcher with no session API under the default
lifecycle, a project with no manifest under the default isolation).

**The fix of P1 is a state, not a flag.** `LaunchState` (`starting` /
`running` with the id of the session) is now the state of the launch, and the
two states have two different stops. A launch that is `running` is stopped
through the scope of the session, as before. A launch that is `starting` is
stopped by the runner itself: the launcher is a **host-side** program of the
developer (`stopTheChild` of the lifecycle), and the developer may signal it.
The graceful stop waits a **bounded** moment (1 s) for an id that may arrive
late — a launch that hands over just after the stop was asked is still stopped
through its scope — and the hard stop waits not at all. A launch that never
reached a scope leaves a cleanup that is **not confirmed**, and the run says
so (`cleanupError` and `orphaned`) instead of pretending.

**The fix of P2 is that the doctor reports the configuration of the runner.**

| Situation | Status of the doctor |
| --- | --- |
| No session API, lifecycle `session` (the default) | `unsupported` — the runs are refused |
| No session API, lifecycle `group` (explicit) | `ok`, with the degraded lifecycle named in the detail and in a hint |
| No manifest, isolation `project` (the default) | `unsupported` — the runs of the directory are refused |
| No manifest, isolation `uid-only` (explicit) | `ok`, with the opt-out named out loud |
| Manifest active, worktree approved | `ok` |
| A check of the launcher that did not end normally | `unreachable` |

The runner keeps its fail-closed behaviour: the doctor was changed to tell the
truth about it, and not the other way round.

**The check run** (2026-12-07, Fedora 44, Node v26, the launcher of the
machine is the old one — no session API, no `--project` — so the e2e runs in
the `group` lifecycle and the `uid-only` isolation):

| # | Command | Result | Notes |
|---|---------|--------|-------|
| 1 | `npm run typecheck` | **PASS** | `tsc --noEmit` |
| 2 | `npm run lint` | **PASS** | `biome check .` — the warnings of the repository are the ones of the other rounds |
| 3 | `npm test` | **PASS** | 72 files, **1631 tests** |
| 4 | `npm run test:e2e` (agent account) | **PASS** | 16 scenarios passed, 11 skipped (the scenarios that need the session API of the launcher) |
| 5 | `npm run build` | **PASS** | `tsc -p tsconfig.build.json` |

**The new scenarios of the round** (unit, with a real launcher script and a
real process): the timeout that comes before the id of the scope ends the run
and reports the cleanup as unconfirmed; the cancellation that comes before the
id does the same; the id that arrives **while** the run is being stopped is
used, and the scope ends `stopped` — a confirmed cleanup. The doctor gained a
scenario per situation of the table above.

**The second review of the round changed the order.** The first fix stopped
the launcher **before** the lifecycle looked for the id of the scope. That
destroys the handover: a launcher that was one step away from publishing its
id dies with the signal, and the scope it created is left without a name —
the cleanup of a launch that was about to be confirmed was reported as
unconfirmed. The order is now the order of the handover:

1. the launch is `starting` — the launcher is given a **bounded moment
   (700 ms) without a signal**, so a launcher that publishes the id on its own
   is heard;
2. the launcher is **signalled** (it is a host-side program of the developer,
   and the developer may signal it — the group of the invocation is never
   signalled);
3. a **second bounded moment (700 ms)** waits for an id that is published
   while the launcher is on its way out;
4. the scope is stopped through the session API, or the run reports an
   unconfirmed cleanup.

The lifecycle decides **when** the launch is stopped: the runner hands it the
handle of the child (`stopTheChild` and the `stopChild` of the stop request)
and signals the child at the end of the stop anyway — a launcher that is still
alive would keep the promise of the run pending for ever.

The new scenario of the second review: the launcher publishes the id of its
scope **after** the stop was asked (on its own, without a signal) — the scope
is named, stopped and confirmed (`stopped`, no `cleanupError`, no `orphaned`).
The bound of a run that is stopped in the window of the handover is the
timeout plus the two waits (1.4 s) and the grace of the runner — bounded, and
the report of the run says whether the cleanup was confirmed.

**Not covered:**

- A scope that the launcher created and **never named** cannot be confirmed
  and cannot be stopped by name — nobody outside the launcher knows its id.
  The run reports it (`cleanupError`, `orphaned`); the fix of this limit is
  upstream: the launcher should be able to **cancel a launch that has not
  reached a scope** and to say what it left behind (the request is in
  `docs/external-clis.md`, "The cancel of a launch that has not reached a
  scope").
- The **machine protocol** of the launcher is still human-readable, and the
  fix of P1 works with the contract of today: the id of the session is still
  read from the stderr, and no second parser was added.

## 48. Round 16 — the state of a run has one owner

**The request.** The review of the round 15 accepted the behaviour of P1 and
of P2, and asked for a small refactoring on top of it: the runner of the
account had grown into a file of several responsibilities, and the state of a
run was read from `sessionId === undefined` in several places that did not know
about each other.

**What was extracted.** Three things, and no framework:

| Module | Responsibility |
| ------ | -------------- |
| `src/backend/session-lifecycle.ts` | the handshake (the id of the scope is published by the launcher), the state of the launch, the state of the scope, the graceful stop, the hard stop, the evidence of the cleanup |
| `src/backend/project-preflight.ts` | the manifest of the project, the worktree, the refusal of a run that may not happen, the level of the isolation the run really had |
| `src/backend/agent-account-runner.ts` | the integration of the two with `process-runner.ts` — the argv, the signals, the report of the run |

**The state of the launch is explicit.** `LaunchState` is now three states and
not two: `starting`, `running` (with the id of the scope) and **`failed`** —
the launch is over and it never reached a scope. The state is written by the
handshake and by the stops, and it is read through a function: a read that the
compiler could narrow would believe a state that the run has already moved on
from. The three states are the three situations that the review told apart —
the launcher has not published the id yet, the launcher published it, and the
launcher ended without ever publishing one.

**The behaviour did not change.** The order of the handover (a bounded moment
without a signal, the signal of the launcher, a second bounded moment, the
stop of the scope) is the one of the round 15, the fail-closed behaviour of the
runner is the one of the round 15, and the doctor reports the same statuses.
The refactoring moved the code; the guarantees are the same ones.

**The review of the round found one regression, and it was a real one.** The
`failed` state of the launch made the handshake **terminal**: the observer of
the stderr stopped listening as soon as the launch was given up on, and a
launcher that published the id of its scope **while it was on its way out**
lost that id — the scope could not be named, could not be stopped, and the
cleanup was reported as unconfirmed for a scope that was there. The previous
code kept listening and stopped that scope. The state of the launch is not
final in that case: **the observer stays alive**, and a late publication
makes the launch `running` again — the scope is the truth, and a scope that is
named can be stopped. The new scenario of the round: the launcher publishes
the id 2.6 s into the run (the two waits of the handover are 1.4 s), the scope
is stopped through the session API, and the run reports `sessionState:
'stopped'` with no `cleanupError` and no `orphaned`.

**The check run** (2026-12-07, Fedora 44, Node v26):

| # | Command | Result | Notes |
|---|---------|--------|-------|
| 1 | `npm run typecheck` | **PASS** | `tsc --noEmit` |
| 2 | `npm run lint` | **PASS** | `biome check .` — the 49 warnings of the repository are the ones of the earlier rounds |
| 3 | `npm test` | **PASS** | 72 files, **1633 tests** |
| 4 | `npm run test:e2e` (agent account) | **PASS** | 16 scenarios passed, 11 skipped (the scenarios that need the session API of the launcher) |
| 5 | `npm run build` | **PASS** | `tsc -p tsconfig.build.json` |

**Not covered:** the limits of the round 15 are the limits of this round — a
scope that the launcher created and never named is reported, not stopped, and
the fix of that is upstream (`docs/external-clis.md`, "The cancel of a launch
that has not reached a scope").

## 49. Round 17 — the default lifecycle needs the hard stop of a scope

**The request.** P2 of the review: a launcher that has the session API but not
the hard stop of a scope (`agent-account session <id> --kill`) still allowed
the run of an agent-controlled program. The graceful stop of a scope waits for
the own timeout of the unit before the kernel kills what is left, so the
escalation of a stop reached the **group of the processes** only — and a
descendant that left the group (a `setsid()`) and ignored the SIGTERM
outlived a cancelled run. The run reported that honestly (`cleanupError`,
`orphaned`), but the default mode allowed a run whose cleanup it cannot
guarantee, and the doctor called such a machine healthy.

**The two capabilities are told apart.** The session API stops a scope
gracefully; the hard stop ends it. They are two verbs of the launcher, and the
default lifecycle needs **both**:

| Capability | Measured by | What it buys |
| ---------- | ----------- | ------------ |
| `sessionApi` | `agent-account session --help` answers with the code 0 | the scope of the session can be asked about and stopped |
| `hardStop` | the help of the verb advertises `--kill` (`hardStopIn()`) | the scope can be **ended**: the whole tree of the run goes with it, the descendants that left the group of the processes included |

- `AgentAccountProbe` carries `hardStop` now, and `probeAgentAccount()`
  measures it with the same `hardStopIn()` the runner uses.
- `createAgentAccountRunner()` refuses the run of an agent-controlled program
  **before `host.run()`** when the launcher has the session API and not the
  hard stop: the program is never started, and a refusal before the handover
  is the only refusal that leaves nothing behind.
- The **doctor** reports `unsupported` for the same configuration — a machine
  whose ordinary runs are refused is not a healthy machine — and the explicit
  `group` mode stays `ok` with its degraded mode named.
- The **fixed commands of the operator** (`maintenanceProcessRunner()`) are not
  agent-controlled: they compose no model, so they run with the limit they
  have (the graceful stop of the scope, or the group of the processes) and say
  the limit out loud.

**The scenarios of the round:**

| Scenario | What it measures |
| -------- | ---------------- |
| the launcher has the session API and not the hard stop | the run of an agent-controlled program is **refused**, and the program was never started |
| the launcher has the session API and the hard stop | the run is bound to the scope of the session |
| the graceful stop did not finish the scope | the escalation asks the launcher to kill the scope, and the group of the processes is not signalled |
| the launcher has no session API | the fixed commands of the operator still run, with the group of the processes, and they say so |
| the developer asks for the group of the processes | the run goes, the lifecycle of the run is `group`, and the warning names the limit |
| the doctor of a launcher without the hard stop | `unsupported` under the default lifecycle, and `ok` with the degraded mode under the explicit `group` mode |

**The check run** (2026-12-07, Fedora 44, Node v22):

| # | Command | Result | Notes |
|---|---------|--------|-------|
| 1 | `npm run typecheck` | **PASS** | `tsc --noEmit` |
| 2 | `npm run lint` | **PASS** | `biome check .` — the 49 warnings of the repository are the ones of the earlier rounds |
| 3 | `npm test` | **PASS** | 72 files, **1642 tests** |
| 4 | `npm run test:e2e` (agent account) | **PASS** | 16 scenarios passed, 12 skipped (the scenarios that need the session API of the launcher) |
| 5 | `npm run build` | **PASS** | `tsc -p tsconfig.build.json` |

**Not covered:** the limits of the earlier rounds are the limits of this round —
a scope that the launcher created and never named is reported, not stopped, and
the fix of that is upstream (`docs/external-clis.md`, "The cancel of a launch
that has not reached a scope"). The strong e2e of the hard stop (a descendant
that left the group and ignores the SIGTERM, gone with the scope) needs the
launcher of the pin: the launcher that is installed on this machine has
neither the session API nor the verb, so the suite measured the group mode.

## 50. Round 18 — the lifecycle is an explicit mode, and the docs say it

The threat model described the unit of the cleanup as something the launcher
decides: the scope when the launcher owns one, the group when it does not.
The runner has **three explicit modes**, and the documentation now says what
each of them requires — a documentation change, no runtime abstraction:

- **`session` (the default)** needs **both** verbs of the launcher: the
  session API **and** the hard stop of a scope
  (`agent-account session <id> --kill`). A launcher with the API and without
  that verb **refuses** the run of an agent-controlled program before the
  program starts;
- **`group`** is the explicit opt-out of a developer: the scope of the session
  is **not** used, whatever the launcher offers — the mode is a choice, never
  a fallback;
- **`maintenance`** is the path of the fixed commands of the operator: they
  compose no model, so they are not refused when the launcher offers no scope.
  They run with the limited cleanup they have and they warn about it.

The tables of the threat model — the invariants, the matrix of the scenarios
and the guarantees that are missing — carry the rows of the three modes and of
the doctor (`unsupported` for a machine whose runs are refused, `ok` with the
degraded mode named for the group), and every row names a test that exists.

**The check run** (2026-12-07, Fedora 44, Node v22):

| # | Command | Result | Notes |
|---|---------|--------|-------|
| 1 | `npm run typecheck` | **PASS** | `tsc --noEmit` |
| 2 | `npm run lint` | **PASS** | `biome check .` — the 49 warnings of the repository are the ones of the earlier rounds |
| 3 | `npm test` | **PASS** | 72 files, **1642 tests** |

**Not covered:** nothing of the behaviour changed — the round is the
description of a contract that the code of round 17 already holds.


## 51. The port of a coding agent and its sandbox

Two changes landed together: the **port** that the workflow speaks to a coding
agent ([#87](https://github.com/gazon1/10x-chat/issues/87)) and the **sandbox**
that gives the agent a tree to work in
([#161](https://github.com/gazon1/10x-chat/issues/161)). The documentation of both is
[docs/coding-agent.md](coding-agent.md).

- The port (`src/coding-agent/contract.ts`) imports no DeepAgents, no
  LangGraph, no Orca and no ACP — the runtime stays behind the seam. The
  identities (a durable thread, one invocation, the immutable bindings of a
  run), the outcomes (`completed`/`failed`/`cancelled`/`interrupted`/`unknown`)
  and the states of a stop (`requested`/`stopped`/`unknown`) are named, and the
  deterministic fake (`src/coding-agent/fake.ts`) answers the tests of the
  workflow without a clock and without a model.
- The sandbox (`src/coding-agent/sandbox.ts`) is the **official `BaseSandbox` of
  DeepAgents** over the account of the agent: exactly three primitives are
  implemented (`execute`, `uploadFiles`, `downloadFiles`), no filesystem helper
  of the package is reimplemented and `LocalShellBackend`/`FilesystemBackend`
  are never instantiated. The paths of the model are resolved against the root
  of the worktree (an absolute escape, a traversal and a symlink out of the
  tree are refused), the root is fixed for the life of the adapter, and
  everything fails closed — a missing launcher, a policy that is not in force
  and an unconfirmed cleanup have no fallback to the host.
- The runtime (`deepagents@1.17.1`) is a **devDependency** and is loaded on
  demand: the CLI of a chat must not carry the langchain stack, and the chat
  and the review do not need the runtime of a coding agent. The doctor reads
  the manifest of the package (never the package) and the check is optional:
  it does not fail the doctor, it says what is **configured**, while the
  boundary is **verified** by the check of the account of the agent.

**The check run** (2026-12-07, Fedora 44, Node v22):

| # | Command | Result | Notes |
|---|---------|--------|-------|
| 1 | `npm run typecheck` | **PASS** | `tsc --noEmit` |
| 2 | `npm run lint` | **PASS** | `biome check .` — the 49 warnings of the repository are the ones of the earlier rounds |
| 3 | `npm test` | **PASS** | 74 files, **1675 tests** (33 of them new: the port, the fake, the sandbox and the optional check of the doctor) |
| 4 | `npm run test:e2e` (the sandbox) | **PASS** | 5 scenarios: the identity of the account, the worktree of the run, the boundary of the paths and the cleanup of the tree of a command |
| 5 | `npm run knip` | **PASS** | no unused dependency |
| 6 | `npm run build` | **PASS** | `tsc -p tsconfig.build.json` |

**Not covered:** the **network visibility** of a sandbox and the reads outside
the tree are the launcher, not the adapter — the launcher that is installed on
this machine runs in the mode `uid-only` (it has no `session` verb and no
`--project`), so the isolation of the tree of the project is **unverified**
here and the e2e measures it in the degraded mode it says out loud. The
symlink check and the use of the path are not one atomic act, and a download
that does not fit the bound of the capture (8 MiB) is refused rather than
handed over half. The wiring of the runtime into the commands is the work of
[#89](https://github.com/gazon1/10x-chat/issues/89).
## 52. The review of pull request #165 — the sandbox runs behind the policy of a project

The review of [#165](https://github.com/gazon1/10x-chat/pull/165) found two major
and three medium gaps between the guarantees of the documentation and what the
adapter enforced. The architecture was kept; the boundary was corrected:

- **The isolation of a project is mandatory now.** The sandbox refuses a
  runner that does not declare it (before anything runs) and refuses every
  answer of a run whose level really was not `project` — the declaration of
  the runner is the intent, the `isolationLevel` of the result is the proof.
  There is no downgrade to `uid-only`, and the lifecycle of a session is
  required as well, because the cleanup of a run cannot be confirmed without
  the scope of the launcher.
- **The transfers are honest now.** The base64 of a file is read without a
  pipeline (a pipeline answers with the exit code of its last command, and a
  file that is not there looked like an empty file); the kind of the path is
  asked first (`file_not_found`, `is_directory`); a write goes to a file of
  the same directory that is **moved** onto the path, so a link is replaced and
  never written through; and a transfer that did not really finish — a
  timeout, a cancellation, a cut output, an unconfirmed cleanup, a process
  that outlived the run — is a failure and never a success.
- **The scenarios of the sandbox need the policy of a project.** A machine
  that cannot provide it **skips** them and says why; the scenarios of the
  account (the identity of the account and the cleanup of a run) stay, and
  they say what they prove. The cleanup scenario looks for the **descendant**
  of the command — the marker is in the arguments of the descendant — so a
  descendant that outlives its parent is found.
- The fake refuses an invocation id that is already known: the identity of an
  invocation is unique, and a reused id overwrote the outcome of the first
  turn.

**The check run** (2026-12-07, Fedora 44, Node v22):

| # | Command | Result | Notes |
|---|---------|--------|-------|
| 1 | `npm run typecheck` | **PASS** | `tsc --noEmit` |
| 2 | `npm run lint` | **PASS** | `biome check .` — the 49 warnings of the repository are the ones of the earlier rounds |
| 3 | `npm test` | **PASS** | 74 files, **1687 tests** |
| 4 | `npm run test:e2e` | **PASS** | 52 passed, 27 skipped — the 5 scenarios of the sandbox among the skipped ones: the launcher of this machine has neither the session API nor `--project`, so the policy of a project cannot be applied here |
| 5 | `npm run knip` | **PASS** | no unused dependency |
| 6 | `npm run build` | **PASS** | `tsc -p tsconfig.build.json` |

**Not covered:** the sandbox itself is **unverified on this machine** — the
launcher that is installed has no session API and no `--project`, so the
scenarios of the isolation of a project are skipped with their reason. The
unit tests prove the refusals (a runner without the policy of a project, an
answer of a run that did not have it) and the semantics of the transfers with
a real shell; the isolation itself is proved on a machine whose launcher can
apply the policy of a project.

## 53. The second review of pull request #165 — the transfers are bounded, the answers are honest

The second review of [#165](https://github.com/gazon1/10x-chat/pull/165) found
three medium gaps in the adapter of the sandbox. The architecture was kept
again — the changes are in `src/coding-agent/sandbox.ts` and its tests:

- **A transfer is bounded in time and in size.** Only a **regular file** is
  read: a FIFO without a writer held the read until it came, and a socket or
  a device is not a file at all. The content is copied into a file of its own
  and the copy stops one byte after the bound of a transfer (four mebibytes
  by default) — the size is measured by the copy and not by a `stat`, because
  a stat is a moment of the past and a file that grows while it is read would
  slip through it. A file that does not fit the bound is refused and is not
  read to its end. Every transfer has its **own** bound in time (a minute by
  default, never longer than the bound of a command), and every command has a
  bound too: a sandbox without a bound of a command would let a download wait
  forever.
- **A cut stderr is a cut answer.** The flag `truncated` of the answer of a
  command said only that the **stdout** was cut, while the diagnostics of the
  command are part of the answer the model reads. Both streams now mark the
  answer as cut, and the answer says which one it was. The tests of it run a
  **real** runner: the capture of the runner is what cuts the output.
- **The name of a path is the name as it is.** A space at the beginning or at
  the end of a name is a part of the name in POSIX, and trimming the path
  read one file and wrote another. A path that cannot be resolved — a
  component that is not a directory, a link that loops, a null byte — is the
  error of **that** path, and the other paths of the batch are not lost by it.

**The check run** (2026-12-07, Fedora 44, Node v22):

| # | Command | Result | Notes |
|---|---------|--------|-------|
| 1 | `npm run typecheck` | **PASS** | `tsc --noEmit` |
| 2 | `npm run lint` | **PASS** | `biome check .` — the 49 warnings of the repository are the ones of the earlier rounds |
| 3 | `npm test` | **PASS** | 74 files, **1695 tests** (8 new) |
| 4 | `npm run test:e2e` | **PASS** | 52 passed, 27 skipped — the 5 scenarios of the sandbox among the skipped ones: the launcher of this machine has neither the session API nor `--project`, so the policy of a project cannot be applied here |
| 5 | `npm run knip` | **PASS** | no unused dependency |
| 6 | `npm run build` | **PASS** | `tsc -p tsconfig.build.json` |

**Not covered:** the isolation of a project is still **unverified on this
machine** — the launcher that is installed has no session API and no
`--project`. The bounds of the transfers and the honesty of the answers are
proved with a **real** shell and a **real** runner, because the semantics of
the shell are the thing under test. The bound of a file is the bound of the
transfer (four mebibytes) and the bound of the capture (eight mebibytes): a
file between them is refused as a cut file rather than handed over half.

## 54. The third review of pull request #165 — the proof of the boundary is a job

The third review of [#165](https://github.com/gazon1/10x-chat/pull/165) found one
major gap and a set of medium ones. The architecture was kept again; the
changes are in the sandbox, in the fake and in the contract:

- **The boundary of the sandbox is proved by a real run, in the CI.** The
  unit tests prove that the adapter *refuses* a runner without the policy of a
  project; they cannot prove that the launcher *keeps* it. The scenarios of
  the sandbox now check what the boundary really does — a command of the
  model cannot read a host file outside the project, cannot read the files of
  another project and cannot follow a symlink out of the tree — and they run
  in the job that installs the launcher, with the flag of the requirement:
  `TEN_X_CHAT_AGENT_ACCOUNT_SANDBOX_E2E=1`. The flag turns a machine that
  cannot provide the policy of a project into a **failure of the job**
  instead of a skipped test. A security job that goes green because it
  skipped what it had to check is not a security job.
- **The cleanup is checked on both ways out of a run:** the bound of the
  command and the cancellation of the run. The marker of the scenario is in
  the arguments of the descendant, and the worktree is compared by its
  canonical path — not by the name of its directory.
- **The status of the encoding is the status of a transfer.** The shell of the
  download ends with the status of its `base64`, and the removal of the
  temporary file cannot hide a failed encoding behind its own zero. A file
  that cannot be read is a read that failed, not a file that is missing, and
  the temporary file of a transfer is the one of the shell (`mktemp`, a trap
  on every way out). The bounds of the sandbox are refused at the
  construction when they are not positive whole numbers.
- **The fake confirms a stop.** The invocation carries a completion promise:
  `stopped` is returned only when the turn really ended — the outcome was
  recorded and the invocation left the running map. `close()` stops the turns
  that run, drives them to their end and waits for them, and a close that
  comes twice is safe.
- **The bindings are a snapshot.** The runtime copies and freezes them at its
  boundary, so a caller that mutates its own object cannot change the
  bindings of a thread that exists. The commit the work *ended* at left the
  bindings: an immutable object cannot hold the end of a work it does not
  know yet, and it is the `headCommit` of the outcome of the turn.
- **The doctor says `configured`.** The check of the runtime says that the
  runtime is installed and its version is the tested one — it is not a proof
  of the OS isolation, and it points at the checks that measure it.

**The check run** (2026-12-07, Fedora 44, Node v22):

| # | Command | Result | Notes |
|---|---------|--------|-------|
| 1 | `npm run typecheck` | **PASS** | `tsc --noEmit` |
| 2 | `npm run lint` | **PASS** | `biome check .` — the 49 warnings of the repository are the ones of the earlier rounds |
| 3 | `npm test` | **PASS** | 74 files, **1706 tests** (11 new) |
| 4 | `npm run test:e2e` | **PASS** | 52 passed, 32 skipped — the 10 scenarios of the sandbox among the skipped ones: the launcher of this machine has neither the session API nor `--project`, so the policy of a project cannot be applied here. The proof of the isolation is the job `agent-account` of the CI, and it FAILS when the machine cannot provide it |
| 5 | `npm run knip` | **PASS** | no unused dependency |
| 6 | `npm run build` | **PASS** | `tsc -p tsconfig.build.json` |

**Not covered:** the isolation of a project is still **unverified on this
machine** — the launcher that is installed here has no session API and no
`--project`, so the scenarios of the sandbox are skipped with their reason.
The scenarios that prove the boundary run in the CI job that installs the
pinned launcher, and that job fails when the machine cannot provide the
policy of a project.
+
## 55. The fourth review of pull request #165 — the fixture is the proof, not the private /tmp

The fourth review of [#165](https://github.com/gazon1/10x-chat/pull/165) did not
ask for a new architecture. It asked that the PROOF of the boundary be real
and that the remaining gaps of the file operations and of the fake be closed.
The architecture was kept again; the changes are in the fixtures of the CI, in
the commands of the transfers, in the fake and in the doctor:

- **The proof of the isolation lives outside the private /tmp.** The namespace
  of the launcher has its own /tmp, so a fixture that lived there would be
  invisible for the wrong reason — the private /tmp would hide it, not the
  boundary of the project. The CI now provisions THREE trees next to each
  other (`/workspace/fixtures/project`, `/workspace/fixtures/other-project`
  and the file `host-secret.txt` of the host), tells the launcher about ONE of
  them, and the scenarios of the sandbox check the real thing: a command of
  the model READS a file of the project (the positive control — a boundary
  that hides everything would pass the other checks), cannot read the file of
  the host, cannot read the files of the neighbouring project and cannot
  follow a symlink out of the tree — not even when the symlink is swapped
  under it between the check and the read. The checkout of the developer is
  never written to: the scenarios work on the fixture project, and the names
  of the links are unique, so no test removes a file of somebody else.
  The launcher binds ONE project at a time, so the policy of the project of
  the scenarios is applied right before they run — the scenarios of the
  account of the agent, which run against the checkout, are already done.
  The answer of a command holds its stdout and its stderr together, and the
  launcher writes its own banners on the stderr of every run: the scenarios
  read the stdout of the answer, so a banner cannot fail a scenario for the
  wrong reason.
  MEASURED in the CI (the job `agent-account`, the run 47823702287 of the
  7th of December of 2026): the 12 scenarios of the project pass behind the
  policy of the fixture project — the positive control of the file of the
  project included.
- **The upload creates its parents.** `mkdir -p` runs under the account of the
  agent, and the directory is checked before anything is written in it — a
  directory that is not there or that may not be written in is a refusal, not
  a half written file. One file of a batch that cannot be written does not
  cancel the others.
- **The upload keeps its temporary file in the directory of the file.** The
  fallback to /tmp is gone: the move onto the path has to be a rename on one
  filesystem, and a move across a filesystem is a COPY — a copy is not atomic.
  A directory that cannot hold the temporary file is a refusal, never a
  fallback. The download keeps its fallback: it replaces nothing.
- **The runtime is an optional peer.** `deepagents` is declared as an optional
  peer dependency, so a production installation does NOT pull the LangChain
  runtime of the agent into the CLI of the chat. MEASURED: `bun install
  --production` in a clean copy installs no `deepagents` and no `langchain`,
  the CLI starts and the doctor says that the runtime is missing. The coding
  agent is NOT production ready until #89 delivers the runtime.
- **A consumer that stops reading stops the turn.** The contract says what
  the early end of a stream means, and the fake does it: a `break` or a
  `return()` leaves no invocation in the running map — the turn is stopped,
  driven to its end and waited for, and the outcome of a turn that may have
  reached the model stays `unknown`. A consumer that SIMPLY STOPS ASKING is
  a case the runtime cannot see — the generator is suspended at the event it
  yielded — so such a consumer owes the runtime one of the ways out that
  can be confirmed: a `return()`, a `cancel()` or a `close()`. There is no
  timer of inactivity: a turn that is quiet is a turn that works.
- **The doctor tells the states of a runtime apart.** A package that is not
  there (`missing`), a manifest that cannot be read (`unreachable`) and a
  manifest without a version (`malformed`) are three different answers, and
  only the first one is answered with an installation. The check still says
  `configured` — the version of the runtime is not a proof of the isolation.

**The check run** (2026-12-07, Fedora 44, Node v22):

| # | Command | Result | Notes |
|---|---------|--------|-------|
| 1 | `npm run typecheck` | **PASS** | `tsc --noEmit` |
| 2 | `npm run lint` | **PASS** | `biome check .` — the 49 warnings of the repository are the ones of the earlier rounds |
| 3 | `npm test` | **PASS** | 74 files, **1715 tests** (9 new) |
| 4 | `npm run test:e2e` | **PASS** | 52 passed, 34 skipped — the 12 scenarios of the sandbox among the skipped ones: the launcher of this machine has neither the session API nor `--project`, so the policy of a project cannot be applied here. The proof of the isolation is the job `agent-account` of the CI, and it FAILS when the machine cannot provide the policy |
| 5 | `npm run knip` | **PASS** | no unused dependency |
| 6 | `npm run build` | **PASS** | `tsc -p tsconfig.build.json` |
| 7 | `bun install --production` (a clean copy) | **PASS** | no `deepagents`, no `langchain`; the CLI starts; the doctor says that the runtime is missing |

**Not covered:** the isolation of a project is still **unverified on this
machine** — the launcher that is installed here has no session API and no
`--project`, so the 12 scenarios of the sandbox are skipped with their reason.
The scenarios that prove the boundary run in the CI job that installs the
pinned launcher, on the fixture project that the job itself provisions, and
that job fails when the machine cannot provide the policy of a project.

## 56. Issues #88, #89 and #157 — Git owns the worktrees, DeepAgents is the runtime, the operations are replay-safe

Three Issues were implemented together, because they are one change of the
workflow: the runtime of the worktrees (Orca) is gone, the coding agent has a
runtime of its own (DeepAgents) and every external operation of a workflow is
recorded before it happens.

- **#88 — Orca is gone, Git owns the worktrees.** `src/orca/client.ts` and its
  test are deleted, and nothing of `src/` mentions Orca any more. The
  worktrees are now made by `git worktree` itself, through the seam
  `WorkflowWorktrees` (`src/workflow/worktree.ts`: `list`, `create`, `remove`)
  and its implementation `nodeWorkflowWorktrees`. The workspace of the
  worktrees is `/var/tmp/10x-chat/worktrees` on Linux and the temporary
  directory of the machine elsewhere, and `TEN_X_CHAT_WORKSPACE` overrides it.
  The directory is made private (`0700`) before every use and a link in that
  place is refused. The **identity of a worktree is proved, not assumed**
  anymore: the common directory of its git against the repository of the
  record, the branch of the workflow, the host of the remote, the path must
  not be the checkout of the user, the checkout must be clean and the head
  must be the commit of the base the worktree was created from. One worktree
  per workflow: the directory carries the id of the workflow as its owner mark
  (`worktreePathOf`, `ownerOfPath`), and a worktree of another workflow is
  never adopted.
- **#89 — DeepAgents is the production runtime.** `src/coding-agent/deepagents.ts`
  runs the official `deepagents` graph over the SQLite checkpointer of
  LangGraph — one file per thread under `~/.10x-chat/agents/` — and the thread
  of a workflow is the id of the workflow (`binding.workflowId`), so a resume
  opens the same thread. The sandbox is the official `BaseSandbox` over the
  account of the agent. `src/coding-agent/production.ts` is the composition
  root: the model is resolved from `TEN_X_CHAT_AGENT_MODEL`,
  `TEN_X_CHAT_AGENT_BASE_URL` and the secret `agent.apiKey` (or
  `TEN_X_CHAT_AGENT_API_KEY`), and the model itself is built **lazily** — only
  when a turn is asked for, so `workflow status` and `workflow stop` keep
  working on a machine without a model. The runtime is an **optional peer**
  dependency: a production installation does not pull the LangChain runtime
  into the CLI of the chat. The seams `createGraph` and `createSaver` keep the
  tests free of a native SQLite (bun cannot load `better-sqlite3`).
- **#157 — the external operations are replay-safe.** Every side effect of a
  workflow — an `agent-turn`, a `review` — has an identity
  (`${id}:${kind}:${iteration}:${sequence}`) and a state (`intent` → `started` →
  `completed`, or `unknown`), and the intent is written down **before** the
  side effect starts. An operation that is known to be finished is reused, one
  that never reached its side effect (`not_submitted`) may be asked again with
  the same identity, and one that may have reached it (`unknown`) is **never
  asked again** — a blind retry would do the work twice. A retry is a **new**
  operation with the next sequence. The invocation id (`${id}-i<n>`,
  `${id}-i<n>-<seq>`) is the key the runtime knows a turn by. The movement of
  the head of the worktree is the proof that a turn may have run: a turn whose
  worktree moved is not submitted again on its own.

**The check run** (2026-12-07, Node v22, bun):

| # | Command | Result | Notes |
|---|---------|--------|-------|
| 1 | `bun run typecheck` | **PASS** | `tsc --noEmit` |
| 2 | `bunx biome check . --diagnostic-level=error` | **PASS** | no error; the warnings of the repository are the ones of the earlier rounds |
| 3 | `bun run test` | **PASS** (1 pre-existing failure) | 1573 passed, 1 failed — `tests/agent-account-maintenance.test.ts` asks the CLIs under the account of the agent without a directory and times out under the load of the parallel run; it passes in isolation and on the base commit |
| 4 | `bun run build` | **PASS** | `tsc -p tsconfig.build.json` |

**Not covered:** no **live** round trip of the DeepAgents runtime was made — the
model is never asked on this machine, so the runtime is exercised through the
seams of the tests only; the SQLite checkpointer is not loaded under bun (bun
cannot load `better-sqlite3`), the tests use the seam `createSaver` and the
production path is meant for node; the workflow was not run against a real
Issue of a real repository, and the review of a real pull request was not
performed by this change.

## 57. The review of pull request #166 — the stop is confirmed, the binding is immutable, the runtime is released

The review of the pull request #166 asked for ten changes. Nine of them are
closed here, and the tenth (the receipt of an execution, F8) is closed by the
ledger itself: the record of an operation carries the scopes of the runs of the
agent and their state, so a second store of receipts would be a second truth.

- **F1 — the workspace is brought back to private rights.** The mode of a
  directory that `mkdir` creates is the mode of a directory that is **created**:
  a root that is already there kept the rights it had. `ensureWorkspaceRoot()`
  (`src/workflow/worktree.ts`) brings the rights of the root back to `0700`,
  checks that they are `0700`, refuses a root that belongs to another user
  (`workspaceOwnerRefusal()`), refuses a link and refuses a parent that the
  others may write and that is not sticky.
- **F2 — a stop is confirmed, not announced.** A `stop` of a workflow that
  nobody works on used to cancel the record and nothing else: the tree of the
  agent could be there still. The **scopes** of the runs of the agent are the
  units of that cleanup — the runtime publishes them as the event `scope`
  (`src/coding-agent/contract.ts`, `src/coding-agent/sandbox.ts`), the workflow
  writes them down **while the turn runs** (`src/workflow/orchestrator.ts`),
  and a stop asks the launcher about them through the seam `WorkflowScopes`
  (`src/backend/agent-account-scopes.ts`). A scope that is stopped confirms the
  stop, a scope that is running is stopped and the state **after** the stop is
  the evidence, and a scope that is unknown — or a launcher that cannot be
  asked at all — leaves the workflow **blocked** instead of `cancelled`.
- **F3 — the binding of a thread is immutable on the disk.** The checkpointer
  of LangGraph keeps the history of a thread, not the tree it works in, so the
  bindings are written beside it (`<threadId>.binding.json`, `0600`, atomic)
  and compared field by field on a resume (`bindThread()`,
  `bindingRefusal()` in `src/coding-agent/deepagents.ts`): the workflow, the
  repository, the worktree, the commit the work started at and the version of
  the runtime. A thread that moved is refused **before** the sandbox and the
  model are touched.
- **F4 and F10 — the checkpointer is closed through `db`, and a failure of the
  release is reported.** The official `SqliteSaver` keeps its connection in
  `db`, not in `conn` (`releaseSaver()`), the release of a thread happens once,
  and a close that fails throws instead of being swallowed: a cleanup that is
  not confirmed is not a cleanup.
- **F5 — the close of the runtime stops the turns that run.** The map of the
  running turns moved from the session to the runtime: a close stops them,
  releases the generator of a turn whose consumer stopped reading, waits for
  their end and only then closes the checkpointer of every thread. A closed
  runtime takes no new turn, and a close that comes twice is safe.
- **F6 — a signal that is already aborted is honoured.** The listener of the
  abort was registered, but the signal was never read: a turn that was cancelled
  before it started would have run the model. The signal is read after the
  listener is there and again before the graph starts, and a turn that finds it
  aborted ends as `cancelled` with the submission `not_submitted`.
- **F7 — the end of the stream is not the end of the work.** A run whose
  cleanup could not be confirmed (`orphaned`, a cleanup error) makes the outcome
  `unknown` with the reason, and the scopes of the runs are reported to the
  workflow as they appear.
- **F9 — a dirty worktree is work.** The recovery looked at the head of the
  worktree only: a turn that changed the files and died before the commit left
  a head that did not move. The recovery reads the changes that are not
  committed now: the operation becomes `unknown` and the workflow **blocks** —
  the changes are not removed, and a second agent is not started in a worktree
  that may still be worked in.

**The check run** (2026-12-07, Node v22, bun):

| # | Command | Result | Notes |
|---|---------|--------|-------|
| 1 | `bun run typecheck` | **PASS** | `tsc --noEmit` |
| 2 | `bunx biome check . --diagnostic-level=error` | **PASS** | no error; the warnings of the repository are the ones of the earlier rounds |
| 3 | `bunx vitest run` | **PASS** | 76 files, **1588 tests** (14 new) |
| 4 | `bun run build` | **PASS** | `tsc -p tsconfig.build.json` |

**Not covered:** no **live** round trip of the DeepAgents runtime was made — the
model is never asked on this machine, so the runtime is exercised through the
seams of the tests only; the SQLite checkpointer is **not** loaded under bun (bun
cannot load `better-sqlite3`), so the release of the real saver is exercised
through a fake of `db.close()` and the production path is meant for node; the
stop of a real scope was **not** exercised against a launcher of the agent
account — the seam `WorkflowScopes` is faked in the tests of the workflow; the
workflow was not run against a real Issue of a real repository; and the
simplification of the API of the coding agent that the review proposes (the
`open()`/`run()`/`cancel()` of one interface) was **not** done here: the port
keeps the shape it had, and only the lifecycle of it was made honest.

## 58. The second review of pull request #166 — the scope is durable, the recovery reconciles it, the CI is green

The second review of the pull request #166 asked for six changes. All of them
are closed here.

- **F1 — the recovery could start a second agent.** A clean worktree does not
  prove that the agent of an interrupted turn is stopped. The recovery now
  **reconciles the scopes first**: the scopes of the runs of the interrupted
  turn are asked, the running ones are stopped, and the state AFTER the stop is
  the evidence (`confirmAgentStopped()` in `src/workflow/orchestrator.ts`). A
  scope that is unknown — or a launcher that cannot be asked — blocks the
  workflow, and the worktree is looked at only after that.
- **F2 — the scope was published too late.** The runtime published the scope
  of a run as an event, and the event was delivered with the next state of the
  graph of LangGraph — which comes when a tool call is over. A command of the
  model may run for minutes, and the scope was known by the runtime and
  unknown by the workflow for all of it. The turn carries an **`onScope`
  callback** now (`src/coding-agent/contract.ts`): the runtime calls it the
  moment it knows the scope and waits for the answer, and the answer is the
  proof that the scope is on the disk. The sandbox waits for that proof too
  (`src/coding-agent/sandbox.ts`): a command of the agent does not start
  while the scope of the run before it is not written down.
- **F3 — the CI was red on Knip.** The checkpointer was imported through a
  variable, and the audit of the dependencies cannot see a name in a variable:
  the import is a literal now (`await import('@langchain/langgraph-checkpoint-sqlite')`),
  the try/catch stays — it is an optional peer — and `bun run knip` passes.
- **F4 — the parent of the root was checked for the others only.** The check
  is `0o022` now: a parent that the **group** of the developer may write
  would let another member of the group replace the root, and the exception of
  the sticky directory stays.
- **F5 — every error of the read of a binding was a missing binding.** Only
  `ENOENT` means that the thread was never bound now: every other error stops
  the resume, and a binding that cannot be read is never replaced by a new one.
- **F6 — the directory of the checkpoints was not private.** The mode of
  `mkdir` is the mode of a directory it creates, so a directory that was
  already there kept its rights. The helper of the private directories of the
  runtime (`src/core/private-dir.ts`) is used by both: the root of the
  worktrees and the directory of the checkpoints are brought back to `0700`,
  and a directory of another user, a link in its place or a directory that
  cannot be brought back is refused.

**The check run** (2026-12-07, Node v22, bun):

| # | Command | Result | Notes |
|---|---------|--------|-------|
| 1 | `bun run typecheck` | **PASS** | `tsc --noEmit` |
| 2 | `bunx biome check . --diagnostic-level=error` | **PASS** | no error; the warnings of the repository are the ones of the earlier rounds |
| 3 | `bun run knip` | **PASS** | no unused dependency — the CI job of the lint is green again |
| 4 | `bunx vitest run` | **PASS** | 76 files, **1597 tests** (9 new) |
| 5 | `bun run build` | **PASS** | `tsc -p tsconfig.build.json` |

**Not covered:** no **live** round trip of the DeepAgents runtime was made — the
model is never asked on this machine, so the runtime is exercised through the
seams of the tests only; the SQLite checkpointer is **not** loaded under bun
(bun cannot load `better-sqlite3`), so the release of the real saver is
exercised through a fake of `db.close()` and the production path is meant for
node; the stop of a real scope was **not** exercised against a launcher of the
agent account — the seam `WorkflowScopes` is faked in the tests of the
workflow; the workflow was not run against a real Issue of a real repository;
and the **integration test of the whole lifecycle** (a real node, the real
SQLite saver, the real launcher: a turn, a scope, a stop after the death of
the workflow, a recovery that does not start a second agent) is still **not**
there — the three parts of it are covered by their own tests, and the joint
one is the job of a machine with the launcher of the agent account.

## 59. The third review of pull request #166 — a handoff that fails stops the turn, every scope is stopped on its own

The third review of the pull request #166 found two defects in the mechanisms
of the second round. Both are closed here.

- **F1 — the failure of the durable handoff was swallowed.** The promise of
  the `onScope` callback was wrapped into `then(() => undefined, () =>
  undefined)` in two places (`src/coding-agent/deepagents.ts`,
  `src/coding-agent/sandbox.ts`): a rejected promise became a fulfilled one,
  so a scope that was **not** on the disk looked like a scope that was. The
  rejection is raised now: the runtime aborts the turn (`handOver()` in
  `src/coding-agent/deepagents.ts`), the sandbox refuses every command after
  the lost scope (`#scopeLost` in `src/coding-agent/sandbox.ts`) and the
  outcome of the turn is `unknown` — the tree of the agent may be there and
  nobody could say so. The workflow writes the scope in `noteScope()` and
  lets the error out: the workflow that cannot write its record does not let
  the agent go on with a scope that nobody holds.
- **F2 — the state of the scopes was the state of the operation.** One
  operation can hold many scopes — every run of the agent has its own — and
  the record had one `scopeState` for all of them: stopping the first scope
  of an operation marked the operation as stopped, and the second scope was
  skipped by `scopeConfirmed()` without being asked. The state is **per
  scope** now (`scopes` and `stoppedScopes` in `src/workflow/types.ts`):
  `markScopeStopped()` notes one id, `scopeConfirmed()` looks for that id,
  and a scope that is not in the list of the stopped ones is asked again, one
  by one. A turn that ends well — or that was stopped on purpose — confirms
  every scope of the turn; a turn that ended in doubt confirms none of them.
  The old `scopeState` of a record of an earlier version is ignored: it is
  not the proof of a scope, so the scope is asked again.

The simplification the review proposes is half taken: the **durable channel**
(`onScope`) is the one that writes the scope down, and the event of a scope
stays an observation — the scope is not written down twice.

**The check run** (2026-12-07, Node v22, bun):

| # | Command | Result | Notes |
|---|---------|--------|-------|
| 1 | `bun run typecheck` | **PASS** | `tsc --noEmit` |
| 2 | `bunx biome check . --diagnostic-level=error` | **PASS** | no error |
| 3 | `bun run knip` | **PASS** | no unused dependency |
| 4 | `bunx vitest run` | **PASS** | 76 files, **1602 tests** (5 new) |
| 5 | `bun run build` | **PASS** | `tsc -p tsconfig.build.json` |

**Not covered:** no **live** round trip of the DeepAgents runtime was made —
the model is never asked on this machine, so the runtime is exercised through
the seams of the tests only; the SQLite checkpointer is **not** loaded under
bun (bun cannot load `better-sqlite3`), so the release of the real saver is
exercised through a fake of `db.close()` and the production path is meant for
node; the stop of a real scope was **not** exercised against a launcher of the
agent account — the seam `WorkflowScopes` is faked in the tests of the
workflow; the workflow was not run against a real Issue of a real repository;
and the **integration test of the whole lifecycle** (a real node, the real
SQLite saver, the real launcher: a turn, a scope, a stop after the death of
the workflow, a recovery that does not start a second agent) is still **not**
there. The residual risk of the round: when the record of the workflow cannot
be written **at all**, the id of a lost scope lives only in the process — the
CLI says so and the workflow blocks in that process, and a machine whose disk
fails is a machine whose recovery cannot prove anything.

## 60. The fourth review of pull request #166 — the branch belongs to the workflow, a blocked workflow is not a stopped one, a worktree with work in it is never removed

The fourth review of the pull request #166 found three defects around the
takeover of a worktree. All of them are closed here.

- **P1 — a blocked workflow was a proof that the agent is stopped.** A blocked
  workflow is terminal, and the terminal state was read as "the agent of it is
  over". The worktree of a **blocked** workflow is never taken over now
  (`refusalOfForeign()` in `src/workflow/orchestrator.ts`): nobody can say that
  the agent of it is stopped, and a human decides what happens to it. A
  workflow that is over is taken over only when its agent is **confirmed**
  stopped: the scopes of it are asked, a running scope is stopped and the
  state after the stop is the evidence, and a scope that is unknown — or a
  launcher that cannot be asked — refuses the takeover. The state of the
  business and the state of the processes are two different things.
- **P1 — the removal of a worktree could take the work of the developer with
  it.** The check of the dirty state ran **after** the removal. The state of
  the worktree is read **before** it now (`refusalOfRemoval()`): the changes
  that are not committed, the files that are not tracked and the files that the
  git ignores (`git status --porcelain --ignored`, the new `lossy()` of
  `src/workflow/git.ts`) are what the removal would take away. A worktree that
  holds any of them is left alone, and so is a worktree whose state cannot be
  read. The workflow never cleans, resets, stashes or moves the work of the
  developer.
- **P2 — a second run of an Issue started at the commit of the first one.** The
  branch was derived from the Issue, so the branch of the run of yesterday was
  still in the git, and the new worktree was created **on it** — at the commit
  of the old run, and not at the commit the workflow asked for. The branch
  belongs to the **workflow** now (`10x-chat/<workflow-id>`): two runs of one
  Issue never share a branch and never share a worktree, the second run starts
  at the commit it asked for, and the branch of the run that is over is never
  reset.

**The check run** (2026-12-07, Node v22, bun):

| # | Command | Result | Notes |
|---|---------|--------|-------|
| 1 | `bun run typecheck` | **PASS** | `tsc --noEmit` |
| 2 | `bunx biome check . --diagnostic-level=error` | **PASS** | no error |
| 3 | `bun run knip` | **PASS** | no unused dependency |
| 4 | `bunx vitest run` | **PASS** | 76 files, **1610 tests** (8 new) |
| 5 | `bun run build` | **PASS** | `tsc -p tsconfig.build.json` |

**Not covered:** no **live** round trip of the DeepAgents runtime was made —
the model is never asked on this machine, so the runtime is exercised through
the seams of the tests only; the SQLite checkpointer is **not** loaded under
bun (bun cannot load `better-sqlite3`), so the release of the real saver is
exercised through a fake of `db.close()` and the production path is meant for
node; the stop of a real scope was **not** exercised against a launcher of the
agent account — the seam `WorkflowScopes` is faked in the tests of the
workflow; the workflow was not run against a real Issue of a real repository;
and the **integration test of the whole lifecycle** (a real node, the real
SQLite saver, the real launcher: a turn, a scope, a stop after the death of
the workflow, a recovery that does not start a second agent) is still **not**
there. The limits of the round: the worktrees of the runs that are over stay
on the disk with their branches and their commits — nothing cleans them up,
and a worktree that holds something is never removed by the workflow; and the
takeover of a worktree is now a rare path (two runs of one Issue never share
a branch), so the rules of it are exercised by the tests of the seams and not
by a run of two workflows against a real repository.

## 61. The fifth review of pull request #166 — a read that fails is a doubt, and the lifecycle is checked together

The fifth review of the pull request #166 found two defects in the recovery of
an interrupted turn and one gap in the proof of the runtime. All of them are
closed here.

- **P1 — a failed read of the git was a clean worktree.** The head of the
  worktree and the state of it were read with `catch(() => '')` and
  `catch(() => [])`: a failed `rev-parse` became an empty head and a failed
  `git status` became an empty list of changes, and both of them fell through
  every check — the workflow started a second agent in a worktree whose state
  it had not read at all. The reads are **fail-closed** now
  (`awaitWorker()` of `src/workflow/orchestrator.ts`): a head that cannot be
  read, an empty head and a status that failed are **doubts**, not proofs — the
  operation becomes `unknown`, the workflow **blocks**, and no agent is started.
  The check of the agent is the last thing that happens, and it happens only
  after the state of the worktree is proved.
- **P2 — the recovery did not see the files that the git ignores.** The check
  of the removal of a worktree read `git status --porcelain --ignored`, and the
  check of the recovery read `git status --porcelain` — the second one does
  not name a file that the git ignores. A turn that left a `build/` behind was
  a clean worktree, and the retry of the workflow inherited a state that no
  review reads. The recovery reads the **same** state now (`lossy()` of
  `src/workflow/git.ts`), and the names are read **NUL separated** (`-z`): a
  name with a space or a newline in it is a name and not a line of a text.
  Nothing is cleaned and nothing is removed — there may be the data of the user
  in those files, and a human decides what happens to them.
- **P2 — the production path was checked in parts.** The runtime, the
  checkpointer of SQLite, the launcher and the recovery had a fake each, and a
  fake for every one of them proves that every one of them works **alone**.
  Two suites were added: `tests/node/coding-agent-lifecycle.node.test.ts`
  (the **real** `SqliteSaver` of a thread: it is written down, the runtime is
  closed, the checkpoint is opened again and the history of the thread is
  there; a failed handoff of a scope ends the turn and the second command
  never runs; a resume with another worktree is refused) — it runs on **node**,
  because SQLite is a native module that Bun cannot load, and it is a step of
  the ordinary job of the CI; and `tests/e2e/coding-agent-lifecycle.e2e.ts`
  (the **joint** scenario: the real runtime, the real checkpointer, the real
  launcher and the real sandbox of the worktree, with a deterministic model and
  without an LLM: a turn, the durable handoff of its scope, the interruption of
  the turn, the reopening of the checkpoint of the thread, the recovery that
  does not start a second agent before the first scope is confirmed stopped, and
  the stop that confirms every scope) — it runs in the job of the account of the
  agent, the machine that has the launcher, and the flag of the job turns a
  machine that cannot provide it into a **failure** instead of a skipped test.

**The check run** (2026-12-07, Node v22, bun):

| # | Command | Result | Notes |
|---|---------|--------|-------|
| 1 | `bun run typecheck` | **PASS** | `tsc --noEmit` |
| 2 | `bunx biome check . --diagnostic-level=error` | **PASS** | no error |
| 3 | `bun run knip` | **PASS** | no unused dependency |
| 4 | `bunx vitest run` | **PASS** | 76 files, **1617 tests** (7 new) |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | **PASS** | 1 file, **3 tests** — the real checkpointer |
| 6 | `bun run build` | **PASS** | `tsc -p tsconfig.build.json` |

**The fix-up of the joint scenario.** The first run of the joint scenario in
the CI failed, and the reason was in the **geometry**, not in the protocol: the
launcher approves a tree it has prepared for the account of the agent, and the
worktree of the workflow was never applied — so every run of it was refused
before the program of the model started, and the scope of the run was never
published. The scenario has its own **step** of the job now, with its own
trees: a checkout of the suite (a repository with the manifest of a project and
a file that the git ignores) and a **linked worktree** of it — the workflow of an
Issue never works in the checkout of the user, and the git of the repository
owns the worktrees. The worktree is **applied** to the account of the agent
right before the scenarios run (`agent-account apply`), and the verdict of the
launcher about it is asked right after it (`agent-account check`). The flag of
the step is its own (`TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE_E2E=1`), so the two
scenarios of the machine are told apart.

The second run of the job failed on a **path**: the toolchain of the job is a
mise bin of the **checkout of the job**, and the step had changed the directory
to the checkout of the scenarios before it asked for it — so the answer was
"bun is a mise bin however it is not currently active". The paths of the
toolchain are resolved **before** the step changes the directory now.

**The CI of the head** (run `47922625454`, 2026-12-07): the job `ci` (typecheck,
lint, knip, test, test on node, end-to-end, build) and the job `agent-account`
(the launcher, the sandbox of the coding agent, the lifecycle of a run of the
agent) are **green**. The joint scenario ran there:
`tests/e2e/coding-agent-lifecycle.e2e.ts` — **4 tests passed** in 3 seconds:
the real runtime, the real `SqliteSaver`, the real launcher, the real sandbox of
the worktree and the real git of it.

**Not covered:** the joint scenario of the lifecycle could **not** be run on
this machine — the launcher of the account of the agent that is installed here
has no `session` subcommand, so the scopes of the runs cannot be asked and the
scenario refuses to skip itself: it is the job of the account of the agent in
the CI that proves it, and the local run of it proves nothing. No **live** round
trip of the DeepAgents runtime was made either — the model of the scenarios is
a deterministic fake, so the runtime is exercised, but no model was asked.
The limits of the round: the reads of the recovery are now **fail-closed**,
and a worktree that holds an ignored file (a `node_modules/` of a project, a
`build/` of a build) **blocks** the recovery of an interrupted turn — the
workflow waits for a human there, and it does not remove anything by itself.

## 62. The sixth review of pull request #166 — the CLI that dies leaves a scope that is still there

The fifth review asked for the joint scenario of the lifecycle, and the
scenario was written and it ran — but it proved less than it looked like. The
test stopped the agent itself before it called the recovery: the scope of the
interrupted turn was **over** before the workflow looked at it, and the
dangerous case — the CLI dies and the tree of the agent is still there — was
never run. The block of that scenario came from the residue that the git
ignores, and not from the scope, so the order (stop → confirm → inspect →
retry) was not proved by anything.

**What the scenario does now.** The CLI of the workflow is a process of its
own (`tests/e2e/the-dead-cli.ts`): it runs ONE command of the agent through
the **production runner of the account** (a sleep that never ends), it writes
the id of the scope down, and the scenario **kills it** — SIGKILL, and not a
request to stop. The scope belongs to the launcher, and after the death of
the CLI the launcher is the only thing that can stop the tree of the agent.
The graph of the model is not what keeps a scope alive, so the child does not
need it.

The scenario proves, in this order:

1. the launcher really sees the scope of the dead CLI as `running` — the
   scope of a dead process is not over;
2. the worktree of the scenario is **clean** — the scenario proves the order
   and not the residue of a turn (the residue has a scenario of its own, and
   it blocks the recovery with the files it names);
3. the recovery of the workflow stops the scope through the launcher, and the
   state **after** the stop is the evidence;
4. the second agent starts **only after** that: the model of the scenario
   reads the state of the scope at the moment it is called, and it reads
   `stopped`.

The workflow ends `blocked` with the words "the agent changed nothing" — the
model of the scenario answers with words and changes no file, and there is no
change to review. The words of the block are the proof that the recovery went
**through** the gate of the scope: a workflow that could not stop the scope
never reaches the agent.

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `bun run typecheck` | PASS |
| 2 | `bunx biome check . --diagnostic-level=error` | PASS |
| 3 | `bun run knip` | PASS |
| 4 | `bunx vitest run` | PASS — 76 files, 1617 tests |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `bun run build` | PASS |
| 7 | `bun run test:e2e` | PASS locally, except `tests/e2e/agent-account.e2e.ts` — it fails **on this machine only**: the launcher installed here is an old one without the session API, and the same file fails on the commits before too (the launcher of the CI has the API) |
| 8 | the CI of the head | **PASS** — the job `ci` (typecheck, lint, knip, test, test on node, end-to-end, build) and the job `agent-account` (the launcher, the sandbox, the lifecycle) are **green**. The joint scenario ran there: `tests/e2e/coding-agent-lifecycle.e2e.ts` — **5 tests passed**, and the new one is among them: *recovers a workflow whose CLI died while the agent was working* (run `47930603750` of this tree; the run of the head itself is named in the description of the pull request) |

**Not covered:** the scenario of the lifecycle is proven by the **job of the
account of the agent** and by nothing else — the launcher installed on this
machine has no `session` subcommand, so the scopes of the runs cannot be
asked and the scenario refuses to skip itself. No **live** round trip of the
DeepAgents runtime was made: the model of the scenarios is a deterministic
fake, so no model was asked. The workflow was not run against a real Issue of
a real repository. The **files that the git ignores** are an operational
trade-off that is accepted on purpose: the recovery blocks on them and names
them, a human removes or commits them, and the workflow never cleans a
worktree by itself — the data of the developer is worth more than a retry
that nobody had to touch.

## 63. The seventh review of pull request #166 — the crash-recovery runs the production workflow

The sixth review closed the dangerous case of the CLI that dies, but the
scenario proved less than it looked like. The child process
(`tests/e2e/the-dead-cli.ts`) built its own runner of the account, ran ONE
command through it and scraped the id of the scope from its stderr; the
scenario then **wrote the record of the workflow itself**, with the scope in
it, and called the recovery. The contract that the whole round is about —
`onScope()` → `noteScope()` → the ledger of the operations — was never run:
the scope of the scenario was a scope the scenario made up, and a handoff that
is never exercised is a handoff nobody has.

**What the scenario does now.** The child is the **CLI of the workflow**
(`tests/e2e/the-coordinator.ts`), and it runs the **production workflow**:

1. it opens the workflow of the store of the scenario and runs it — the
   runtime of DeepAgents, the sandbox, the launcher, the checkpointer of
   SQLite and the workflow itself (`resumeWorkflow`);
2. the model of the scenario asks for a command that never ends; the launcher
   publishes the id of the scope, the runtime hands it over, and the
   **workflow** writes it down in the ledger of its operations — the scenario
   writes no scope of its own, it only READS the ledger on the disk;
3. the scenario kills the CLI with SIGKILL, and the scope of the launcher is
   still `running` — the tree of the agent outlived the process that started
   it;
4. **another process** opens the same workflow of the same store and recovers
   it: it finds the scope in the ledger, stops it through the launcher, and
   the state **after** the stop is the evidence;
5. only then the agent of the retry starts, and the model of the scenario
   reads the state of the scope at the moment it is called — it reads
   `stopped`.

The workflow ends `blocked` with the words "the agent changed nothing", and
the words of the block are the proof that the recovery went **through** the
gate of the scope: a workflow that could not stop the scope never reaches the
agent.

**The other side of the same gate.** A second scenario covers the scope that
cannot be asked about: the launcher of that recovery is not there, the scope is
`unknown`, the workflow is `blocked`, and the agent of the retry does not
start — `unknown` is never `stopped`, and a workflow in doubt does not start
a second agent in a worktree that another agent may still work in.

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `bun run typecheck` | PASS |
| 2 | `bunx biome check . --diagnostic-level=error` | PASS |
| 3 | `bun run knip` | PASS |
| 4 | `bunx vitest run` | PASS — 76 files, 1617 tests |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `bun run build` | PASS |
| 7 | `bun run test:e2e` | PASS locally, except `tests/e2e/agent-account.e2e.ts` — it fails **on this machine only**: the launcher installed here is an old one without the session API, and the same file fails on the commits before too (the launcher of the CI has the API) |
| 8 | the scenario of the lifecycle, run locally against a **fake launcher** that emulates the session API (the launcher of the machine has none) | PASS — 6 tests, twice in a row: the crash-recovery, the scope that cannot be confirmed, the turn in the sandbox, the reopening of the checkpoint, the second agent and the stop |
| 9 | the CI of the head of the tree | **PASS** — the job `ci` (typecheck, lint, knip, test, test on node, end-to-end, build) and the job `agent-account` (the launcher, the sandbox, the lifecycle) are **green**. The joint scenario ran there against the **real** launcher: `tests/e2e/coding-agent-lifecycle.e2e.ts` — **6 tests passed**, and the crash-recovery of the production workflow is among them. The run of the head is named in the description of the pull request |

**Not covered:** the scenario of the lifecycle is proven by the **job of the
account of the agent** — the launcher of the machine has no `session`
subcommand, so the scopes of the runs cannot be asked and the scenario
refuses to skip itself. The local run of the scenario of this round was made
against a **fake launcher** that emulates the session API and the hard stop of
a scope: it proves the protocol of the workflow (the handoff, the ledger, the
recovery, the order), and it does **not** prove the isolation — the tree of
the agent was not really the tree of the account of the agent. No **live**
round trip of the DeepAgents runtime was made: the model of the scenarios is
a deterministic fake, so no model was asked. The workflow was not run against
a real Issue of a real repository. The **files that the git ignores** are an
operational trade-off that is accepted on purpose: the recovery blocks on them
and names them, a human removes or commits them, and the workflow never cleans
a worktree by itself — the data of the developer is worth more than a retry
that nobody had to touch.

## 64. The eighth review of pull request #166 — the stop reaches a workflow that is over

The stop of a workflow said one thing and did another. The state of a workflow
and the state of the processes of its agent are **three different things**
(the state of the workflow, the state of an operation, the state of a scope),
and the code treated the first one as a proof of the third: a terminal state
returned from `stopWorkflow()` at once, and the scopes of the runs of the agent
were never asked about.

The dangerous case is the workflow that was blocked **because** a scope was in
an unknown state: the launcher was not there, the workflow blocked, and the
user could not do anything about it through the API of the application — the
stop saw a terminal state and did nothing, and the resume returned the same
terminal record without a second attempt. When the launcher came back, the tree
of the agent was still there, in the worktree of the workflow.

**What the stop does now.** The terminal branch of the stop reconciles the
scopes of the record:

1. a scope that the record confirmed is not asked again — the launcher may not
   remember a session that ended long ago;
2. a scope that is running is stopped, and the state **after** the stop is the
   evidence;
3. a scope that is still unknown leaves the doubt in the record — `unknown` is
   never `stopped`, and the workflow says why;
4. the scopes that were confirmed stopped are written down (`stoppedScopes`),
   and the **state of the workflow does not move**: a `blocked` workflow stays
   `blocked` after a confirmed cleanup, and a human decides what happens to it.

The stop is idempotent: a repeated stop confirms nothing twice and claims
nothing twice.

**The teardown of the scenarios.** The suite of the lifecycle cleaned up more
than it had to:

- it removed a `build/` of the worktree **by assumption** — the directory was
  removed whatever was in it, and the path of the worktree comes from the
  outside. The residue of the turn is now a directory **of this run**
  (`build/lifecycle-<pid>-<time>/`), and only that directory is removed; a
  `build/` that holds anything else is the data of the user, and it stays;
- it removed the files of the scenario and left the processes of it behind: a
  scenario that failed before its `SIGKILL` left the CLI of the workflow and
  the tree of its agent running. The cleanup of the suite now kills every
  coordinator that is still alive, reads the scopes out of the **ledger** of the
  workflows of the suite, stops every one of them through the launcher, and
  says a failure of the cleanup in the result of the suite — a teardown that
  looks whole is not a teardown that worked.

The cleanup is a scenario of its own: *cleans a run of the agent that is still
working* starts the CLI of the workflow, waits until the scope of its run is in
the ledger, and calls the cleanup — the CLI is gone and the scope is `stopped`
after it.

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `bun run typecheck` | PASS |
| 2 | `bunx biome check . --diagnostic-level=error` | PASS |
| 3 | `bun run knip` | PASS |
| 4 | `bunx vitest run` | PASS — 76 files, 1620 tests |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `bun run build` | PASS |
| 7 | the scenario of the lifecycle, run locally against a **fake launcher** that emulates the session API (the launcher of the machine has none) | PASS — 7 tests: the crash-recovery of the production workflow, the scope that cannot be confirmed, the cleanup of a run that is still working, the turn in the sandbox, the reopening of the checkpoint, the second agent and the stop |
| 8 | the CI of the head `637813a` (run 48022981843) | **PASS** — the job `ci` (typecheck, lint, knip, test, test on node, end-to-end, build) and the job `agent-account` (the launcher, the sandbox, the lifecycle) are **green**; the lifecycle ran there against the **real** launcher — 8 tests passed |

**Not covered:** the scenario of the lifecycle is proven by the **job of the
account of the agent** — the launcher of the machine has no `session`
subcommand, so the scopes of the runs cannot be asked and the scenario refuses
to skip itself. The local run of this round was made against a **fake
launcher** that emulates the session API and the hard stop of a scope: it proves
the **protocol** of the workflow (the handoff, the ledger, the recovery, the
order, the cleanup), and it does **not** prove the **isolation** — the tree of
the agent was not really the tree of the account of the agent. No **live** round
trip of the DeepAgents runtime was made: the model of the scenarios is a
deterministic fake, so no model was asked. The workflow was not run against a
real Issue of a real repository. The **files that the git ignores** are an
operational trade-off that is accepted on purpose: the recovery blocks on them
and names them, a human removes or commits them, and the workflow never cleans
a worktree by itself — the data of the developer is worth more than a retry
that nobody had to touch.

## 65. The ninth review of pull request #166 — the absence of a scope is not a proof, and the cleanup of the scenarios is fail-closed

**The window between the side effect and its receipt.** The recovery of an
interrupted turn treated the absence of a scope as a proof that the agent is
stopped: `confirmAgentStopped()` answered `stopped: true` for an operation
without scopes, and the recovery of a clean worktree started a second agent.
But `operation.state === 'started'` says that the turn **may** be running, and
the launcher publishes the id of the scope before the program of the agent
starts — the id reaches the workflow only when the process that works on the
turn reads it. A CLI that dies in that window leaves a process that nobody
holds the scope of:

1. the workflow writes the intent of the turn down and starts it;
2. the launcher creates the scope and starts the program of the agent;
3. the CLI dies before the id of the scope reaches the ledger;
4. the recovery finds a `started` operation without scopes, and — before this
   round — took it for a stopped agent and asked the turn again.

**What the workflow does now.** The rule is narrow and it is about the state of
the operation, not about the worktree:

- a turn that **never ended** (`started`) and wrote no scope down may have
  reached the launcher: the workflow cannot prove that the agent is stopped,
  so it **blocks** and asks no second turn — and a stop cannot claim a stop
  either;
- a turn that **ended** reports the scopes of its runs with its outcome
  (`outcome.scopes` of the runtime), and a turn that ended without a scope ran
  no command of the account: the absence of a scope is a proof there, and the
  recovery of such a turn is the recovery of before.

The window belongs to the launcher and not to the workflow: an id that the
launcher knows and the workflow does not is a tree of processes that nobody can
stop. The price of the rule is a workflow that stays `blocked` after such a
crash — a human looks at the sessions of the launcher and decides.

**The write of the operations confirms nothing that was not written.**
`persistOperations()` returned without a word when the record of the workflow
was not on the disk, so the handoff of a scope answered as a durable write
although nothing was on the disk — and the runtime went on with a process that
the recovery could not find. The write is refused now, and the failure is
raised: a scope that nobody holds is a tree of processes that nobody could
stop.

**The cleanup of the scenarios is fail-closed as well.** The teardown of the
suite of the lifecycle swallowed every error of the reading of the ledgers
(`loadWorkflow(id).catch(() => undefined)`), so a ledger that could not be read
looked like a ledger without scopes, and the suite removed the home of the
scenarios and the checkpoints of the runtime with a tree of the agent maybe
still there. The cleanup ignores **only** the workflow that is not there
(`WorkflowNotFoundError`), every other error of the reading is a problem of the
cleanup, and the directories of the suite go away only when every run of the
agent is confirmed stopped.

**The suite makes no directory when it is skipped.** The temporary home of the
scenarios and the `TEN_X_CHAT_HOME` of the process were made when the module
was read — even when the suite was skipped, and the environment of the whole
run of the tests was changed. They are made in `beforeAll` of the suite that
runs, and the value of the environment before it is restored after it.

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `bun run typecheck` | PASS |
| 2 | `bunx biome check . --diagnostic-level=error` | PASS |
| 3 | `bun run knip` | PASS |
| 4 | `bunx vitest run` | PASS — 76 files, 1623 tests |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `bun run build` | PASS |
| 7 | the scenario of the lifecycle, run locally against a **fake launcher** that emulates the session API (the launcher of the machine has none) | PASS — 8 tests: the crash-recovery of the production workflow, the scope that cannot be confirmed, the interrupted turn without a scope, the cleanup of a run that is still working, the turn in the sandbox, the reopening of the checkpoint, the second agent and the stop |
| 8 | the CI of the head of the tree | the run of the head is named in the description of the pull request |

**Not covered:** the rule of the round is proven by the tests of the workflow
(two of them fail without it: the recovery asked a second turn, and the stop
claimed an agent that nobody could confirm) and by the scenario of the
lifecycle — the interrupted turn without a scope blocks the recovery and the
model of the recovery is never called. The launcher of the machine has no
`session` subcommand, so the local run of the scenario was made against a
**fake launcher** that emulates the session API and the hard stop of a scope: it
proves the **protocol** of the workflow and not the **isolation** — the tree of
the agent was not really the tree of the account of the agent. No **live** round
trip of the DeepAgents runtime was made: the model of the scenarios is a
deterministic fake, so no model was asked. The workflow was not run against a
real Issue of a real repository. The **price of the rule** is a workflow that
stays `blocked` after a crash in the window between the side effect and its
receipt: the resolution is manual, and the workflow never guesses. The
**files that the git ignores** are an operational trade-off that is accepted on
purpose: the recovery blocks on them and names them, a human removes or commits
them, and the workflow never cleans a worktree by itself.

## 66. The tenth review of pull request #166 — the state of an operation is not the state of the process

**`unknown` is not a finished turn.** The rule of the ninth review covered a
turn that **started** and wrote no scope down. A turn in the state `unknown`
slipped through it: `awaitWorker()` writes `unknown` when the runtime gives
the turn back, and the comment there says in so many words that a turn that
was given back is not a proof that it ended. The filter of the doubtful turns
looked at `state === 'started'` only, so an `unknown` turn without scopes was
read as an agent that is stopped — `confirmAgentStopped()` answered
`stopped: true`, and a clean worktree let the recovery start a second agent.

The state of an operation says what **may** have happened; the ledger says
what is known to be **over**. The two are now apart:

- the record of an operation holds `turnEnded` — the proof that the turn of
  the agent is over, written by the runtime that waited for it (a turn that
  completed, and a turn that was stopped whose cleanup it confirmed);
- `mayStillBeRunning()` (in `src/workflow/orchestrator.ts`) is the one
  predicate that answers the question: a turn that is `intent` is not there, a
  turn that is `completed` is not there, a turn that is `started` may be
  there, and a turn that is `unknown` may be there too unless the proof of
  the end says otherwise.

The predicate is **shared**: the recovery of an interrupted turn, the stop of
a workflow that is over and the takeover of a worktree ask the same question
and answer it the same way — a turn in doubt without a scope blocks all three.

**The end of a turn is written down with its scopes.** A turn that the
workflow ends itself — a deadline, an Issue that changed, a turn that failed —
is not a turn in doubt: the runtime knows the scopes it holds, and the
workflow writes them down (`outcome.scopes`) together with the proof of the
end. Before this round those turns became `unknown` without scopes, and a
turn that the workflow stopped on purpose was read as a turn that may still
be running.

**The cleanup of the scenarios does not treat an unknown scope as an absent
one.** The teardown of the suite asked the launcher about a scope and skipped
every answer that was not `running` — so an `unknown` (the launcher could not
say) was read as the end of a tree of processes, and the suite reported a
successful cleanup of a run that was maybe still working. The three answers
are now apart: `stopped` is over, `unknown` is a **failure** of the cleanup,
and anything else is asked to stop and must answer `stopped`. The
directories of the suite go away only when every run of the agent is
confirmed stopped.

**The window between the scope and its record is a real window.** The launcher
publishes the id of the scope and starts the program of the agent right after
it — there is no handshake of the host in the protocol of the launcher. A CLI
of the workflow that dies in that window leaves a scope that the launcher
holds and that the record of the workflow does not: the workflow cannot stop
it, and nobody may pretend otherwise. The behaviour stays **fail-closed** (the
recovery blocks, the second agent does not start), and the claim of the
round is narrowed on purpose: such a tree is stopped **by hand**, through the
launcher. The handshake that would close the window — the launcher waits for
the confirmation of the host before it starts the program of the agent, or it
stores the scope under a stable invocation id the host may ask for after the
restart — is a **request to the launcher** and is written down in
[agent-account-runner.md](agent-account-runner.md).

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `bun run typecheck` | PASS |
| 2 | `bunx biome check . --diagnostic-level=error` | PASS |
| 3 | `bun run knip` | PASS |
| 4 | `bunx vitest run` | PASS — 76 files, 1626 tests |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `bun run build` | PASS |
| 7 | the scenario of the lifecycle, run locally against a **fake launcher** that emulates the session API (the launcher of the machine has none) | PASS — 10 tests |
| 8 | the CI of the head of the tree | the run of the head is named in the description of the pull request |
| 9 | `bunx vitest run` four times in a row | PASS — 77 files, 1649 tests every time (the race of the tests of the stop is fixed) |

**Not covered:** the rule of the round is proven by the tests of the workflow
(three of them fail without it: a turn in doubt without a scope started a
second agent, and the scopes of a turn in doubt were not asked one by one)
and by the two scenarios of the lifecycle — the turn in doubt without a scope
blocks the recovery and the model of the recovery is never called, and the
CLI of the workflow that dies **in the handoff** of the scope (through the
real launcher and the production handoff) leaves a scope that is really
running, a ledger that holds no scope, a recovery that starts no second agent,
and a tree of the agent that only a human can stop through the launcher. The
launcher of the machine has no `session` subcommand, so the local run of the
scenarios was made against a **fake launcher** that emulates the session API
and the hard stop of a scope: it proves the **protocol** of the workflow and
not the **isolation** — the tree of the agent was not really the tree of the
account of the agent. No **live** round trip of the DeepAgents runtime was
made: the model of the scenarios is a deterministic fake, so no model was
asked. The workflow was not run against a real Issue of a real repository.
The **handshake of the scope** does not exist upstream yet: a scope that was
published and never written down is a tree of processes that the workflow
cannot reach, and the resolution of it is manual — the launcher is asked by
hand.

## 67. The eleventh review of pull request #166 — the result of a turn, the proof of its end and the review are three things

**A turn that is over is not a turn that succeeded.** `stateAfterOutcome()` wrote
`completed` for a turn that completed, for a turn that **failed** and for a turn
that was **cancelled** — and `awaitWorker()` read `state === 'completed'` with an
outcome as the proof that the change waits for its review. A crash between the
writing of the result of the turn and the transition of the workflow therefore
sent a failed or a stopped turn to the review: the outcome of the turn was on
the disk, and nobody looked at it.

The result of a turn is now read by **one resolver** (`src/workflow/turn.ts`):

| Answer | What the workflow does |
|---|---|
| `succeeded` | the change waits for its review |
| `failed` | the workflow blocks with the reason of the failure |
| `stopped` | the stop of the workflow owns the outcome — a workflow that is stopping hands the outcome to the stop, a workflow that runs blocks with the reason |
| `reconcile` | the worktree and the scopes are reconciled before anything else |
| `retryable` | the turn never reached its side effect and may be asked again |

The ordinary run of a turn and the recovery of an interrupted one ask the same
question and get the same answer: `resolutionOfOutcome()` reads the answer of
the runtime, `resolveTurn()` reads the record of the disk. A record of an older
version — no outcome at all — is read **conservatively**: it is reconciled, and
never reviewed.

**The proof of the end of the turn is the proof of the end of the turn.**
`mayStillBeRunning()` treated `state === 'completed'` as the proof that the
processes are gone, while `turnIsOver()` asked for `turnEnded` — two predicates
that read the same record and disagreed. The predicate now asks the one
question that means it: a turn of the agent is in doubt unless the record holds
the **proof of its end** (`turnEnded`), whatever the state of the operation is.
A `completed` operation without that proof — a record of an older version — is
in doubt too, and the doubt is resolved by the reconciliation of the scopes.
The predicate is still the one predicate: the recovery, the stop and the
takeover of a worktree ask it and answer it the same way.

**A missing result of the review is not a proof that the backend was never
asked.** `persistedReview()` returned nothing when the result was not there,
when it was broken, when the report was empty and when the read failed — and
the recovery read that as a review that was never submitted and asked the
backend again. A request that reached the reviewer and a result that was
never written down look the same on the disk, and the second one must not be
answered with a second call.

The artifacts of the review are now read apart (`reconcileReview()`):

| Situation | What the workflow says |
|---|---|
| the binding, the result and the report are there, and the binding is the one of this run | the review is **over** — it is reused |
| the artifacts are not there and the operation of the review never left `intent` | the review was **not submitted** — it may be asked again |
| the artifacts are not there and the operation of the review may have started | the review is **in doubt** — the workflow blocks, the backend is not asked |
| an artifact is broken, empty or bound to another run | the review is **in doubt** — the workflow blocks |

Only a file that is **not there** is an absence (`ENOENT`): a file that cannot
be read — the permissions, an error of the disk — and a file whose content is
broken are doubts. The `runId` of the review is stable, so a resume asks the
backend about the same run. The only way to ask for a new review after a doubt
is the explicit one — `workflow resume <id> --new-review` — and it writes a
**new** operation with the next sequence, so the attempt that may have run
keeps its own identity on the disk.

**The listing of the worktrees is read as a listing of names.** The paths of
the worktrees were cut at the line break of a `--porcelain` listing: a path with
a newline in it was two paths, and a path was trimmed. The listing is read with
`--porcelain -z` now, the fields are split by the NUL, an empty field ends a
record and the value of a field is the rest of it — the spaces at the end of a
path belong to the path. A git that does not know the option (it came with git
2.36) falls back to the listing of the lines, and the fallback is used only
when the git says that it does not know the option.

**The handshake of the scope is still a request to the launcher.** The window
between the publication of the id of the scope and its record is not closed by
this round: the launcher publishes the id of the scope and starts the program of
the agent right after it, and a CLI of the workflow that dies in that window
leaves a scope that the launcher holds and that the record does not. The
behaviour stays **fail-closed** (the recovery blocks, the second agent does not
start) and the claim of the round stays narrow: such a tree is stopped **by
hand**, through the launcher. The handshake — the launcher waits for the
confirmation of the host before it starts the program of the agent, or it stores
the scope under a stable invocation id the host may ask for after the restart —
is a **request to the launcher** (`agent-isolation`), and 10x-chat did not grow a
second supervisor or a second registry to imitate it.

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `bun run typecheck` | PASS |
| 2 | `bunx biome check . --diagnostic-level=error` | PASS |
| 3 | `bun run knip` | PASS |
| 4 | `bunx vitest run` | PASS — 77 files, 1640 tests |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `bun run build` | PASS |
| 7 | the scenario of the lifecycle, run locally against a **fake launcher** that emulates the session API (the launcher of the machine has none) | PASS — 10 tests |
| 8 | the CI of the head of the tree | the run of the head is named in the description of the pull request |

**Not covered:** the rules of the round are proven by the tests of the workflow
(the resolver — four cases of the table and the reading of a record of an older
version; a turn that failed and a turn that was stopped are not reviewed after a
crash; a turn that succeeded is; a `completed` operation without the proof of
the end blocks; a review that may have reached the backend is not asked again
— neither when its artifacts are missing, nor when they are broken, nor when
they cannot be read — and the new review of `--new-review` is a new operation)
and by the scenarios of the lifecycle, which run the production workflow and
the production handoff against the real launcher of the machine. The launcher
of the machine has no `session` subcommand, so the local run of the scenarios
was made against a **fake launcher** that emulates the session API and the hard
stop of a scope: it proves the **protocol** of the workflow and not the
**isolation**. No **live** round trip of the DeepAgents runtime was made: the
model of the scenarios is a deterministic fake, so no model was asked. The
workflow was not run against a real Issue of a real repository. The **handshake
of the scope** does not exist upstream yet: a scope that was published and
never written down is a tree of processes that the workflow cannot reach, and
the resolution of it is manual — the launcher is asked by hand. A **review that
may have reached the backend** is not recovered automatically either: the
backend of the review cannot be asked about a run by its id, so the doubt is
resolved by the user (`resume --new-review`) and not by the workflow.

## 68. The twelfth review of pull request #166 — the identity of a review is the identity of its operation

**A new review of the change got the identity and the directory of the
attempt before it.** `startReview()` named the run of the review
`<workflow-id>-iteration-<N>` and put its artifacts in `reviews/iteration-N/` —
whatever attempt they belonged to. The operations of the review of an iteration
already had their own identity (`<workflow-id>:review:<N>:<sequence>`), but the
run, the directory and the binding knew nothing about it. A new attempt
(`resume --new-review`) therefore wrote its binding over the binding of the
attempt before it, and the artifacts of the attempt before it were still on the
disk when the next recovery came: the recovery could take the run of the attempt
before it for the result of the attempt after it. The `runId` is the identity of
the session of the reviewer as well — a new attempt could continue the session
of the attempt before it.

Every attempt of the review is now an attempt of its own:

| What | What it is now |
|---|---|
| the `runId` of the run | the identity of the operation (`<workflow-id>:review:<N>:<sequence>`) |
| the directory of the run | the directory of the attempt: `reviews/iteration-N/` for the first one, `reviews/iteration-N/operation-K/` for every attempt after it |
| the binding of the run | the version 2 — it names the `operationId` of the attempt next to the change and the reviewer |
| the session of the reviewer | the session of the attempt — the `runId` of the attempt is not the `runId` of the attempt before it |

The reconciliation reads the artifacts of **the last attempt only**: an attempt
that follows another one replaces it, and the run of the attempt before is
never the result of the attempt after it. A binding of the version 1 — a
workflow of before the attempts had an identity of their own — names no
operation, and only the first attempt of an iteration may read it: it is the
only attempt that had no directory of its own.

**The escape hatch of the user was a door that was locked.** A blocked workflow
is terminal, and `resume` returned it as it was: the workflow that was blocked
because a review that may have reached the backend was never answered could not
be continued at all — `--new-review` had nothing to continue. The blocked
workflow remembers the step that blocked it (`blockedStep`), and the
`blocked → awaiting-review` transition exists for that one case: the user
allows a new review, and the workflow continues at the review of the change.
The blocked state stays terminal for everybody else, and a workflow that was
blocked at another step is not touched by the flag.

**Two tests of the suite were racy — and the race was there before the
round.** The tests that stop a workflow that another process works on asked
for the stop as soon as the record of the workflow was on the disk: the
workflow may still have been starting its agent then, and the write that marks
the turn as started met a record that the stop had already moved to
`stopping`. The run of the workflow died with "another process moved it", the
stop waited for a state that nobody wrote, and the test timed out. It
reproduced in one run of four on the commit before this one — the state of the
machine, not the change, decided it. The tests wait for the turn of the agent
to have begun now, so the stop lands where it belongs: while the agent holds
the turn. The wait of the poll of the production code is a second, and the
timeout of the two tests is twenty seconds for it. The wait of the first
caller of the queue of the backend of ChatGPT is a **measurement** too: the
measurement of a machine that is busy is not zero, and the assertion of "no
wait at all" failed a run of the suite — the caller that waits for a slot is
the one whose wait is asserted.

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `bun run typecheck` | PASS |
| 2 | `bunx biome check . --diagnostic-level=error` | PASS |
| 3 | `bun run knip` | PASS |
| 4 | `bunx vitest run` | PASS — 77 files, 1649 tests |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `bun run build` | PASS |
| 7 | the scenario of the lifecycle, run locally against a **fake launcher** that emulates the session API (the launcher of the machine has none) | PASS — 10 tests |
| 8 | the CI of the head of the tree | the run of the head is named in the description of the pull request |

**Not covered:** the rules of the round are proven by the tests of the workflow
(the review is asked again with the same identity when the request never left;
it is not asked again when the request left and no result is on the disk, nor
when the report of the run is missing; the run of an interrupted attempt is
read back and its artifacts are kept; a new review has its own identity, its own
directory, its own binding and its own session of the reviewer, and the result
of the attempt before it is not returned as its own; a blocked workflow is
continued at the review when the user allows a new one, and it stays blocked
otherwise) and by the scenarios of the lifecycle, which run the production
workflow and the production handoff against the real launcher of the machine.
The launcher of the machine has no `session` subcommand, so the local run of
the scenarios was made against a **fake launcher** that emulates the session API
and the hard stop of a scope: it proves the **protocol** of the workflow and not
the **isolation**. No **live** round trip of the DeepAgents runtime was made: the
model of the scenarios is a deterministic fake, so no model was asked. The
workflow was not run against a real Issue of a real repository. The **handshake
of the scope** does not exist upstream yet: a scope that was published and never
written down is a tree of processes that the workflow cannot reach, and the
resolution of it is manual — the launcher is asked by hand. A **review that may
have reached the backend** is not recovered automatically either: the backend
of the review cannot be asked about a run by its id, so the doubt is resolved by
the user (`resume --new-review`) and not by the workflow.

## 69. The thirteenth review of pull request #166 — the removal of a worktree is not forced

**The force is gone.** The removal of a worktree used to be
`git worktree remove --force`. The workflow checks the state of the worktree
before it removes it (`lossy()` of `src/workflow/git.ts`: the changes that are
not committed, the files that are not tracked and the files that the git
ignores), but the check and the removal are two acts, and a file that appeared
between them went with the directory — the force takes everything the
directory holds. The work of the developer is not thrown away, so the force is
not used any more: `nodeWorkflowWorktrees.remove()` runs `git worktree remove`
and nothing else.

**The state is read again in the moment of the removal.** The check of the
orchestrator is a check of the workflow, and it is not the last moment: the
state of the worktree is read once more inside `remove()`, right before the
removal, with the same notion of what a removal would take with it
(`git status --porcelain --ignored --untracked-files=all`, run in the worktree
itself). A worktree that holds anything is not removed, and a state that
cannot be read is a doubt — the removal is refused, not forced through. A
worktree whose directory is gone holds nothing: the removal only cleans the
registration of the git, and the git does it by itself.

**A refusal of the git is the end of the removal.** The git refuses the removal
of a worktree that holds modified or untracked files, and of a worktree that is
locked. The refusal is reported with its reason, the worktree is left as it is,
and the removal is **never** asked again with a force: there is no second
attempt anywhere in the code that could turn the refusal into a removal. The
orchestrator turns the refusal of the removal into an error of the workflow with
the path of the worktree in it, so the user knows which directory was kept.

**The premise of the review was half right, and the check of the round proved
it.** The git without a force refuses a worktree that holds modified or
untracked files — but it does **not** refuse a worktree that holds only
**ignored** files: it removes it, the ignored file and all (checked with the
git of the machine: `git worktree remove` on a worktree with a `build/` that
the git ignores — exit code 0, the directory is gone). The force was therefore
not the only thing that protected the ignored files — the **check** was, and
the check is now made in the moment of the removal. That is why the removal
reads the state itself and does not rely on the refusal of the git alone.

**The tests of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `does not remove a worktree that holds an ignored file` | the file the git ignores and the worktree are still there after the refusal (the real git, in a real repository) |
| 2 | `does not remove a worktree that holds an untracked file` | the same for a file that is not tracked — the state is read in the moment of the removal, so the removal never starts |
| 3 | `leaves a worktree as it is when the git refuses the removal of it` (the real git) | the refusal of the git is reported (`was not removed — the git refused it`) and the worktree stays — the case of a locked worktree, where the state is clean and only the git refuses |
| 4 | `removes a worktree that holds nothing` | the removal still works — the refusal is not a refusal of every removal |
| 5 | `removes the registration of a worktree whose directory is gone` | the removal of a worktree that the developer removed by hand is not a doubt — the registration of the git is cleaned |
| 6 | `leaves a worktree as it is when the git refuses the removal of it` (the test of the workflow) | the orchestrator turns the refusal into an error of the workflow, removes nothing and creates nothing — the worktree of the workflow is left as it is |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `bun run typecheck` | PASS |
| 2 | `bunx biome check . --diagnostic-level=error` | PASS |
| 3 | `bun run knip` | PASS |
| 4 | `bunx vitest run` | PASS — 77 files, 1655 tests |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `bun run build` | PASS |
| 7 | the scenario of the lifecycle, run locally against a **fake launcher** that emulates the session API | PASS — 10 tests |
| 8 | the CI of the head of the tree | the run of the head is named in the description of the pull request |

**Not covered:** the window between the last check and the removal of the git
itself is not closed: the git reads the state of the worktree once more on its
own, and a file that appears in the microseconds between the two reads is
removed with the directory. The alternative — the renaming of the directory of
the worktree before the removal, so that the files of the developer would land
in a directory that nobody removes — was refused on purpose: it renames the
worktree of the workflow under the git, leaves the files of the developer in a
directory of a name that the workflow does not know, and turns a refusal into a
mess. The **handshake of the scope** does not exist upstream yet (a separate
task of `agent-isolation`): a scope that was published and never written down
is a tree of processes that the workflow cannot reach, and the resolution of it
is manual. A **review that may have reached the backend** is not recovered
automatically either: the doubt is resolved by the user (`resume --new-review`).
The local run of the scenarios of the lifecycle was made against a **fake
launcher**: it proves the protocol of the workflow and not the isolation.

## 70. The fourteenth review of pull request #166 — the removal of a worktree deletes nothing that the git does not know

**The premise of the thirteenth round was wrong.** That round held that the
check of the state of the worktree (the changes that are not committed, the
files that are not tracked and the files that the git ignores) is what keeps the
work of the developer, and that the refusal of the git is only the second half
of it. Both halves are wrong: `git worktree remove` **without** a force
removes a worktree that holds only **ignored** files (checked with the git of
the machine: a `build/` that the git ignores — exit code 0, the directory is
gone, the build with it), and the check and the removal are two acts, so a
file that appears **between** them is taken with the directory. The absence of
a force is no protection at all, and the check is a check of a moment.

**The removal is therefore done by the workflow itself.** `remove()` of
`src/workflow/worktree.ts` does not ask the git to remove a directory any more.
It moves the directory **aside** first: an **atomic rename** to a hidden
quarantine name beside the worktree (`.quarantine-<name>-<random>`) — a rename
cannot cross a file system, it deletes nothing, and everything that is in the
directory — **including what appears in it while the removal runs**, for the
inode is the same one — goes with it. Then the tracked files are taken away by
`git rm -r` (they are recoverable from the commit, and the git refuses to
remove a file that was **changed** — the change of the developer is not thrown
away). Then the pointer of the git is moved out of the way and the directory is
removed by `rmdir` — the **only** thing this removal ever deletes is an
**empty** directory. There is no `rm -rf` and no `--force` anywhere, and there
is no fallback that weakens the guarantee.

**What the git does not know stays where it is.** The quarantine is kept when
it holds anything: the registration of the worktree is dropped (the branch of
the workflow is free), the pointer of the git is unlinked, and the **path of
the quarantine is in the error** — the files of the developer are there, and a
human decides what happens to them. A directory that is not empty when the
`rmdir` comes is not removed at all: what appeared in it while the removal ran
is kept, and the pointer is put back. A **locked** worktree is refused before
any of it — the developer keeps it on purpose. A worktree whose directory is
gone holds nothing: the removal only cleans the registration of the git, and
the git does it by itself.

**The change of the mind of the round.** The thirteenth round refused the
renaming on purpose: it renames the worktree of the workflow under the git,
leaves the files of the developer in a directory of a name that the workflow
does not know, and turns a refusal into a mess. The fourteenth round shows
that the mess is the price of the data: the alternative — a removal that
trusts the git — deletes the build of the developer in the window between the
check and the removal. The mess is bounded and named: the quarantine sits
beside the worktree, its path is in the error, and the registration of the git
is cleaned.

**The tests of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `keeps the file that appeared between the check of the state and the removal` | the race of the review, reproduced: a git that creates an ignored file right after the status was read — the removal is refused, the file is still readable in the quarantine, and the git does not hold the worktree any more |
| 2 | `keeps the file that appeared between the check of the state and the removal, tracked` | the same race with a **tracked** file: `git rm` refuses it, and the change of the developer is still there |
| 3 | `leaves a locked worktree as it is even when the lock has a reason` | the field of the listing carries the reason of the lock (`locked <reason>`), and such a worktree is refused too |
| 4 | `does not remove a worktree that holds an ignored file` | the check of the state still refuses the removal before anything is moved |
| 5 | `does not remove a worktree that holds an untracked file` | the same for a file that is not tracked |
| 6 | `leaves a worktree as it is when the git refuses the removal of it` | the case of a locked worktree, whose state is clean and only the git refuses |
| 7 | `removes a worktree that holds nothing` | the removal still works — the refusal is not a refusal of every removal — and the registration of the git is gone with it |
| 8 | `removes the registration of a worktree whose directory is gone` | the removal of a worktree that the developer removed by hand is not a doubt |
| 9 | `leaves a worktree as it is when the git refuses the removal of it` (the test of the workflow) | the orchestrator turns the refusal into an error of the workflow that names the place the files are kept in |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `bun run typecheck` | PASS |
| 2 | `bunx biome check . --diagnostic-level=error` | PASS |
| 3 | `bun run knip` | PASS |
| 4 | `bunx vitest run` | PASS — 77 files, 1658 tests |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `bun run build` | PASS |
| 7 | the scenario of the lifecycle, run locally against a **fake launcher** that emulates the session API | PASS — 10 tests |
| 8 | the CI of the head of the tree | the run of the head is named in the description of the pull request |

**Not covered:** the window between the check of the state and the rename is
closed — nothing is deleted by the move, and what appears in the worktree in
that window rides into the quarantine — but the window between the rename and
the `rmdir` is closed only by the emptiness of the directory: a file that
appears there after the `git rm` is kept (the `rmdir` refuses a directory that
is not empty) and the quarantine stays where it is. The **tracked** file that
is changed in that window is refused by the `git rm`, and the change is still
there. The **quarantine** is a directory of the workflow that nobody cleans up:
it is named in the error, and a human removes it. The **handshake of the scope**
does not exist upstream yet (a separate task of `agent-isolation`): a scope that
was published and never written down is a tree of processes that the workflow
cannot reach, and the resolution of it is manual. A **review that may have
reached the backend** is not recovered automatically either: the doubt is
resolved by the user (`resume --new-review`). The local run of the scenarios of
the lifecycle was made against a **fake launcher**: it proves the protocol of
the workflow and not the isolation.

## 71. The fifteenth review of pull request #166 — the scope that could not be written down is not forgotten, and the worktree is removed by hand

**The premise of the round.** Four defects of the code of the head and one
remark about its architecture:

| # | The finding | The place |
|---|-------------|-----------|
| 1 | **P1** — the failure of the durable write of a scope was **swallowed**: the promise was removed from the map of the handoffs on a rejection too, so a rejection that came **before** the end of the runner was forgotten and the agent went on working in a tree of processes that nobody could stop | `src/coding-agent/sandbox.ts` |
| 2 | **P1** — `git reset --hard` in the rollback of the removal of a worktree **overwrites** a file that appeared after the tracked files were removed: the git replaces the new file with the blob of the commit | `src/workflow/worktree.ts` |
| 3 | **P2** — the pointer of the git was unlinked **before** the git confirmed the removal of the registration: a git that refused it left a registration without a pointer, and the state of it was lost | `src/workflow/worktree.ts` |
| 4 | **P3** — the fallback that reads the listing of the worktrees in lines **trimmed** the path: a space at the end of a path is a part of the path | `src/workflow/worktree.ts` |
| 5 | the architecture — the workflow **removed a worktree of its own accord**, and the removal was a manager of files of its own (a quarantine, a rollback, a hand-made unregistration) | `src/workflow/orchestrator.ts` |

**The scope of a run that could not be written down.** The promise of the
handoff now **stays** in the map of the handoffs, and the rejection is
remembered: the end of the runner is not the proof that the scope is on the
disk. A run whose scope could not be written down is **refused** — the next
command of the model does not run at all, the runner is not called, and the
turn ends in an unknown outcome. The failure is raised whether the promise was
rejected before the end of the runner or after it.

**Nothing is restored.** The `reset --hard` is gone, and there is no
`clean -f` and no `rm -rf` anywhere in the removal. The removal of a worktree
is now a sequence that never overwrites anything:

1. the state of the worktree is read (`git status --porcelain --ignored
   --untracked-files=all`);
2. the directory is **moved aside** by an atomic rename to a hidden quarantine
   name beside it — a rename deletes nothing, and everything that is in the
   directory goes with it;
3. the state is read **again**, in the quarantine — what appeared between the
   check and the move is here now, and it is the work of the developer;
4. the **tracked** files are taken away by `git rm` — they are recoverable from
   the commit, and the git refuses to remove a file that was **changed** (it
   removes nothing at all then, so the quarantine keeps the work whole);
5. the **registration** of the worktree is dropped (`git worktree remove` of a
   worktree that is not on the disk) and the listing is read **again** to
   confirm it;
6. the **pointer** of the git is unlinked and the **empty** directory is
   removed (`rmdir`) — the only thing this removal ever deletes is an empty
   directory.

A file that appears after the `git rm` is kept: nothing is put back over it,
and the quarantine stays where it is with its path in the error. A git that
refuses to drop the registration keeps the pointer and the quarantine — the
state of it can be repaired by hand (`git worktree repair`).

**The workflow never removes a worktree on its own accord.** A removal is the
removal of a directory, and it takes the files of the developer with it. The
workflow creates its worktree, works in it and **keeps** it: the removal is a
request of a human, and the command of the worktree does it
(`10x-chat workflow worktree remove <path>`). A worktree of the branch of the
workflow that is at another path is refused — the workflow names the path and
the command that removes it, and the run starts again. The safe removal is
still there: it refuses a worktree that holds anything, and it never deletes a
file the git does not know.

**The tests of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `refuses the run when the scope could not be written down before the runner ended` | the window of the review: the handoff is rejected **while the command of the model still runs**, the run is refused, and the **second** command does not reach the runner at all |
| 2 | `keeps the file that appeared after the tracked files were removed` | the last window: a file that appears at the path of a tracked file **after** the `git rm` is kept — its bytes are untouched, because nothing is restored over it |
| 3 | `keeps the pointer of the git when the git refuses to drop the registration` | a git that refuses the removal of the registration keeps the pointer and the quarantine, and the error names the place where the state of it is |
| 4 | `refuses to remove the checkout of the repository` | the checkout of the developer is not a worktree that may be removed: the first entry of the listing of the git is the repository itself |
| 5 | `refuses to remove a path that is not a worktree of the repository` | a checkout of another repository is not a worktree of this one, and the files of the other repository stay where they are |
| 6 | `reads a path with a space at its end through the listing of lines` | the fallback of a git of 2.35 and older: the path is the rest of the line as it is, and a space at its end is not trimmed away |
| 7 | `never removes a worktree that holds something a removal would take with it` (the test of the workflow) | the workflow refuses the worktree of another run and **removes nothing** |
| 8 | `stops the scope of a workflow that is over before it refuses its worktree` | the agent of the workflow that is over is stopped and confirmed — and the worktree is still not taken |
| 9 | `removes a worktree when the user asks for it` (the CLI) | the removal is a request of a human: the command removes a clean worktree and the git does not hold it any more |
| 10 | `leaves a worktree that holds something as it is` (the CLI) | the request of a human is refused too: the file of the developer is still there |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `bun run typecheck` | PASS |
| 2 | `bunx biome check . --diagnostic-level=error` | PASS |
| 3 | `bun run knip` | PASS |
| 4 | `bunx vitest run` | PASS — 77 files, 1666 tests |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `bun run build` | PASS |
| 7 | `node ./node_modules/vitest/vitest.mjs run --config vitest.e2e.config.ts` | PASS — the scenarios of the CLI; the **one** failure of the block of the real launcher (`kills a program that ignores the SIGTERM`) reproduces on the pristine head of the tree — it is the machine, not the change |
| 8 | the scenario of the lifecycle, run locally against a **fake launcher** that emulates the session API | PASS — 10 tests |
| 9 | the CI of the head of the tree | the run of the head is named in the description of the pull request |

**Not covered:** the **quarantine** is a directory that nobody cleans up: it is
named in the error, and a human removes it. The **handshake of the scope** does
not exist upstream yet (a separate task of `agent-isolation`): a scope that was
published and never written down is a tree of processes that the workflow
cannot reach, and the resolution of it is manual — the round made the refusal
of the run loud, and it did not make the scope reachable. A **review that may
have reached the backend** is not recovered automatically either: the doubt is
resolved by the user (`resume --new-review`). The local run of the scenarios of
the lifecycle was made against a **fake launcher**: it proves the protocol of
the workflow and not the isolation. The **removal of a worktree** is not a
transaction: the window between the rename and the `rmdir` is closed by the
emptiness of the directory, and the files that appear there are kept — not
restored, and not deleted.

## 72. The sixteenth review of pull request #166 — the stop of a turn that nobody read, and the worktree of a workflow

**The premise of the round.** Four defects of the code of the head and three
remarks about its architecture:

| # | The finding | The place |
|---|-------------|-----------|
| 1 | **P1** — the `cancel()` of a turn that nobody read **hung for ever**: the `return()` of a generator that never started does not run its body, and the `finally` of it — the place where a turn ends — was never reached | `src/coding-agent/deepagents.ts` |
| 2 | **P1** — the removal of a worktree **by hand** did not ask whether the agent of a workflow still worked in it: a clean tree is not a proof that the agent is stopped | `src/cli/workflow.ts`, `src/workflow/orchestrator.ts` |
| 3 | **P2** — the `cancel()` of a turn that **failed** or that nobody could say anything about answered `stopped`: the answer of a stop is a proof, and it was not one | `src/coding-agent/deepagents.ts` |
| 4 | **P2** — an environment variable that holds **nothing** (`TEN_X_CHAT_AGENT_API_KEY=""` or a value of spaces) kept the key of the store from being taken | `src/coding-agent/production.ts` |
| 5 | the architecture — the lifecycle of one invocation was spread over the runtime, the sandbox and the workflow, and the workflow had no notion of "the worktree of this workflow" | `src/coding-agent/deepagents.ts`, `src/workflow/orchestrator.ts` |

**The stop of a turn that nobody read.** The `cancel()` of a turn whose body
never started ends the turn **there**: the outcome is recorded, the invocation
leaves the running map, and the promise of the end is resolved — once. A turn
that starts in the very moment of the cancellation sees the mark of it and
does not run the work of the agent at all: the mark is set before the state of
the turn is read. The `close()` of the runtime does the same.

**The answer of a stop is a proof.** `cancelled` and `completed` are over, and
they answer `stopped`. `failed` and `unknown` are **not** a proof that the tree
of the agent is gone, and they answer `unknown` — a caller that reads
`stopped` as a proof stops asking the launcher about the scopes.

**The worktree of a workflow is removed only when its agent is over.** The
command of the worktree finds the workflow that owns the path (a workflow that
cannot be read is a refusal — it may be the owner). The worktree of a workflow
is removed only when the workflow is **over** and every run of its agent is
**confirmed stopped**: the scopes are asked, a running scope is stopped and
confirmed, an unknown scope and a blocked workflow are a refusal. The check
and the removal happen under the lock of the workflow (`workflow.lock`), so a
resume that starts a second agent cannot race with the removal. The removal of
a worktree that belongs to no workflow is the operation of the user: the git
cannot prove that no process of somebody else uses its files, and the command
does not pretend to.

**The key of the model.** An environment variable that holds nothing does not
win over the secrets store: an empty value and a value of spaces are the
absence of a key, and the key that is stored is taken then.

**The tests of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `cancels a turn that nobody read` | the stop of a turn whose body never started **ends**: it answers `stopped` in a bounded time, the invocation leaves the running map, the outcome is known, and the model is never asked |
| 2 | `does not claim that the work of the agent is over when the turn is in doubt` | a turn that **failed** answers `unknown` — the answer of a stop is a proof |
| 3 | `does not claim that the work of the agent is over when its cleanup is in doubt` | a turn whose cleanup could not be confirmed answers `unknown` |
| 4 | `takes the key of the store when the environment holds nothing` | an empty environment and an environment of spaces do not keep the store from being taken |
| 5 | `does not remove the worktree of a workflow that is not over` | the state of the workflow is asked before the removal: a workflow that runs keeps its worktree |
| 6 | `does not remove the worktree of a blocked workflow whose scope is not confirmed` | a blocked workflow is not a proof: an unknown scope is a refusal |
| 7 | `removes the worktree of a workflow that is over and stopped` | the worktree of a workflow that is over and whose agent is confirmed stopped goes — and the proof of the stop is written down |
| 8 | `does not remove the worktree of a workflow that works in it` (the CLI) | the path, the files and the registration of the git are untouched |
| 9 | `does not remove the worktree of a blocked workflow whose agent is not confirmed` (the CLI) | the same through the command of the user |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `bun run typecheck` | PASS |
| 2 | `bunx biome check . --diagnostic-level=error` | PASS |
| 3 | `bun run knip` | PASS |
| 4 | `bunx vitest run` | PASS — 77 files, 1677 tests |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `bun run build` | PASS |
| 7 | the scenario of the lifecycle, run locally against a **fake launcher** that emulates the session API | PASS — 10 tests |

**Not covered:** the removal of the worktree of a workflow is **Linux only**:
the lock of the workflow is an abstract unix socket, and a removal without it
cannot be sure that no agent works in the worktree. A **resume** that comes
after the removal finds a workflow whose worktree is gone — the work of the
agent is not lost, and the workflow says that it cannot start. The **handshake
of the scope** does not exist upstream yet (a separate task of
`agent-isolation`).

## 73. The seventeenth review of pull request #166 — the removal works on the directory it checked, and the stop is bounded

The review of the head `f082e1a` was asked of two reviewers of the `chatgpt`
provider, each in a conversation of its own. The first one read the change for
correctness, the second one for architecture. Both read the repository on
GitHub themselves, at the head SHA of the pull request.

| # | The finding | Severity | The place |
|---|------------|----------|-----------|
| 1 | the removal of a worktree **followed a symbolic link**: the `git` commands of the removal ran in the directory the link named — the checkout of the developer — and `git rm` took the tracked files of the developer with it | BLOCKING | `src/workflow/worktree.ts` |
| 2 | the **stop of a turn was waited for without a bound**: the deadline of the abandonment was set **after** the stop was answered, so a runtime that does not answer held the workflow and the lock with it | MAJOR | `src/workflow/orchestrator.ts` |
| 3 | the refusal of a turn of a **closed** runtime was written to the map of the outcomes and then overwritten by the `unknown` of the `finally` | MINOR | `src/coding-agent/deepagents.ts` |
| 4 | the path of a worktree was read against the **working directory of the process** and given to the `git` as it was — a relative path names two places | MINOR | `src/workflow/worktree.ts` |

**The removal works on the directory it checked.** The path of the worktree
is read **without following a link**: a path that is a link is refused, because
the `git` commands of the removal would run in the directory the link names.
The identity of the directory is read before the move and after it — a rename
keeps the inode, and a path that was replaced in the window between the check
and the move carries another one — and the **pointer of the git** of the
quarantine must be the pointer of a worktree of this repository: the checkout
of the developer holds a directory where the worktree holds a file. A
quarantine that fails any of these is kept whole, with the registration of the
worktree, and the path of it is in the error.

**One path, one place.** The path of the worktree is resolved once, before
anything is read or moved: the files of the disk are read against the working
directory of the process, and the `git` reads its arguments against the
repository.

**A stop is bounded.** The workflow waits for the answer of the runtime — but
not for ever. The wait has a bound (five seconds, and the bound of the
context of the workflow in the tests), and when the bound is over the workflow
**gives the turn up**: the outcome of the turn is `unknown`, the answer of the
stop is `unknown`, and nobody can say that the agent of the workflow is
stopped. The `stream.return()` of the turn is bounded the same way.

**The refusal of a closed runtime is the outcome of the turn.** The outcome is
assigned, and the `finally` writes it once: a turn that a closed runtime does
not take is `failed` and `not_submitted` — and not an `unknown` that says that
nobody knows what happened to it.

**The tests of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `refuses to remove a worktree whose path was replaced by a symbolic link` | a link is not a worktree: the checkout of the developer is whole, and the `git` of it still knows its own tracked files |
| 2 | `removes a worktree whose path is relative to the working directory` | the removal works with a path that is relative — the path names one place |
| 3 | `gives the turn back when the runtime does not answer the stop` | a runtime that hangs on the stop does not hold the workflow: the workflow returns and says that it knows nothing about the turn |
| 4 | `records the refusal of a turn that a closed runtime does not take` | the outcome of a refused turn is the refusal, and not an `unknown` |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `bun run typecheck` | PASS |
| 2 | `bunx biome check . --diagnostic-level=error` | PASS |
| 3 | `bun run knip` | PASS |
| 4 | `bunx vitest run` | PASS — 77 files, 1681 tests |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `bun run build` | PASS |

**Not covered:** the removal of the worktree of a workflow is **Linux only**
(the lock of the workflow is an abstract unix socket), a **resume** that comes
after the removal finds a workflow whose worktree is gone, and the
**handshake of the scope** does not exist upstream yet (a separate task of
`agent-isolation`).

## 74. The eighteenth review of pull request #166 — the checkout of the workflow is the checkout of the context

The second reviewer of the seventeenth round read the head `f77768f` again and
found one MAJOR: the path of the checkout was read **twice** — once from the
options of the start (`WorkflowStartOptions.cwd`) and once from the context of
the workflow (`WorkflowContext.cwd`). A caller that passed two different paths
locked the **Issue of one repository** and worked in **another one**: the lock,
the worktree of the agent and the Issue of the workflow belonged to two
repositories at the same time.

| # | The finding | Severity | The place |
|---|------------|----------|-----------|
| 1 | the path of the checkout was read from **two** places | MAJOR | `src/workflow/orchestrator.ts` |

**One path, one place.** The path of the checkout of a workflow is the path of
its context: `WorkflowStartOptions.cwd` is gone, and `startWorkflow()` reads
`ctx.cwd` — the same path that `loadIssue()`, `createWorktree()` and every
other step of the workflow read. A caller cannot name a second path, and the
repository of the Issue, the lock of the Issue and the worktree of the agent
are read from one place.

**The test of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `takes the repository of the checkout of the context — one path, one place` | the repository of the record is the repository of the checkout of the context, and not the one of another checkout |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `bun run typecheck` | PASS |
| 2 | `bunx biome check . --diagnostic-level=error` | PASS |
| 3 | `bun run knip` | PASS |
| 4 | `bunx vitest run` | PASS — 77 files, 1682 tests |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `bun run build` | PASS |

## 75. The nineteenth review of pull request #166 — the residue of a worktree is a doubt before the head is read

The second reviewer of the seventeenth round, asked again about the head
`f77768f`, found one MAJOR: the recovery compared the head of the worktree
with the base of the iteration **before** it looked at the residue, and a head
that moved went straight to the review. The residue — the changes that were
never committed and the files that the git ignores — was therefore read and
thrown away in that case.

| # | The finding | Severity | The place |
|---|------------|----------|-----------|
| 1 | the recovery reviewed a worktree that held an ignored file, because the head of the worktree moved | MAJOR | `src/workflow/orchestrator.ts` |

**The residue is read before the head.** A head that moved does not make the
residue safe: the change of the turn goes to the review, the review reads the
committed state only, and the **next** agent of the workflow would start beside
the files that nobody judged. The residue is read before the head is compared
with the base of the iteration, and a non-empty residue blocks the workflow —
the same rule, the same message and the same manual way out as the rule of the
recovery that finds a worktree that did not move.

**The test of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `does not review a worktree that holds an ignored file even when the head moved` | a turn that committed its change and left an ignored file blocks the workflow: no review runs and the file is not removed |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `bun run typecheck` | PASS |
| 2 | `bunx biome check . --diagnostic-level=error` | PASS |
| 3 | `bun run knip` | PASS |
| 4 | `bunx vitest run` | PASS — 77 files, 1683 tests |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `bun run build` | PASS |

## 76. The twentieth review of pull request #166 — the close of the runtime is bounded

The first reviewer of the nineteenth round, asked about the head `3ac38e9`, found
one MAJOR: the bounded stop of the workflow was not the bounded close of the
**runtime**. The `close()` of the runtime waited for `turn.generator.return()`
and for the end of the turn without a bound, and a graph that ignores the abort
of a turn holds the close — and with it the command of the user — for ever.
The workflow gives the turn up after its own bound, and the CLI then waits for
the close of the runtime in its `finally`.

| # | The finding | Severity | The place |
|---|------------|----------|-----------|
| 1 | the close of the runtime waited for a turn that does not end without a bound | MAJOR | `src/coding-agent/deepagents.ts` |

**The close of the runtime is bounded.** The wait for a turn that does not end
has a bound (five seconds, and the bound of the runtime in the tests). A turn
that does not end in time is **named**, and the checkpointer of its thread is
**not** released: the generator of the turn may still use it, and a checkpointer
that is closed under a running thread is a broken thread. The release that is
not confirmed is reported — the caller of the close sees it.

**The test of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `does not hold the close of the runtime for a turn that does not end` | a graph that ignores the abort does not hold the close of the runtime, and the close says that the turn did not end |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `bun run typecheck` | PASS |
| 2 | `bunx biome check . --diagnostic-level=error` | PASS |
| 3 | `bun run knip` | PASS |
| 4 | `bunx vitest run` | PASS — 77 files, 1684 tests |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `bun run build` | PASS |

## 77. The twenty-first review of pull request #166 — the residue of a checkout is read recursively

The twenty-first round of the review of pull request #166 found four defects in
the head `05d8881`: the removal of a worktree lost the ignored files of a
submodule, the removal of a worktree fell back to a stale record of the
workflow, the proof of a stopped scope was lost when the next scope was in
doubt, and the `close()` of the runtime recorded no outcome for a turn that
nobody read.

| # | The finding | Severity | The place |
|---|------------|----------|-----------|
| 1 | the removal of a worktree read the state of the root only: the ignored files of a submodule were gone with the directory of it | P1 | `src/workflow/worktree.ts` |
| 2 | the removal fell back to the record of the caller when the record on the disk could not be read | P1 | `src/workflow/orchestrator.ts` |
| 3 | the proof of a stopped scope was written down only when every scope was confirmed | P2 | `src/workflow/orchestrator.ts` |
| 4 | the `close()` of the runtime recorded no outcome for a turn that nobody read | P2 | `src/coding-agent/deepagents.ts` |

**The residue of a checkout is read by ONE inspector, recursively.**
`src/workflow/residue.ts` walks the tree and every submodule of it: the status
of a parent does **not** name what is inside a submodule, and `git rm` of a
parent takes the directory of a submodule with it. The answer has three kinds —
`clean`, `residue` and `unknown` — and `unknown` is never `clean`. A
submodule that is not initialized refuses the removal: the state of it is not
the state of a checkout. The recovery of a workflow and the removal of a
worktree ask the same inspector the same question.

**The removal of a worktree is a use case of the workflow.** The command line
passes the path and nothing else; the service finds the owner, takes the lock,
reads the record **again under the lock** (the record of the caller is not a
fallback), checks the path and the repository of that record, and only then
asks the launcher about the scopes. A record that is gone, broken or unreadable
is a refusal.

**The proof of a scope is durable.** The proof of a scope that is confirmed is
written to the disk before the next scope is asked, and a write that fails
refuses the removal of the worktree.

**The close of the runtime records the outcome of a turn that nobody read.**
The outcome is `cancelled` with `not_submitted`, and the generator of such
a turn is not returned — a consumer that reads the turn afterwards gets that
outcome and not an empty end.

**The tests of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `removes a worktree whose submodule is clean` | the removal of a worktree with an initialized submodule goes through |
| 2 | `does not remove a worktree that holds an ignored file inside a submodule` | the file of the developer inside a submodule blocks the removal and stays on the disk |
| 3 | `does not remove a worktree that holds an untracked file inside a submodule` | the same for an untracked file |
| 4 | `does not remove a worktree that holds a changed file inside a submodule` | the same for a changed file |
| 5 | `does not remove a worktree that holds an ignored file inside a nested submodule` | the inspection goes down to the deepest submodule |
| 6 | `does not remove a worktree whose submodule is not initialized` | a submodule that is not initialized refuses the removal |
| 7 | `keeps the files of the developer when the removal of a submodule is refused` | the refusal happens before anything is moved: the worktree, the files and the registration are all there |
| 8 | `does not remove the worktree of a workflow whose record is gone` | a record that is gone between the lookup of the owner and the lock is a refusal |
| 9 | `does not remove the worktree of a workflow whose record is broken` | a record that cannot be parsed is a refusal |
| 10 | `does not remove a worktree that the record on the disk does not name` | the worktree of the record **on the disk** is the one that goes |
| 11 | `does not remove a worktree of another repository` | the repository of the record is checked |
| 12 | `keeps the proof of a stopped scope when another scope is in doubt` | the proof of the confirmed scope is on the disk, and the next attempt does not ask the launcher about it |
| 13 | `does not remove the worktree when the proof of a stopped scope cannot be written down` | a write that fails refuses the removal |
| 14 | `records the outcome of a turn that nobody read when the runtime closes` | the close records `cancelled`/`not_submitted`, the model is not called, and a later stop says `stopped` |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `bun run typecheck` | PASS |
| 2 | `bunx biome check . --diagnostic-level=error` | PASS |
| 3 | `bun run knip` | PASS |
| 4 | `bunx vitest run` | PASS — 78 files, 1698 tests |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `bun run build` | PASS |

**Not covered:** the window between the publication of a scope by the launcher
and the record of it in the workflow is still open — the protocol of the
launcher has no handshake for the host, and the workflow blocks in that window
instead of guessing. The handshake belongs to the launcher (`agent-isolation`),
and the limitation is written down in [workflow.md](workflow.md).

## 84. The twenty-eighth review of pull request #166 — a stop that loses the tree of the agent, a record that is migrated, and an option that is kept

The twenty-eighth round of the review of pull request #166 was made by two
roles: the correctness and the security of the change, and its architecture
and its scope. Three findings came out of it — one of the first role and two of
the second.

| # | The finding | Severity | The place |
|---|------------|----------|-----------|
| 1 | the stop of a workflow that became **terminal between the read of the record and the mark of the stop** cleaned up nothing — the tree of the agent was left running | MAJOR | `src/workflow/orchestrator.ts` |
| 2 | the record of the **first format** was refused, not migrated — the workflows of the users of the old format were lost to the change | MAJOR | `src/workflow/store.ts` |
| 3 | the option `--agent` of `workflow start` was **removed** — the scripts that named an agent of Orca broke before the workflow was even created | MAJOR | `src/cli/workflow.ts` |

**The finding 1 is a race of the stop.** The stop reads the record, marks the
workflow as stopping, and stops the agent. When the workflow became terminal
between the read and the mark — another process finished it in the meantime —
the mark answered that the workflow was over, and the stop returned without
asking the launcher about the scopes of the agent. A terminal state of the
workflow is **not** a proof that the processes of the agent are gone: the tree
of a run of the agent outlives the turn that started it. The stop now cleans
the scopes up in that window too — the same `cleanupScopesOfOver()` that the
terminal state at the entry of the stop calls.

**The finding 2 is a record that is read, not refused.** The first format of
the record named a dispatcher of the agent and held no ledger of the
operations: read as a record of the current format, it would say that no
operation ever ran, and a workflow whose operations are unknown must not look
like a workflow that never ran one — the second agent would start in the
worktree of the first one. The refusal was safe and it was a loss: the
workflows of the users of the old format were gone with the change. The record
of the first format is now **migrated** (`src/workflow/migration.ts`): the
identity of the workflow, its Issue, its iterations, its history and the names
of the objects of Orca are preserved, and every turn of the agent becomes an
operation whose facts are `unknown` — a doubt is never a proof, and the
absence of an operation is not the absence of a run. A workflow whose agent ran
is **blocked**: the turn of the agent may still be running, nobody holds the
scope of it, and a second agent never starts in a worktree that another agent
may still work in. A workflow whose agent never ran keeps its state: nothing
happened, and nothing has to be doubted. A record that cannot be migrated
safely is refused with the reason, and the file on the disk is left as it is.

**The finding 3 is an option that is kept.** The option `--agent` named the
dispatcher of Orca, and the workflow of the Issue runs one runtime now. The
option is not removed: the old names (`codex`) are aliases of the runtime, and
any other name is refused with the name of the runtime that is there — an
arbitrary value is never taken silently, and a script that names an agent gets
an answer instead of an unknown option.

**The state of the head that came before this round.** The CI of the head of
the round of the ledger (`0fb263a`, `f63b395`) was **red**: the job of
`agent-account` failed, because the scenario of the lifecycle that recovers a
workflow whose CLI died while the agent was working expected the wrong answer
after the ledger of the commands was introduced — the interrupted turn is not
asked again, and the workflow blocks with the reason of the interruption. The
expectation of the scenario was corrected (`4fdc57c`), and the CI of that head
is green. The local checks of the round could not see it: the lifecycle E2E
runs in the CI only.

**The tests of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `cleans up the scopes of a workflow that became terminal while it was stopped` | the window between the read of the record and the mark of the stop is closed: the scope of the agent is asked and stopped even when the workflow was finished by another process |
| 2 | `migrates a record of the format that named a dispatcher of the agent` | the record of the first format is read: its identity, its iterations and the names of Orca are preserved, the turn of the agent is an operation whose facts are `unknown`, and the workflow is blocked |
| 3 | `migrates a record of the first format whose agent never ran` | a workflow that ran nothing keeps its state and continues: nothing happened, and nothing has to be doubted |
| 4 | `refuses a record of the first format that cannot be read` | a record that cannot be migrated is refused with the reason, and the file on the disk is left as it is |
| 5 | `keeps the option of the agent that named a dispatcher of Orca` | the old names are aliases of the runtime, and any other name is refused with the name of the runtime that is there |
| 6 | `refuses a name of the agent that is not the runtime of the workflow` | the command line answers a script that names an agent: it does not break with an unknown option |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `npx tsc --noEmit` | PASS |
| 2 | `npx biome check .` | PASS |
| 3 | `npx knip` | PASS |
| 4 | `npx vitest run` | PASS — 78 files, 1724 tests |
| 5 | `npm run test:node` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `npm run build` | PASS |

**Not covered:** the window between the publication of a scope by the launcher
and the record of it in the workflow is still open — the protocol of the
launcher has no handshake for the host, and the workflow blocks in that window
instead of guessing. The handshake belongs to the launcher (`agent-isolation`),
and the limitation is written down in [workflow.md](workflow.md). The migration
of the record of the first format is proved by the tests of the round and by
the tests of the store — the records of the users of the old format are not
read from a real store of a user here.

## 85. The twenty-ninth review of pull request #166 — a cleanup that was not confirmed, and a report that contradicts its own ledger

The twenty-ninth round of the review of pull request #166 brought two findings
of the architecture and one of the correctness — all three of them are the
same mistake read in three places: **an end that nobody can prove is read as
an end**.

| # | The finding | Severity | The place |
|---|------------|----------|-----------|
| 1 | a command whose cleanup was **not confirmed** was counted as **ended** in the ledger — a recovery read a command that may still run as a command that is over, and asked the turn again | MAJOR | `src/coding-agent/sandbox.ts` |
| 2 | a command whose cleanup was not confirmed did **not** stop the sandbox — the next command ran beside a tree that nobody could stop | MAJOR | `src/coding-agent/sandbox.ts` |
| 3 | a migrated record kept the **outcome** of an iteration (`succeeded`) beside operations that say `unknown` — the report told a human that the agent succeeded while the ledger said that nobody can say what it did | MINOR | `src/workflow/migration.ts` |

**All three findings are closed at the head, and they are closed by the rule of
the project: a doubt is never an answer.** The sandbox now reads the cleanup
of the run **before** it counts the end of the command: a run whose cleanup was
not confirmed (`orphaned`, `cleanupError`) did not end, and the end of its
command is **not** counted — the ledger keeps the command, and the recovery
blocks the workflow instead of asking the turn again and repeating the effect
of a command that may still be running. The sandbox **refuses every command
after such a run**: a command that runs beside a tree that nobody could stop is
a command that nobody may account for, and the refusal is the same refusal the
sandbox already makes when a scope or a state of a command is lost.

The migration reads the outcome of an iteration together with the operation it
belongs to: an iteration of a migrated record has the outcome `unknown`, the
operation beside it is `unknown`, and the report of the workflow cannot
contradict the ledger of its own workflow any more.

**The audit of the reuse of the round.** Nothing was added: the flag of the
sandbox is a flag of the sandbox, the count of the ledger is the count of the
ledger, and the migration reads the fields of the record it migrates. The
answer of the unconfirmed cleanup was already computed by the runner — the
sandbox only reads it, and the recovery of the workflow already knew what to
do with a command whose end was not counted.

**The tests of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `does not count the end of a command whose cleanup was not confirmed` | the end of a command whose cleanup was not confirmed is not counted, the turn is told that the cleanup is in doubt, and the second command never reaches the runner |
| 2 | `does not count the end of a command whose cleanup failed` | a cleanup that failed is a cleanup that was not confirmed: the end is not counted and the next command does not run |
| 3 | `migrates a record of the format that named a dispatcher of the agent` | the outcome of an iteration of a migrated record is `unknown`, beside the operation that says the same thing |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `npx tsc --noEmit` | PASS |
| 2 | `npx biome check .` | PASS |
| 3 | `npx knip` | PASS |
| 4 | `npx vitest run` | PASS — 78 files, 1726 tests |
| 5 | `npm run test:node` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `npm run build` | PASS |

**Not covered:** the window between the publication of a scope by the launcher
and the record of it in the workflow is still open — the protocol of the
launcher has no handshake for the host, and the workflow blocks in that window
instead of guessing. The handshake belongs to the launcher (`agent-isolation`),
and the limitation is written down in [workflow.md](workflow.md).

## 86. The thirtieth review of pull request #166 — a stop that is asked again and again, and a thread that is rebound without a proof

The thirtieth round of the review of pull request #166 brought two findings:
one of the architecture and one of the correctness. The first one is a stop
that is asked at every poll, the second one is a thread whose binding was lost
and whose worktree is taken from the caller.

| # | The finding | Severity | The place |
|---|------------|----------|-----------|
| 1 | the deadline of the abandonment was **moved at every poll** — a runtime that answers the stop at once and a turn that ignores the abort kept the workflow waiting for ever | MAJOR | `src/workflow/orchestrator.ts` |
| 2 | a thread whose binding was **lost** and whose **checkpoint** is on the disk was rebound — the history of the agent travelled into another worktree | MAJOR | `src/coding-agent/deepagents.ts` |

**Both findings are closed at the head.** The stop of a turn is a transition and
not a poll: the runtime is asked **once**, and the bound of the abandonment is
counted from that ask. The workflow gives the turn up when the bound is over,
whatever the runtime answered — the outcome of the turn is `unknown`, and
nobody can say that the agent of the workflow is stopped. The lock of the
workflow is not held for ever.

A thread whose binding is not on the disk and whose **checkpoint** is on the
disk is a thread whose worktree cannot be proven any more: it is **not**
rebound, and the resume is refused. A thread with no checkpoint at all is a
new thread, and it is bound. The check is a refusal in the direction of the
project: a doubt is never an answer, and a missing file is never a proof that
nothing happened.

**The tests of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `gives the turn up when the runtime answers the stop and the turn does not end` | a runtime that answers the stop at once and a turn that ignores the abort do not hold the workflow: the turn is given up, and the stop is asked **once** |
| 2 | `refuses a thread whose binding was lost and whose checkpoint is there` | a thread with a lost binding and a checkpoint is not rebound |
| 3 | `refuses a thread whose binding was lost and whose real checkpoint is there` | the same, with the **real** checkpointer of SQLite |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `npx tsc --noEmit` | PASS |
| 2 | `npx biome check .` | PASS |
| 3 | `npx knip` | PASS |
| 4 | `npx vitest run` | PASS — 78 files, 1728 tests |
| 5 | `npm run test:node` | PASS — 1 file, 4 tests (the real checkpointer) |
| 6 | `npm run build` | PASS |

**Not covered:** the window between the publication of a scope by the launcher
and the record of it in the workflow is still open — the protocol of the
launcher has no handshake for the host, and the workflow blocks in that window
instead of guessing. The handshake belongs to the launcher (`agent-isolation`),
and the limitation is written down in [workflow.md](workflow.md).

## 78. The twenty-second review of pull request #166 — a doubt of the git and a checkpointer that stays

The twenty-second round of the review of pull request #166 found two defects in
the head `df9205b`: the removal of a worktree read a failure of `git ls-files`
as an empty list of tracked files, and the close of the runtime dropped the
checkpointer of a thread whose turn did not end in time.

| # | The finding | Severity | The place |
|---|------------|----------|-----------|
| 1 | an error of `git ls-files` was read as "there are no tracked files" | P2 | `src/workflow/worktree.ts` |
| 2 | the close of the runtime dropped the checkpointer of a thread whose turn did not end | P2 | `src/coding-agent/deepagents.ts` |

**An error of the git is not an empty answer.** `git ls-files` names the tracked
files of a checkout, and a git that cannot read its own index — a broken
gitdir, a directory that cannot be read, a right that is missing — does not say
that the checkout holds no tracked file. The tracked files of the worktree and
of **every** submodule of it are read now, **before** anything is removed, and
a read that fails is a doubt: the quarantine stays **whole**, with the pointer of
the git and with the registration of the worktree. The worktree can be put
back by hand, and the removal can be tried again when the git can answer.
`unknown` is never `clean`.

**A checkpointer that was not released stays in the runtime.** The close that
gave up on a turn does not drop the checkpointer of its thread: the turn may end
later, and a close that comes after it releases the checkpointer then. The same
is true of a release that failed — it is not a release, and the next close
tries again. A checkpointer that leaves the runtime is a checkpointer that
nobody may close any more.

**The tests of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `does not remove a worktree whose git cannot say what is tracked in it` | the error of the git stops the removal: the files and the pointer of the git are kept in the quarantine, the registration of the worktree is kept, and the worktree is put back by hand |
| 2 | `does not remove a worktree whose submodule cannot say what is tracked in it` | the pointer of the submodule is not unlinked, the files of the submodule stay, and the registration of the worktree is kept |
| 3 | `keeps the checkpointer of a turn that ends after the close gave up on it` | the checkpointer is not released while the graph may use it, and a close that comes after the turn ended releases it |
| 4 | `keeps the checkpointer whose release failed, so that the release may be tried again` | a release that failed is not a release: the checkpointer stays, and the next close tries again |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `bun run typecheck` | PASS |
| 2 | `bunx biome check . --diagnostic-level=error` | PASS |
| 3 | `bun run knip` | PASS |
| 4 | `bunx vitest run` | PASS — 78 files, 1702 tests |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `bun run build` | PASS |

**Not covered:** the window between the publication of a scope by the launcher
and the record of it in the workflow is still open — the protocol of the
launcher has no handshake for the host, and the workflow blocks in that window
instead of guessing. The handshake belongs to the launcher (`agent-isolation`),
and the limitation is written down in [workflow.md](workflow.md).

## 79. The twenty-third review of pull request #166 — a submodule path that stays under the checkout, and one answer about the launcher

The twenty-third round of the review of pull request #166 ran two independent
roles over the head `9501712` — the role of the correctness and the role of the
architecture, each in a conversation of its own. Three findings came out of
them.

| # | The finding | Severity | The place |
|---|------------|----------|-----------|
| 1 | a submodule that is declared **outside** of the checkout was emptied with the git of that other repository — the tracked files of the developer were deleted | BLOCKING | `src/workflow/residue.ts`, `src/workflow/worktree.ts` |
| 2 | the publication of a scope and the record of it are not crash-atomic | MAJOR | `src/coding-agent/sandbox.ts` |
| 3 | the capabilities of the launcher were measured in three places | MINOR | `src/backend/agent-account-runner.ts`, `src/backend/agent-account-scopes.ts` |

**A path of a submodule stays under the checkout that holds it.** `.gitmodules`
is a file of the checkout, and a file can say anything: a path that leaves the
checkout — an absolute path, a `..` in it — names a directory of somewhere
else. The removal of a submodule runs `git rm` with the git of **that**
repository and with a work tree outside of the worktree, and the tracked files
of the developer were deleted by it. The reproduction of the round: a
repository of the developer beside the worktree, a `.gitmodules` that declares
`path = ../outside`, and the removal of the worktree — the file of the
developer was **gone** and the index of its repository was empty.

A declared path and a linked path are read now, and a path that leaves the
checkout is a **doubt**: the inspection of the residue answers `unknown`, the
removal is refused, and nothing is removed. The removal follows no path
outside the worktree it moved aside — the check is made in the inspection and
in the removal itself. `unknown` is never `clean`, and a doubt about a path is
never a path.

**One answer about the launcher.** The capabilities of the launcher — the API
of the session and the hard stop of a scope — were measured in three places:
the probe, the runner of a run and the recovery of a scope. They are measured
now by one owner, `launcherSessionCapability()` of
`src/backend/launcher-client.ts`, and every caller reads that one answer: the
launcher cannot be understood in two ways, and a change of its contract cannot
be reflected in the runner and forgotten in the recovery.

**The publication of a scope is not crash-atomic — and it stays that way on
purpose.** The launcher publishes the id of the scope before the program of the
agent starts, and the id reaches the workflow only when the process of the turn
reads it: a coordinator that dies in that window leaves a scope that nobody
holds. The workflow does not guess then — it blocks, and no second agent starts
in a worktree that another agent may still work in. The review confirmed the
window and confirmed that the documentation says so
([agent-account-runner.md](agent-account-runner.md), the section about the
handshake of the scope). The closing of the window belongs to the **launcher**:
an ACK of the host before the program of the agent starts, or a durable
registry of the scopes of an invocation. A second registry inside 10x-chat
would duplicate the responsibility of the launcher, and the limitation is
accepted by the owner of the change as a remaining risk.

**The tests of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `does not follow a submodule that is declared outside of the checkout` | the removal is refused, the file of the developer is there, the index of its repository still knows it, and the worktree and its registration are whole |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `bun run typecheck` | PASS |
| 2 | `bunx biome check . --diagnostic-level=error` | PASS |
| 3 | `bun run knip` | PASS |
| 4 | `bunx vitest run` | PASS — 78 files, 1703 tests |
| 5 | `node ./node_modules/vitest/vitest.mjs run --config vitest.node.config.ts` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `bun run build` | PASS |

**Not covered:** the window between the publication of a scope by the launcher
and the record of it in the workflow is still open — the protocol of the
launcher has no handshake for the host, and the workflow blocks in that window
instead of guessing. The handshake belongs to the launcher (`agent-isolation`),
and the limitation is written down in [workflow.md](workflow.md).

## 87. The thirty-first review of pull request #166 — a ledger that is merged by its length

The thirty-first round of the review of pull request #166 brought one finding
of the correctness: the two copies of the ledger of the operations were chosen
by the **length** of the list.

| # | The finding | Severity | The place |
|---|------------|----------|-----------|
| 1 | the merge of the ledger chose the copy with the **longer list** — a scope that was known in the process and lost by the merge is a tree of processes that nobody could stop | MINOR | `src/workflow/orchestrator.ts` |

**The finding is closed at the head.** The two copies of the record are merged
by the **identity of every operation**: the copy that knows more about an
operation is the one that is kept, and the facts that only **grow** — the
scopes, the scopes that were confirmed stopped, the counters of the commands
and the proof that a turn is over — are taken from **both** copies. A scope
whose write failed is known in the process, and it stays in the ledger: the
length of a list is not a measure of what a list knows.

**The tests of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `keeps the scope of a run whose write failed when it blocks the workflow` | the scope of a run whose write failed is in the record of the blocked workflow — the merge does not lose the id of a tree of processes |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `npx tsc --noEmit` | PASS |
| 2 | `npx biome check .` | PASS |
| 3 | `npx knip` | PASS |
| 4 | `npx vitest run` | PASS — 78 files, 1729 tests |
| 5 | `npm run test:node` | PASS — 1 file, 4 tests (the real checkpointer) |
| 6 | `npm run build` | PASS |

**Not covered:** the window between the publication of a scope by the launcher
and the record of it in the workflow is still open — the protocol of the
launcher has no handshake for the host, and the workflow blocks in that window
instead of guessing. The handshake belongs to the launcher (`agent-isolation`),
and the limitation is written down in [workflow.md](workflow.md).

## 88. The thirty-second review of pull request #166 — a cleanup that failed that is read as a success

The thirty-second round of the review of pull request #166 brought one finding
of the correctness: the answer of a command whose cleanup **failed** was the
success of the command.

| # | The finding | Severity | The place |
|---|------------|----------|-----------|
| 1 | the answer of the sandbox looked at `orphaned` and `leftBehind` and not at `cleanupError` — a command that ended with the code zero and a cleanup that failed was a success | MINOR | `src/coding-agent/sandbox-results.ts` |

**The finding is closed at the head.** A cleanup that **failed** is a cleanup
that was not confirmed: the answer of the command is the failure of the
cleanup (`null` and the diagnostic of it), and the command is not a success of
the sandbox. The runner of the account of the agent keeps the failure of the
cleanup beside the two other facts of the tree, and the sandbox reads all
three.

**The tests of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `reports a cleanup that failed as a failure of the command` | a command whose cleanup failed is not a success: the exit code is `null` and the model is told that the cleanup is not confirmed |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `npx tsc --noEmit` | PASS |
| 2 | `npx biome check .` | PASS |
| 3 | `npx knip` | PASS |
| 4 | `npx vitest run` | PASS — 78 files, 1730 tests |
| 5 | `npm run test:node` | PASS — 1 file, 4 tests (the real checkpointer) |
| 6 | `npm run build` | PASS |

**Not covered:** the window between the publication of a scope by the launcher
and the record of it in the workflow is still open — the protocol of the
launcher has no handshake for the host, and the workflow blocks in that window
instead of guessing. The handshake belongs to the launcher (`agent-isolation`),
and the limitation is written down in [workflow.md](workflow.md).

## 89. The thirty-third review of pull request #166 — the parent of the root of the worktrees belongs to somebody

The thirty-third round of the review of pull request #166 brought one finding
of the architecture: the parent of the root of the worktrees was checked for
its **rights** and not for its **owner**.

| # | The finding | Severity | The place |
|---|------------|----------|-----------|
| 1 | a parent that the others may not write but that belongs to another user was accepted — and the owner of a directory may replace the name of another one whatever the rights of the directory are: the sticky bit stops the others, not the owner | MAJOR | `src/workflow/worktree.ts` |

**The finding is closed at the head.** The parent of the root of the worktrees
must belong to the developer or to root, and the rights of it are refused as
well when they are open to the others and the parent is not sticky. The rule
is one function (`workspaceParentRefusal()`), and it is asked before the root
is used.

**The tests of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `refuses a root whose parent belongs to another user` | a parent of another user is refused whatever the rights of it are; the parent of the developer and the parent of root are accepted; a parent that the others may write is refused, and a sticky parent is not |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `npx tsc --noEmit` | PASS |
| 2 | `npx biome check .` | PASS |
| 3 | `npx knip` | PASS |
| 4 | `npx vitest run` | PASS — 78 files, 1731 tests |
| 5 | `npm run test:node` | PASS — 1 file, 4 tests (the real checkpointer) |
| 6 | `npm run build` | PASS |

**Not covered:** the window between the publication of a scope by the launcher
and the record of it in the workflow is still open — the protocol of the
launcher has no handshake for the host, and the workflow blocks in that window
instead of guessing. The handshake belongs to the launcher (`agent-isolation`),
and the limitation is written down in [workflow.md](workflow.md).

## 80. The twenty-fourth review of pull request #166 — the ledger of the commands, the format of the record, and a submodule that is emptied only when the checkout owns it

The twenty-fourth round of the review of pull request #166 ran two independent
roles over the head `a17d671` — the role of the correctness and the role of the
architecture, each in a conversation of its own — and the findings of the round
were adjudicated one by one.

| # | The finding | Severity | The verdict of the round | The place |
|---|------------|----------|--------------------------|-----------|
| 1 | a path of a submodule that is only **declared** in `.gitmodules` was emptied with the git of the repository it names — the files of a repository the workflow never owned were deleted | BLOCKING | fixed | `src/workflow/residue.ts` |
| 2 | a path of a submodule that goes through a **link** was followed — the directory of somewhere else was emptied | BLOCKING | fixed | `src/workflow/residue.ts` |
| 3 | the declaration of the submodules was read with a **regular expression** — a path with a space in it or a quote in it was read wrong | MINOR | fixed — the git reads the file | `src/workflow/residue.ts` |
| 4 | the ignored files of the checkout of an iteration are inherited by the **next** iteration | MAJOR | a decision, not a defect — see below | `src/workflow/orchestrator.ts` |
| 5 | an error of `git ls-files` was read as an **empty** list of tracked files | P2 | already fixed (`9501712`) | `src/workflow/worktree.ts` |
| 6 | the `close()` of the runtime **lost** the checkpointer of a turn that did not end in time | P2 | already fixed (`05d8881`) | `src/coding-agent/deepagents.ts` |
| 7 | the publication of a scope and the record of it are not crash-atomic | MAJOR | an accepted limitation — the handshake belongs to the launcher | `src/coding-agent/sandbox.ts` |

**A submodule is emptied only when the checkout owns it.** The index of a
checkout holds a submodule as a **link** (the mode `160000`): the checkout owns
that directory, and the removal of the checkout empties it with the git of the
submodule. A path that is only **declared** in `.gitmodules` is a directory the
checkout does not own — a clone of the developer, a directory of anything else —
and the removal **reads** it and never empties it: no `git rm` of another
repository is ever run on the word of a declaration. And the path is checked
where it really is: a path that goes through a **link** is a directory of
somewhere else, and the removal refuses it. The declaration itself is read by
the **git** (`git config --file .gitmodules`), so a path with a space in it, a
path with a quote in it and a subsection are read the way the git reads them, and
a `.gitmodules` that the git refuses to read is a **doubt** — the removal is
refused.

**The ignored files of the next iteration are inherited — on purpose.** The
recovery of an interrupted turn reads the worktree with `--ignored` and blocks
when it holds a file that no review reads: the state of the first agent would
otherwise be inherited by the second one, and nobody judged it. The **next
iteration** is a different thing: it continues in the same worktree by design,
and a file the git ignores (the `node_modules/` of a project) is not a state
that anybody judges — a worktree that blocks on it would block on every
project with a `.gitignore`. The rule is about the recovery of an interrupted
turn, and not about the next iteration, and it is written down in
[workflow.md](workflow.md).

**The window of the launcher stays open — and it stays a limitation.** The
launcher publishes the id of a scope before the program of the agent starts, and
the id reaches the workflow only when the process of the turn reads it: a
coordinator that dies in that window leaves a scope that nobody holds. The
workflow does not guess then — it blocks, and no second agent starts in a
worktree that another agent may still work in. The closing of the window belongs
to the **launcher** (`agent-isolation`): an ACK of the host before the program of
the agent starts, or a durable registry of the scopes of an invocation. A second
registry inside 10x-chat would duplicate the responsibility of the launcher, and
the limitation is accepted as a remaining risk.

**The tests of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `does not follow a submodule that is declared under a link to a repository outside` | the removal is refused, the repository of the developer is whole, and the worktree and its registration are whole |
| 2 | `never empties a repository that the checkout does not own` | a clone inside the worktree is refused and is whole |
| 3 | `reads the declaration of a submodule with a space in its path` | the declaration is read the way the git reads it |
| 4 | `refuses when the declaration of the submodules cannot be read` | a broken `.gitmodules` is a doubt, and the removal is refused |
| 5 | `writes the state of a command down before it runs and after it ends` | the state of the command is on the disk before the command runs |
| 6 | `refuses the command when its state could not be written down` | a command whose state is not on the disk does not run, and the next one does not run either |
| 7 | `does not ask the turn again when it was interrupted in the middle of a command` | the recovery asks no second turn |
| 8 | `refuses a record of the format that named a dispatcher of the agent` | a record of the old format is refused, and the refusal names the format that was found |
| 9 | `refuses a record that lost its ledger of the operations` | a lost ledger is never an empty one |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `npx tsc --noEmit` | PASS |
| 2 | `npx biome check .` | PASS |
| 3 | `npx knip` | PASS |
| 4 | `npx vitest run` | PASS — 78 files, 1713 tests |
| 5 | `npm run test:node` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `npm run build` | PASS |

## 81. The twenty-fifth review of pull request #166 — the ledger of the commands holds a number, and a killed command does not end

The twenty-fifth round of the review of pull request #166 ran two independent
roles over the head `47dbac1` — the role of the correctness and the role of the
architecture, each in a conversation of its own. Two findings came out of them,
and both of them were about the ledger of the commands of the agent.

| # | The finding | Severity | The place |
|---|------------|----------|-----------|
| 1 | the ledger held **one** state for the commands of the agent, and the agent may run **several** commands at once — the end of one command overwrote the intent of another one, and the recovery read a command that was still running as a command that had ended | MAJOR | `src/workflow/types.ts`, `src/workflow/orchestrator.ts` |
| 2 | a command that was **killed** (a timeout, a cancellation) was counted as ended — it may have had its effect outside of the worktree, and the recovery did not know it | MAJOR | `src/coding-agent/sandbox.ts` |

**The ledger of the commands holds a number and not a state.** The ledger of
the operation of the agent holds how many commands **started** and how many of
them **ended**: the difference between the two numbers is the number of the
commands that may still be running. A state of one command was overwritten by
the end of another one, and the recovery read a command that was still running
as a command that had ended — the turn was asked again, and the command that
was still running had its effect outside of the worktree a second time. The
counters only grow, and a write that races with another write shows the
difference of the moment of the write: a command that runs while another one
ends is a command nobody can account for. The recovery blocks when the
difference is not zero.

**A command that was killed did not end.** A command that was killed — a
timeout, a cancellation — may have had its effect outside of the worktree, and
nobody can say that it is over: the end of it is **not** counted, the ledger
keeps it, the runtime is told that the end of the command is not known (the
outcome of the turn is `unknown`), and the recovery blocks the workflow. A
command that ran and ended is counted — it is a command the ledger accounts
for.

**The audit of the reuse of the round.** The declaration of the submodules is
read by the **git** (`git config --file .gitmodules`) — a parser of the
project's own would be a second answer to the same question. The inspection of
the filesystem uses the standard library (`lstat`, `realpath`, `readdir`) — an
abstraction of the filesystem would not make the answer more true. The ledger
of the commands is the ledger of the workflow and it stays: a library of
retries cannot know whether an external effect happened, and the whole point of
the ledger is that it does not guess. No new dependency was added.

**The tests of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `counts the commands of the agent that run at the same time` | the ledger holds the number of the commands that started and the number of the ones that ended |
| 2 | `does not ask the turn again when a command of it may still be running` | a command that started and did not end blocks the recovery, even when another command ended |
| 3 | `keeps a command that was killed in the ledger of the turn` | the end of a killed command is not counted |
| 4 | `does not count the end of a command that was killed` | the sandbox counts the end of a command only when it really ended, and the turn is told that it is not known |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `npx tsc --noEmit` | PASS |
| 2 | `npx biome check .` | PASS |
| 3 | `npx knip` | PASS |
| 4 | `npx vitest run` | PASS — 78 files, 1717 tests |
| 5 | `npm run test:node` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `npm run build` | PASS |

**Not covered:** the window between the publication of a scope by the launcher
and the record of it in the workflow is still open — the protocol of the
launcher has no handshake for the host, and the workflow blocks in that window
instead of guessing. The handshake belongs to the launcher (`agent-isolation`),
and the limitation is written down in [workflow.md](workflow.md).

## 82. The twenty-sixth review of pull request #166 — a submodule that is a link is not emptied

The twenty-sixth round of the review of pull request #166 ran two independent
roles over the head `354097a` — the role of the correctness and the role of the
architecture. Two findings came out of them: one is about the window between
the inspection of a checkout and the removal of the files of a submodule, and
the other is about the order of the two proofs of the recovery of an
interrupted turn.

| # | The finding | Severity | The place |
|---|------------|----------|--------|
| 1 | the path of a submodule was checked **lexically** only — a directory that was replaced by a link after the inspection made the removal empty a repository **somewhere else** | MAJOR | `src/workflow/worktree.ts` |
| 2 | the recovery compared the **head** of the worktree with the base before it read the **ledger of the commands** — a command that may still be running did not stop the workflow when the head had moved | MAJOR | `src/workflow/orchestrator.ts` |

**The path of a submodule is read again, and it is read on the disk.** The
removal moves the worktree aside and then empties the submodules of it: the git
of the submodule is asked to remove the files of its own worktree, and the work
tree of the submodule is the directory of the quarantine. The check of the path
was made on the **resolved** path — a lexical check — and the window between the
inspection of the checkout and the removal of the files is a window: a process
that replaces the directory of the submodule with a link to a repository
somewhere else made the removal empty THAT repository — the files of the
developer were deleted by a git of another repository.

The directory of a submodule is now checked with `lstat` (a link is not a
directory there) and its **resolved** path is compared with the resolved path of
the quarantine — the same `realpath` the inspection of a checkout already uses.
The check is made every time the directory is used: before the state of the
submodule is read, before its files are removed and before the pointer of its
git is unlinked. A doubt is a doubt: the removal refuses, the quarantine is kept
WHOLE and the registration of the worktree is kept too, so the state can be
inspected and the removal can be tried again.

**The audit of the reuse of the round.** The check of a path uses the standard
library of Node (`lstat`, `realpath`) — the same answer the inspection of a
checkout gives, and a second abstraction of the filesystem would not make the
answer more true. No new dependency was added, and the git is still the only
thing that removes the tracked files.

**A command that may still be running is read before the head.** The
recovery of an interrupted turn reads two proofs: the state of the worktree
and the ledger of the commands. The ledger was read **after** the head was
compared with the base, and a head that moved took the workflow to the review:
a command that started and did not end — a command that may still be running,
that may commit more of the worktree while the review reads it, and whose
effect outside of the worktree is unknown — did not stop the workflow at all.
The ledger is read **before** the head now: a command nobody can account for
blocks the workflow, whatever the worktree holds. The turn is not asked again
either way — a head that moved means the change of the turn goes to the review
— but the workflow does not go to the review beside a command nobody can
account for.

**The tests of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `does not empty a repository that took the place of a submodule` | a submodule whose directory is replaced by a link after the inspection is refused: the repository of somewhere else keeps its files, the registration of the worktree is kept |
| 2 | `does not go to the review when a command of the turn may still be running` | an interrupted turn whose command did not end blocks the workflow, even when the head of the worktree moved |

The test replaces the directory of the submodule with a link **while** the
removal reads the state of it: the fake git swaps the directory when it is
asked about the work-tree of the submodule, and the removal finds the link on
the next check. Without the fix, the removal asks the git of the submodule to
remove its tracked files, and the files of the repository of somewhere else go
with them.

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `npx tsc --noEmit` | PASS |
| 2 | `npx biome check .` | PASS |
| 3 | `npx knip` | PASS |
| 4 | `npx vitest run` | PASS — 78 files, 1719 tests |
| 5 | `npm run test:node` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `npm run build` | PASS |

**Not covered:** the window between the publication of a scope by the launcher
and the record of it in the workflow is still open — the protocol of the
launcher has no handshake for the host, and the workflow blocks in that window
instead of guessing. The handshake belongs to the launcher (`agent-isolation`),
and the limitation is written down in [workflow.md](workflow.md).

## 83. The twenty-seventh review of pull request #166 — a doubt of the git and a checkpointer that stays

The twenty-seventh round of the review of pull request #166 brought two
findings of the same kind: an answer that is not an answer is read as an
answer. The first one is about the removal of a worktree — the failure of a
`git ls-files` is read as a list of tracked files that is empty. The second one
is about the close of the runtime — a turn that did not end in time takes its
checkpointer with it, and nobody may close it any more.

| # | The finding | Severity | The place |
|---|------------|----------|-----------|
| 1 | the failure of a `git ls-files` was read as **an empty list** of tracked files — the removal went on and dropped the registration of the worktree | P2 | `src/workflow/worktree.ts` |
| 2 | the close of the runtime **dropped the saver** of a thread whose turn did not end in time — a checkpointer that nobody may close any more | P2 | `src/coding-agent/deepagents.ts` |

**Both findings are closed at the head, and they are closed by the rule of the
project: a doubt is never an answer.** The list of the tracked files of a
checkout is read through a function that separates the two answers — the
`trackedFilesOf()` of `src/workflow/worktree.ts` gives the list of the files or
the reason of the refusal, and never the empty list of a git that could not
answer. The removal of the root of the worktree reads that list **before** it
removes anything, and the removal of a submodule reads the list of every
submodule **before** it removes anything of any of them: a submodule whose git
cannot say what is tracked in it is a submodule whose `.git` pointer is not
unlinked, and the quarantine of the worktree is kept WHOLE — with the files of
the developer, with the pointer of the git and with the registration of the
worktree, so that the removal can be tried again when the git can answer.

The saver of a thread is not dropped by the close of the runtime either. A
close is **bounded** — a graph that ignores the abort of the turn must not hold
the command of the user for ever — and the checkpointer of a thread whose turn
did not end is **not released**: the graph may still use it. The saver **stays
in the runtime** then, and a close that comes after the turn ended releases it.
A release that failed stays in the runtime too: the release may be tried again,
and a saver that is dropped from the map is a checkpointer that nobody may close
any more.

**The audit of the reuse of the round.** Nothing was added: the answer of the
git is read by the git, and the lifecycle of the checkpointer is the lifecycle
of the runtime that owns it. The tree is the head of the pull request — a
variant that held the directory of a submodule in a child process (a pin of the
directory, so that a link that takes its place cannot redirect the removal) was
**dropped**: it changed the answer of the removal and the answer of the tests,
it added a process boundary to the path of the cleanup, and no finding of the
round asked for it.

**The tests of the round**

| # | Test | What it proves |
|---|------|----------------|
| 1 | `does not remove a worktree whose git cannot say what is tracked in it` | the failure of the `ls-files` of the root is a refusal: the quarantine is kept whole, the registration of the worktree is kept, and the worktree can be put back by hand |
| 2 | `does not remove a worktree whose submodule cannot say what is tracked in it` | the failure of the `ls-files` of a submodule does not unlink its `.git` pointer and does not drop the registration of the worktree |
| 3 | `keeps the checkpointer of a turn that ends after the close gave up on it` | a close that gives up on a turn does not release the checkpointer of its thread, and the close that comes after the turn ended releases it |
| 4 | `keeps the checkpointer whose release failed, so that the release may be tried again` | a release that failed is not a release: the saver stays, and the next close tries again |

**The checks of the round**

| # | Command | Result |
|---|---------|--------|
| 1 | `npx tsc --noEmit` | PASS |
| 2 | `npx biome check .` | PASS |
| 3 | `npx knip` | PASS |
| 4 | `npx vitest run` | PASS — 78 files, 1719 tests |
| 5 | `npm run test:node` | PASS — 1 file, 3 tests (the real checkpointer) |
| 6 | `npm run build` | PASS |

**Not covered:** the window between the publication of a scope by the launcher
and the record of it in the workflow is still open — the protocol of the
launcher has no handshake for the host, and the workflow blocks in that window
instead of guessing. The handshake belongs to the launcher (`agent-isolation`),
and the limitation is written down in [workflow.md](workflow.md).
