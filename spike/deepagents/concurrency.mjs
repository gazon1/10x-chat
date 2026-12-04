import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { makeSanitizer } from './lib/report.mjs';

/**
 * The official SQLite checkpointer under the load of the CLI: several processes
 * of one host write into one database file.
 */
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'da-sqlite-')), 'checkpoints.sqlite');

const worker = [
  "import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';",
  'const file = process.argv[2];',
  'const saver = SqliteSaver.fromConnString(file);',
  'const errors = [];',
  'for (let i = 0; i < 40; i++) {',
  '  try {',
  "    await saver.put({ configurable: { thread_id: 'shared' } }, { v: 1, id: process.argv[3] + '-' + i, ts: new Date().toISOString(), channel_values: {} }, { source: 'spike', step: i });",
  '  } catch (error) {',
  '    errors.push(error.message);',
  '  }',
  '}',
  'console.log(JSON.stringify({ errors }));',
].join('\n');

// The worker lives beside the package: an import resolves from the file, not from the cwd.
const workDir = path.join(process.cwd(), '.work');
fs.mkdirSync(workDir, { recursive: true });
const workerFile = path.join(workDir, 'concurrency-worker.mjs');
fs.writeFileSync(workerFile, worker);

const children = await Promise.all(
  ['a', 'b', 'c'].map(
    (name) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [workerFile, file, name], {
          stdio: ['ignore', 'pipe', 'pipe'],
          cwd: process.cwd(),
        });
        let out = '';
        child.stdout.on('data', (chunk) => {
          out += chunk;
        });
        child.stderr.on('data', (chunk) => {
          out += chunk;
        });
        child.on('close', (code) => resolve({ name, code, out: out.trim() }));
      }),
  ),
);

const { SqliteSaver } = await import('@langchain/langgraph-checkpoint-sqlite');
const saver = SqliteSaver.fromConnString(file);
const listed = [];
for await (const tuple of saver.list({ configurable: { thread_id: 'shared' } })) {
  listed.push(tuple.checkpoint.id);
}

const result = {
  file,
  workers: children,
  checkpoints: listed.length,
  errors: children.flatMap((worker) =>
    JSON.parse(worker.out || '{"errors":[]}').errors.map((message) => `${worker.name}: ${message}`),
  ),
};

// The report is committed: the paths of the machine are replaced by their role.
const sanitize = makeSanitizer();
const reportFile = path.join(process.cwd(), 'results', 'report.json');
const report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : {};
report.experiments = report.experiments ?? {};
report.experiments.concurrency = sanitize(result);
fs.mkdirSync(path.dirname(reportFile), { recursive: true });
fs.writeFileSync(reportFile, `${JSON.stringify(sanitize(report), null, 2)}\n`);

console.log(JSON.stringify(result, null, 2));
