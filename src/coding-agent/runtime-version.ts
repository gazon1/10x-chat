import { createRequire } from 'node:module';

/**
 * The version of the runtime — it is a part of the bindings of a thread.
 *
 * The bindings of a thread are immutable, and they carry the version of the
 * runtime: a thread that was opened with one version of DeepAgents is not
 * opened with another one, because the history of the thread is the history
 * of that runtime. The name of the package alone says nothing about the
 * version that is installed — the version is read from the package itself.
 *
 * The answer lives in a module of its own: the CLI names the version of the
 * runtime without loading the runtime itself, and the stack of the agent
 * stays as lazy as it was.
 */
export const DEEPAGENTS_RUNTIME = `deepagents@${installedVersionOf('deepagents')}`;

/**
 * The version of an installed package — the package itself is the answer.
 *
 * The version is read from the package that is installed and not from a
 * constant of this file: a constant goes out of date with the install, and a
 * binding that names a version that is not installed is a binding that says
 * nothing.
 */
function installedVersionOf(name: string): string {
  try {
    const require = createRequire(import.meta.url);
    const manifest = require(`${name}/package.json`) as { version?: unknown };
    if (typeof manifest.version === 'string' && manifest.version !== '') return manifest.version;
  } catch {
    // A package that cannot be read is a package whose version is unknown:
    // the name of the runtime is the answer then, and the binding says that
    // the version is not known.
  }
  return 'unknown';
}
