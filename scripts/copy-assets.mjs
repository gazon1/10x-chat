#!/usr/bin/env node
/**
 * Copy the packaged review definitions into the published tree.
 *
 * The TypeScript build compiles the code and nothing else: the profiles and
 * the prompts of the application are YAML assets, and a package without them
 * cannot read its own definitions — every review would fail on a missing
 * file. The copy is a step of the build and not of the runtime, so the assets
 * of an installed package are the ones of its version.
 */

import { cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = path.join(ROOT, 'src', 'pipeline', 'builtin');
// The root of the built tree — the argument is the root of a build elsewhere.
const DIST = process.argv[2] ? path.resolve(process.argv[2]) : path.join(ROOT, 'dist');
const TARGET = path.join(DIST, 'pipeline', 'builtin');

await mkdir(path.dirname(TARGET), { recursive: true });
await cp(SOURCE, TARGET, { recursive: true });
console.log(`copied the packaged review definitions to ${path.relative(ROOT, TARGET)}`);
