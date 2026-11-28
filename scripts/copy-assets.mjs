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

import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = path.join(ROOT, 'src', 'pipeline', 'builtin');
// The root of the built tree — the argument is the root of a build elsewhere.
const DIST = process.argv[2] ? path.resolve(process.argv[2]) : path.join(ROOT, 'dist');
const TARGET = path.join(DIST, 'pipeline', 'builtin');

// The destination is generated: `fs.cp()` merges into it and never removes a
// file that disappeared from the source, so a definition that was deleted or
// renamed would stay in the build and the catalog would load a definition that
// is not part of this version. The destination is cleaned before the copy.
//
// The source is never cleaned: a destination that overlaps it is a mistake of
// the caller, and it must not take the definitions of the repository with it.
// A destination inside the sources of the repository is refused too: it would
// leave a copy of the definitions in the tree of the sources.
const SOURCES = path.join(ROOT, 'src');
if (
  TARGET === SOURCE ||
  TARGET.startsWith(SOURCE + path.sep) ||
  SOURCE.startsWith(TARGET + path.sep) ||
  TARGET.startsWith(SOURCES + path.sep)
) {
  console.error(`refusing to clean ${TARGET}: it holds the source of the definitions`);
  process.exit(1);
}

await rm(TARGET, { recursive: true, force: true });
await mkdir(path.dirname(TARGET), { recursive: true });
await cp(SOURCE, TARGET, { recursive: true });
console.log(`copied the packaged review definitions to ${path.relative(ROOT, TARGET)}`);
