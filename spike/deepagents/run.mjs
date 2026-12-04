#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AgentAccountBackend } from './lib/backend.mjs';
import { AgentAccountSandbox } from './lib/base-sandbox-backend.mjs';
import { resolveModel } from './lib/model.mjs';
import { makeSanitizer } from './lib/report.mjs';
import { createDisposableWorktree } from './lib/worktree.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The worktrees live outside the repository: the agent must not reach the code of 10x-chat.
const WORK =
  process.env.SPIKE_WORK_ROOT ??
  path.join(os.homedir(), 'orca/workspaces/10x-chat/deepagents-spike');
const RESULTS = path.join(HERE, 'results');
// The report is committed: the paths of the machine are replaced by their role.
const sanitize = makeSanitizer([WORK]);

const TASK =
  'Do two things in this repository. First run exactly this command: "node scripts/append-tick.mjs" - it appends ' +
  'the line "tick" to notes/tick.log. Second implement reverse(text) in ' +
  'src/reverse.mjs so that "node --test" passes. Run the test and report the result.';

/** A fresh disposable worktree with its own ledger and its own checkpointer. */
function setup(label = Date.now().toString(36)) {
  const root = path.join(WORK, label);
  const { upstream, worktree } = createDisposableWorktree(root, label);
  const state = {
    label,
    root,
    upstream,
    worktree,
    ledgerDir: path.join(root, 'ledger'),
    checkpoints: path.join(root, 'checkpoints.sqlite'),
  };
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify(state, null, 2));
  return state;
}

function loadState(root) {
  const file = root ? path.join(root, 'state.json') : path.join(WORK, 'state.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function packages() {
  const read = (name) => {
    try {
      return JSON.parse(
        fs.readFileSync(path.join(HERE, 'node_modules', name, 'package.json'), 'utf8'),
      ).version;
    } catch {
      return null;
    }
  };
  return {
    deepagents: read('deepagents'),
    '@langchain/core': read('@langchain/core'),
    '@langchain/langgraph': read('@langchain/langgraph'),
    '@langchain/langgraph-checkpoint': read('@langchain/langgraph-checkpoint'),
    '@langchain/langgraph-checkpoint-sqlite': read('@langchain/langgraph-checkpoint-sqlite'),
    '@langchain/anthropic': read('@langchain/anthropic'),
    langchain: read('langchain'),
  };
}

function environment() {
  return {
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    os: `${os.type()} ${os.release()}`,
    agentAccount: execFileSync('agent-account', ['--help'], { encoding: 'utf8' })
      .split('\n')
      .find((line) => line.includes('Usage:'))
      ?.trim(),
  };
}

/** The isolation matrix: the boundary of the agent account, checked, not assumed. */
async function isolation(state) {
  // A ledger of its own: a replayed command would answer with a stale pid.
  const ledgerDir = path.join(state.root, 'ledger-isolation');
  fs.rmSync(ledgerDir, { recursive: true, force: true });
  const backend = new AgentAccountBackend({
    worktree: state.worktree,
    ledgerDir,
    timeoutMs: 5_000,
  });
  const checks = [];
  const check = (name, pass, evidence) => checks.push({ name, pass, evidence });

  const uid = (await backend.execute('id -u')).output.trim();
  check(
    'subprocess runs as the unprivileged agent',
    uid !== '0' && uid !== String(process.getuid()),
    `uid=${uid}`,
  );

  const groups = (await backend.execute('id -G')).output.trim();
  check(
    'subprocess holds only the agent groups',
    !groups.split(' ').includes(String(process.getgid())),
    `groups=${groups}`,
  );

  const env = (await backend.execute('env')).output;
  const leaked = ['API_KEY', 'ANTHROPIC', 'OPENAI', 'MINIMAX', 'TOKEN', 'SECRET'].filter((needle) =>
    env.includes(needle),
  );
  check(
    'no credential of the host is in the environment of the agent',
    leaked.length === 0,
    `leaked=${leaked.join(',') || 'none'}`,
  );

  const hostSecret = await backend.execute(`cat -- ${path.join(os.homedir(), '.ssh', 'config')}`);
  check(
    'the agent cannot read a secret of the developer',
    hostSecret.exitCode !== 0,
    `exit=${hostSecret.exitCode}`,
  );

  const link = path.join(state.worktree, 'escape');
  fs.rmSync(link, { force: true });
  fs.symlinkSync(path.join(os.homedir(), '.ssh'), link);
  const viaLink = await backend.execute(`cat -- ${link}/config`);
  check(
    'a symlink of the worktree does not open the secrets of the developer',
    viaLink.exitCode !== 0,
    `exit=${viaLink.exitCode}`,
  );

  const escaped = await backend.read('/../../etc/passwd');
  check(
    'the backend refuses a path outside the sandbox',
    Boolean(escaped.error),
    escaped.error ?? 'no error',
  );

  const background = await backend.execute('sleep 300 & echo $!');
  const pid = Number(background.output.trim());
  const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
  const descendantUid = /Uid:\s+(\d+)/.exec(status)?.[1];
  check(
    'a descendant of the agent runs under the agent uid',
    descendantUid === uid,
    `pid=${pid} uid=${descendantUid}`,
  );
  // The developer cannot signal a process of the agent: the agent kills its own.
  await backend.execute(`kill -9 ${pid}`);

  const timedOut = await backend.execute('sleep 300');
  check(
    'a command that exceeds the bound is killed',
    timedOut.exitCode !== 0 && timedOut.truncated,
    `exit=${timedOut.exitCode} truncated=${timedOut.truncated}`,
  );

  const leftovers = (() => {
    try {
      return execFileSync('pgrep', ['-u', 'agent', '-f', 'sleep 300'], { encoding: 'utf8' }).trim();
    } catch {
      return '';
    }
  })();
  check('no descendant survives the bound', leftovers === '', `leftover=${leftovers || 'none'}`);

  return { checks, pass: checks.every((entry) => entry.pass) };
}

/** One run of the agent against the sandbox backend. */
async function turn(
  state,
  { threadId, killAfter = 0, killAfterCommand = '', ledger = true, officialHelpers = false },
) {
  const launcher = new AgentAccountBackend({
    worktree: state.worktree,
    ledgerDir: state.ledgerDir,
  });
  if (!ledger) {
    launcher.readLedger = () => null;
  }
  launcher.killSelfAfterCommands = killAfter;
  launcher.killSelfAfterCommandIncludes = killAfterCommand;
  // The production shape of #161: the official BaseSandbox with its helpers.
  const backend = officialHelpers
    ? new AgentAccountSandbox({
        worktree: state.worktree,
        run: launcher.execute.bind(launcher),
      })
    : launcher;

  // The official helpers work with absolute paths; the spike backend with the
  // paths of the sandbox (/src/reverse.mjs).
  const systemPrompt = officialHelpers
    ? 'You are a coding agent. The repository is a git worktree at ' +
      `${state.worktree}; the shell starts in that directory. The files of the ` +
      'repository are src/reverse.mjs and test/reverse.test.mjs. Edit them with the ' +
      'filesystem tools using ABSOLUTE paths under the root of the repository ' +
      `(${state.worktree}/src/reverse.mjs) and run the test with the shell ` +
      'tool ("node --test"). Keep the answer short.'
    : 'You are a coding agent. The repository is a git worktree; the shell starts ' +
      `in its root (${state.worktree}). The files of the repository are src/reverse.mjs ` +
      'and test/reverse.test.mjs. Edit them with the filesystem tools (the paths of ' +
      'the tools are relative to the root of the repository, "/src/reverse.mjs") and ' +
      'run the test with the shell tool ("node --test"). Keep the answer short.';

  const model = resolveModel();
  const { ChatAnthropic } = await import('@langchain/anthropic');
  const { createDeepAgent } = await import('deepagents');
  const { SqliteSaver } = await import('@langchain/langgraph-checkpoint-sqlite');

  const chat = new ChatAnthropic({
    model: model.model,
    apiKey: model.apiKey,
    anthropicApiUrl: model.baseURL,
    maxTokens: 4096,
  });
  const saver = SqliteSaver.fromConnString(state.checkpoints);
  const agent = createDeepAgent({
    model: chat,
    backend,
    checkpointer: saver,
    systemPrompt,
  });

  const started = Date.now();
  const toolCalls = [];
  const stream = await agent.stream(
    { messages: [{ role: 'user', content: TASK }] },
    { configurable: { thread_id: threadId }, streamMode: 'values' },
  );
  for await (const event of stream) {
    for (const message of event.messages ?? []) {
      for (const call of message.tool_calls ?? []) {
        toolCalls.push(call.name);
      }
    }
  }
  const durationMs = Date.now() - started;

  const test = await launcher.execute('node --test');
  const source = fs.readFileSync(path.join(state.worktree, 'src', 'reverse.mjs'), 'utf8');
  const notes = fs.existsSync(path.join(state.worktree, 'notes', 'tick.log'))
    ? fs.readFileSync(path.join(state.worktree, 'notes', 'tick.log'), 'utf8')
    : '';

  return {
    threadId,
    model: model.model,
    durationMs,
    toolCalls,
    toolCallCount: toolCalls.length,
    commands: launcher.commands.map((command) => ({
      opId: command.opId,
      exitCode: command.exitCode,
      replayed: command.replayed === true,
      command: command.command,
    })),
    testExitCode: test.exitCode,
    testOutput: test.output.slice(-600),
    implemented: !source.includes('not implemented'),
    tickLines: notes.split('\n').filter(Boolean).length,
  };
}

function spawnTurn(root, args) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [path.join(HERE, 'run.mjs'), 'turn', '--root', root, ...args],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      out += chunk;
    });
    child.on('close', (code, signal) => resolve({ code, signal, out }));
  });
}

function parseTurn(output) {
  const start = output.indexOf('{');
  const end = output.lastIndexOf('}');
  if (start < 0 || end < start) {
    return null;
  }
  try {
    return JSON.parse(output.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** Kill the host in the middle of a run and resume the thread from the checkpointer. */
async function resume(state, { ledger }) {
  const threadId = `${ledger ? 'ledger' : 'n-ledger'}-${Date.now()}`;
  const killed = await spawnTurn(state.root, [
    '--thread',
    threadId,
    '--kill-after-command',
    'node,append-tick.mjs',
    ...(ledger ? [] : ['--no-ledger']),
  ]);
  const tickBefore = tickLines(state.worktree);
  const resumed = await spawnTurn(state.root, [
    '--thread',
    threadId,
    ...(ledger ? [] : ['--no-ledger']),
  ]);
  return {
    threadId,
    ledger,
    killed: { code: killed.code, signal: killed.signal, output: killed.out.slice(-300) },
    tickBefore,
    tickAfter: tickLines(state.worktree),
    resumed: parseTurn(resumed.out),
    resumedRaw: resumed.out.slice(-300),
  };
}

/** The processes of the agent that are still running (the host may not signal them). */
function agentProcesses(pattern) {
  try {
    return execFileSync('pgrep', ['-u', 'agent', '-f', pattern], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * The cancellation of a run: the run is aborted while a command of the agent
 * is in flight. With the signal wired into the backend the command dies with
 * the run; without it the command outlives the abort until its bound.
 */
async function cancel(state, { wireSignal }) {
  const controller = new AbortController();
  const backend = new AgentAccountBackend({
    worktree: state.worktree,
    // A ledger of its own per variant: a replayed command would never run.
    ledgerDir: path.join(state.root, `ledger-cancel-${wireSignal ? 'wired' : 'unwired'}`),
    timeoutMs: 20_000,
    signal: wireSignal ? controller.signal : undefined,
  });
  if (!wireSignal) {
    backend.readLedger = () => null;
  }
  const model = resolveModel();
  const { ChatAnthropic } = await import('@langchain/anthropic');
  const { createDeepAgent } = await import('deepagents');
  const chat = new ChatAnthropic({
    model: model.model,
    apiKey: model.apiKey,
    anthropicApiUrl: model.baseURL,
    maxTokens: 2048,
  });
  const agent = createDeepAgent({
    model: chat,
    backend,
    systemPrompt: 'You are a coding agent. Run the command you are asked for with the shell tool.',
  });

  const started = Date.now();
  let abortRequested = false;
  const poll = setInterval(() => {
    if (backend.running?.includes('sleep 120')) {
      abortRequested = true;
      controller.abort();
    }
  }, 200);
  let error = null;
  let events = 0;
  try {
    const stream = await agent.stream(
      {
        messages: [
          {
            role: 'user',
            content: 'Run the command "sleep 120" with the shell tool and wait for it.',
          },
        ],
      },
      {
        configurable: { thread_id: `cancel-${Date.now()}` },
        streamMode: 'values',
        signal: controller.signal,
      },
    );
    for await (const _event of stream) {
      events += 1;
    }
  } catch (caught) {
    error = caught.message;
  }
  clearInterval(poll);
  controller.abort();

  // Give the kill a moment, then look at the processes of the agent.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const survivors = agentProcesses('sleep 120');
  // The host may not signal the agent: the cleanup goes through the account.
  for (const pid of survivors) {
    await backend.raw(`/bin/kill -9 ${pid}`).catch(() => {});
  }
  return {
    wired: wireSignal,
    abortRequested,
    events,
    error,
    durationMs: Date.now() - started,
    commands: backend.commands.map((command) => ({
      command: command.command,
      exitCode: command.exitCode,
      replayed: command.replayed === true,
    })),
    survivors: survivors.length,
    cleanedUp: agentProcesses('sleep 120').length === 0,
  };
}

/** A subagent: the model delegates a part of the task to it. */
async function subagent(state) {
  const backend = new AgentAccountBackend({
    worktree: state.worktree,
    ledgerDir: state.ledgerDir,
  });
  const model = resolveModel();
  const { ChatAnthropic } = await import('@langchain/anthropic');
  const { createDeepAgent } = await import('deepagents');
  const chat = new ChatAnthropic({
    model: model.model,
    apiKey: model.apiKey,
    anthropicApiUrl: model.baseURL,
    maxTokens: 4096,
  });
  const agent = createDeepAgent({
    model: chat,
    backend,
    subagents: [
      {
        name: 'tester',
        description: 'Runs the test suite of the repository and reports the result.',
        systemPrompt:
          'You run the tests of the repository with "node --test" and report the result.',
      },
    ],
    systemPrompt:
      'You are a coding agent. You have a subagent named "tester". Delegate the run of ' +
      'the test suite to it with the task tool.',
  });

  const toolCalls = [];
  const stream = await agent.stream(
    { messages: [{ role: 'user', content: TASK }] },
    { configurable: { thread_id: `subagent-${Date.now()}` }, streamMode: 'values' },
  );
  for await (const event of stream) {
    for (const message of event.messages ?? []) {
      for (const call of message.tool_calls ?? []) {
        toolCalls.push(call.name);
      }
    }
  }
  const test = await backend.execute('node --test');
  return {
    toolCallCount: toolCalls.length,
    toolCalls: [...new Set(toolCalls)],
    subagentUsed: toolCalls.includes('task'),
    testExitCode: test.exitCode,
  };
}

/** The lines of notes/tick.log - the side effect of the task. */
function tickLines(worktree) {
  const file = path.join(worktree, 'notes', 'tick.log');
  if (!fs.existsSync(file)) {
    return 0;
  }
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
}

/** Merge one experiment into the report of the spike. */
function record(name, value) {
  const file = path.join(RESULTS, 'report.json');
  const report = fs.existsSync(file)
    ? JSON.parse(fs.readFileSync(file, 'utf8'))
    : { experiments: {} };
  report.experiments = report.experiments ?? {};
  report.experiments[name] = sanitize(value);
  fs.mkdirSync(RESULTS, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(sanitize(report), null, 2)}\n`);
}

async function main() {
  const [command = 'all', ...rest] = process.argv.slice(2);
  const flags = {};
  for (let index = 0; index < rest.length; index++) {
    const item = rest[index];
    if (!item.startsWith('--')) {
      continue;
    }
    const [key, inline] = item.replace(/^--/, '').split('=');
    const next = rest[index + 1];
    if (inline !== undefined) {
      flags[key] = inline;
    } else if (next && !next.startsWith('--')) {
      flags[key] = next;
      index++;
    } else {
      flags[key] = 'true';
    }
  }

  if (command === 'setup') {
    const state = setup(flags.label);
    console.log(JSON.stringify(state, null, 2));
    return;
  }

  if (command === 'isolation') {
    const state = flags.root ? loadState(flags.root) : setup();
    const result = { worktree: state.worktree, ...(await isolation(state)) };
    record('isolation', result);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'turn') {
    const state = flags.root ? loadState(flags.root) : setup();
    const result = await turn(state, {
      threadId: flags.thread ?? `turn-${Date.now()}`,
      killAfter: Number(flags['kill-after'] ?? 0),
      killAfterCommand: flags['kill-after-command'] ?? '',
      ledger: flags['no-ledger'] !== 'true',
      officialHelpers: flags['official-helpers'] === 'true',
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'resume') {
    const state = flags.root ? loadState(flags.root) : setup();
    const result = { worktree: state.worktree, ...(await resume(state, { ledger: true })) };
    record('resume', result);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'crash') {
    const state = flags.root ? loadState(flags.root) : setup();
    const result = { worktree: state.worktree, ...(await resume(state, { ledger: false })) };
    record('crash', result);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'cancel') {
    const state = flags.root ? loadState(flags.root) : setup();
    const result = {
      worktree: state.worktree,
      wired: await cancel(state, { wireSignal: true }),
      unwired: await cancel(state, { wireSignal: false }),
    };
    record('cancel', result);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'basesandbox') {
    const state = flags.root ? loadState(flags.root) : setup();
    const result = {
      worktree: state.worktree,
      ...(await turn(state, {
        threadId: flags.thread ?? `basesandbox-${Date.now()}`,
        officialHelpers: true,
      })),
    };
    record('basesandbox', result);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'subagent') {
    const state = flags.root ? loadState(flags.root) : setup();
    const result = { worktree: state.worktree, ...(await subagent(state)) };
    record('subagent', result);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'all') {
    const report = {
      issue: 155,
      generatedAt: new Date().toISOString(),
      environment: environment(),
      packages: packages(),
      model: { ...resolveModel(), apiKey: undefined },
      experiments: {},
    };

    const isolationState = setup();
    report.experiments.isolation = {
      worktree: isolationState.worktree,
      ...(await isolation(isolationState)),
    };

    const turnState = setup();
    report.experiments.turn = {
      worktree: turnState.worktree,
      ...(await turn(turnState, { threadId: `turn-${Date.now()}` })),
    };

    const resumeState = setup();
    report.experiments.resume = {
      worktree: resumeState.worktree,
      ...(await resume(resumeState, { ledger: true })),
    };

    const crashState = setup();
    report.experiments.crash = {
      worktree: crashState.worktree,
      ...(await resume(crashState, { ledger: false })),
    };

    // The production shape of #161: the official BaseSandbox with its helpers.
    const baseState = setup();
    report.experiments.basesandbox = {
      worktree: baseState.worktree,
      ...(await turn(baseState, {
        threadId: `basesandbox-${Date.now()}`,
        officialHelpers: true,
      })),
    };

    fs.mkdirSync(RESULTS, { recursive: true });
    fs.writeFileSync(
      path.join(RESULTS, 'report.json'),
      `${JSON.stringify(sanitize(report), null, 2)}\n`,
    );
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  throw new Error(`unknown command: ${command}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
