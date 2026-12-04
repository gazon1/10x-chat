# DeepAgents spike (issue #155)

Disposable feasibility harness for the question of [issue #155](../../../../issues/155):
can the official `deepagents` package replace the planned coding-agent loop, and
does it survive the isolation and the crash requirements of 10x-chat?

Nothing in `src/` is touched by this directory. The findings are in
[docs/deepagents-spike.md](../../docs/deepagents-spike.md).

## What it does

| Command                    | What it measures                                                                                                                         |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `node run.mjs isolation`   | the boundary of the `agent-account`: uid, groups, environment, host secrets, symlinks, path escape, descendants, cleanup after a timeout |
| `node run.mjs turn`        | a real task: append to `notes/tick.log`, implement `reverse()`, run `node --test` - inside a disposable git worktree                     |
| `node run.mjs resume`      | the host is killed in the middle of a run; the thread is resumed from the official SQLite checkpointer                                   |
| `node run.mjs crash`       | the same crash without the operation ledger: the side effect of the killed command happens twice                                         |
| `node run.mjs cancel`      | the abort of a run while a command is in flight - with and without the abort signal wired into the backend                               |
| `node run.mjs subagent`    | a subagent of the agent: the model delegates with the `task` tool                                                                        |
| `node run.mjs basesandbox` | the same task through the **official** `BaseSandbox` and its helpers — the shape of the production adapter                               |
| `node run.mjs all`         | every experiment, written to `results/report.json`                                                                                       |
| `node concurrency.mjs`     | the official SQLite checkpointer under three processes of one host                                                                       |

## Layout

| File                           | What it is                                                                                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib/backend.mjs`              | `AgentAccountBackend` - a `SandboxBackendProtocolV2` backend: every file operation and every command runs as the unprivileged `agent` user through `agent-account run` |
| `lib/worktree.mjs`             | the disposable git worktree and the group grants that let the agent account work in it                                                                                 |
| `lib/base-sandbox-backend.mjs` | the official `BaseSandbox` over the three primitives of the launcher — the adapter of production (`#161`)                                                              |
| `lib/report.mjs`               | the sanitizer: the paths of the machine are replaced by their role before the report is written                                                                        |
| `lib/model.mjs`                | the model: `SPIKE_MODEL_*` or the provider of the local mcode profile                                                                                                  |
| `run.mjs`                      | the experiments                                                                                                                                                        |

## Running

```bash
cd spike/deepagents
npm install --no-audit --no-fund
npm rebuild better-sqlite3 --foreground-scripts   # the native module of the checkpointer
node run.mjs all
```

Node **24** was used (`mise` has 22, 24 and 26); the repository itself asks for
Node >= 22. The worktrees live outside the repository
(`~/orca/workspaces/10x-chat/deepagents-spike`) - the agent must not reach the
code of 10x-chat.

The model comes from the environment (`SPIKE_MODEL_API_KEY`,
`SPIKE_MODEL_BASE_URL`, `SPIKE_MODEL`) or from the provider of
`~/.minimax/config.yaml`. The key is never written into the report and never
reaches the environment of the agent.

The report is committed, so it carries no path of the machine: the worktrees,
the temporary directory and the home of the user are replaced by their role
(`<spike-work>`, `<tmp>`, `~`). The self-check of the sanitizer:

```bash
node --test 'lib/**/*.test.mjs'
```

## The sandbox

The host process runs as the developer. Every command of the agent runs as the
`agent` user:

```
agent-account run -- /bin/sh -c '<command>'
```

The environment of that command is fixed (`PATH`, `HOME=/home/agent`, `LANG`,
`SHELL`, `TERM`) - no credential of the developer is inherited. The paths of
the file tools are resolved inside the worktree; a path that leaves it is
refused.

A command that exceeds its bound takes its whole process group down. The
developer may not signal a process of the agent (`EPERM`), so the agent kills
its own group.

## The operation ledger (spike only)

The ledger of `lib/backend.mjs` records every command under the hash of the
command itself (and of its stdin). A command that was already executed is
replayed instead of executed again. It shows that a replay after a crash is
possible.

It is **not** an identity of an operation: the key is the text of the command,
the write of the ledger is not atomic and an operation has no state
(`started` / `completed` / `unknown`). The identity belongs to the
application — [`#157`](https://github.com/gazon1/10x-chat/issues/157). The
ledger is a proof of concept and disappears with the spike.
