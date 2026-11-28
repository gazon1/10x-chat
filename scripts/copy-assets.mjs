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

import { realpathSync } from 'node:fs';
import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = path.join(ROOT, 'src', 'pipeline', 'builtin');
// The root of the built tree — the argument is the root of a build elsewhere.
const DIST = process.argv[2] ? path.resolve(process.argv[2]) : path.join(ROOT, 'dist');
const TARGET = path.join(DIST, 'pipeline', 'builtin');

/**
 * The path a path really is.
 *
 * The nearest existing ancestor is resolved and the rest of the path is
 * appended: the parts that do not exist yet are created by the copy. The
 * filesystem follows the links of the ancestors, so a destination that looks
 * unrelated can land inside the sources of the repository.
 */
function resolvePath(target) {
  const rest = [];
  let current = path.resolve(target);
  for (;;) {
    try {
      let resolved = realpathSync(current);
      for (const part of rest) resolved = path.join(resolved, part);
      return resolved;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** Whether `child` is `parent` itself or lies inside it. */
function isInside(parent, child) {
  return child === parent || child.startsWith(parent + path.sep);
}

// The destination is generated: `fs.cp()` merges into it and never removes a
// file that disappeared from the source, so a definition that was deleted or
// renamed would stay in the build and the catalog would load a definition that
// is not part of this version. The destination is cleaned before the copy.
//
// The source is never cleaned: a destination that overlaps it is a mistake of
// the caller, and it must not take the definitions of the repository with it.
// A destination inside the sources of the repository is refused too: it would
// leave a copy of the definitions in the tree of the sources.
//
// The comparison is made on the real paths: the cleanup follows the links of
// the ancestors, so a destination that reaches the sources through a link is
// the sources.
const SOURCES = path.join(ROOT, 'src');
const REAL_SOURCE = resolvePath(SOURCE);
const REAL_SOURCES = resolvePath(SOURCES);
// The destination is resolved through its parent: the last part is removed as
// it is, and a link in that place is a link and not a directory.
const REAL_TARGET = path.join(resolvePath(path.dirname(TARGET)), path.basename(TARGET));
if (
  isInside(REAL_SOURCE, REAL_TARGET) ||
  isInside(REAL_TARGET, REAL_SOURCE) ||
  isInside(REAL_SOURCES, REAL_TARGET)
) {
  console.error(`refusing to clean ${TARGET}: it holds the source of the definitions`);
  process.exit(1);
}

await rm(TARGET, { recursive: true, force: true });
await mkdir(path.dirname(TARGET), { recursive: true });
await cp(SOURCE, TARGET, { recursive: true });
console.log(`copied the packaged review definitions to ${path.relative(ROOT, TARGET)}`);
