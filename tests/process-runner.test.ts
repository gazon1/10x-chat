import { describe, expect, it } from 'vitest';
import {
  MAX_CAPTURE_BYTES,
  nodeProcessRunner,
  redactSecrets,
} from '../src/backend/process-runner.js';

describe('the secrets of a diagnostic text', () => {
  it('removes the shapes of a secret', () => {
    const text = [
      'using the key sk-abcdefghijklmnopqrstuvwxyz012345',
      'sent with the header Bearer abcdefghijklmnopqrstuvwxyz.012345',
      'the cookie=sessiontokenvalue123456789 was refused',
      'the password: hunter2hunter2 was refused',
    ].join('\n');

    const redacted = redactSecrets(text);

    expect(redacted).not.toContain('abcdefghijklmnopqrstuvwxyz012345');
    expect(redacted).not.toContain('hunter2hunter2');
    expect(redacted).not.toContain('sessiontokenvalue123456789');
    expect(redacted).toContain('***');
  });

  it('keeps an ordinary diagnostic', () => {
    const text = 'using project "chatgpt-use" — the page took a while to load';

    expect(redactSecrets(text)).toBe(text);
  });
});

describe('the runner of the processes', () => {
  it('bounds the output of a process', async () => {
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', `process.stdout.write('x'.repeat(${MAX_CAPTURE_BYTES + 1024}))`],
      { timeoutMs: 30_000 },
    );

    expect(result.stdout.length).toBe(MAX_CAPTURE_BYTES);
    expect(result.truncated).toBe(true);
  });

  it('redacts the diagnostics of a process', async () => {
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', "console.error('the token: supersecretvalue123456789 was refused')"],
      { timeoutMs: 30_000 },
    );

    expect(result.stderr).not.toContain('supersecretvalue123456789');
    expect(result.stderr).toContain('***');
  });

  it('keeps the output of a process that stays small', async () => {
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', "process.stdout.write('the answer')"],
      { timeoutMs: 30_000 },
    );

    expect(result.stdout).toBe('the answer');
    expect(result.truncated).toBeUndefined();
  });

  it('keeps the answer of a process whose diagnostics were cut', async () => {
    // The stderr is a diagnostic: a cut stderr says nothing about the answer,
    // so the answer of the process stays whole.
    const result = await nodeProcessRunner.run(
      process.execPath,
      [
        '-e',
        `process.stdout.write('the answer'); process.stderr.write('x'.repeat(${MAX_CAPTURE_BYTES + 1024}));`,
      ],
      { timeoutMs: 30_000 },
    );

    expect(result.stdout).toBe('the answer');
    expect(result.truncated).toBeUndefined();
    expect(result.stderrTruncated).toBe(true);
  });

  it('bounds the output of a process in bytes, not in characters', async () => {
    // The euro sign is three bytes: the limit is a limit of memory, so it is
    // counted in bytes and the answer holds fewer characters than the limit.
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', `process.stdout.write('€'.repeat(${MAX_CAPTURE_BYTES}))`],
      { timeoutMs: 30_000 },
    );

    expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThanOrEqual(MAX_CAPTURE_BYTES);
    expect(result.stdout.length).toBeLessThan(MAX_CAPTURE_BYTES);
    expect(result.truncated).toBe(true);
    // The cut never splits a character.
    expect(result.stdout).not.toContain('�');
  });

  it('reports a cut output when the tail of the stream is an incomplete character', async () => {
    // The decoder holds the last bytes of a character until its rest arrives,
    // and the rest never arrives: the capture of the text cannot see those
    // bytes, but the process wrote them — the output was cut.
    const result = await nodeProcessRunner.run(
      process.execPath,
      [
        '-e',
        `process.stdout.write('x'.repeat(${MAX_CAPTURE_BYTES}), () => { process.stdout.write(Buffer.from([0xe2, 0x82])); });`,
      ],
      { timeoutMs: 30_000 },
    );

    expect(result.stdout.length).toBe(MAX_CAPTURE_BYTES);
    expect(result.truncated).toBe(true);
    // The cut never splits a character: the half that arrived is dropped as
    // a whole, not as a replacement character.
    expect(result.stdout).not.toContain('�');
  });

  it('keeps a character that a chunk boundary split in half', async () => {
    // The kernel ends a chunk where it ends it: the two halves of the euro
    // sign arrive in two chunks, and the answer has to be the character.
    const result = await nodeProcessRunner.run(
      process.execPath,
      [
        '-e',
        'process.stdout.write(Buffer.from([0xe2, 0x82])); setTimeout(() => { process.stdout.write(Buffer.from([0xac])); }, 120);',
      ],
      { timeoutMs: 30_000 },
    );

    expect(result.stdout).toBe('€');
    expect(result.stdout).not.toContain('�');
  });

  it('keeps a character that the stderr split in half', async () => {
    // The smiley is three bytes (E2 98 BA): the diagnostics arrive in two
    // chunks, and the diagnostic has to be the character.
    const result = await nodeProcessRunner.run(
      process.execPath,
      [
        '-e',
        'process.stderr.write(Buffer.from([0xe2, 0x98])); setTimeout(() => { process.stderr.write(Buffer.from([0xba])); }, 120);',
      ],
      { timeoutMs: 30_000 },
    );

    expect(result.stderr).toBe('☺');
    expect(result.stderr).not.toContain('�');
  });

  it('kills a process that does not finish in time', async () => {
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      { timeoutMs: 500 },
    );

    expect(result.timedOut).toBe(true);
  });

  it('cancels a process through the signal', async () => {
    const controller = new AbortController();
    const running = nodeProcessRunner.run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      timeoutMs: 30_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 100);

    const result = await running;

    expect(result.cancelled).toBe(true);
  });

  it('closes the stdin of the process after the input', async () => {
    const result = await nodeProcessRunner.run(
      process.execPath,
      [
        '-e',
        "process.stdin.on('data', (chunk) => process.stdout.write(chunk.toString().toUpperCase())); process.stdin.on('end', () => process.stdout.write('!'));",
      ],
      { input: 'hello', timeoutMs: 30_000 },
    );

    expect(result.stdout).toBe('HELLO!');
  });
});
