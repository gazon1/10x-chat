import { appendFileSync } from 'node:fs';
import { createAgentAccountRunner } from '../../src/backend/agent-account-runner.js';
import { sessionIdIn } from '../../src/backend/launcher-client.js';

/**
 * The CLI that dies — the coordinator of a run of the agent.
 *
 * The lifecycle of a run has to survive the death of the CLI: the scope of a
 * run belongs to the launcher, and after the CLI is gone the launcher is the
 * only thing that can stop the tree of the agent. This file IS that process:
 * it runs ONE command of the agent through the PRODUCTION runner of the
 * account (a sleep that never ends), it writes the id of the scope down, and
 * it waits — until the scenario kills it.
 *
 * The command runs through the runner and not through the graph of the model:
 * the scope belongs to the launcher, and the graph is not what keeps a scope
 * alive. The scenario of the lifecycle spawns this file as a process of its
 * own — it is not a test, and the suite of the scenarios runs the files that
 * end with `.e2e.ts`.
 */

/** The launcher of the account — the absolute path of it. */
const launcher = process.env.TEN_X_CHAT_DEAD_CLI_LAUNCHER ?? '';

/** The worktree of the run — the only tree the command of the agent may work in. */
const worktree = process.env.TEN_X_CHAT_DEAD_CLI_WORKTREE ?? '';

/** The file of the scenario — the proof of what this process did. */
const log = process.env.TEN_X_CHAT_DEAD_CLI_LOG ?? '';

/** Write a line of the log of the scenario. */
function note(line: string): void {
  appendFileSync(log, `${line}\n`);
}

const runner = createAgentAccountRunner({
  command: launcher,
  isolation: 'project',
  lifecycle: 'session',
});

/** The tail of the stderr of the run — the id of the scope is a whole line. */
let pending = '';

try {
  await runner.run('/bin/sh', ['-c', '/bin/sleep 300'], {
    cwd: worktree,
    timeoutMs: 600_000,
    stderrObserver: (chunk: string): void => {
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const id = sessionIdIn(line);
        if (id) note(`scope ${id}`);
      }
    },
  });
  note('ended');
} catch (error) {
  note(`error ${error instanceof Error ? error.message : String(error)}`);
}

// The process stays alive until the scenario kills it: a coordinator that
// ended by itself would take the scope of the run down with it, and the
// scenario would prove nothing.
await new Promise<void>(() => {});
