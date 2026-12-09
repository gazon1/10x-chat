# Agent-isolation host preflight (issue #154)

Status: the runtime side is implemented; this document covers the operator side.

## What 10x-chat provides (read-only)

- `10x-chat doctor` reports launcher path, trust verdict, isolation level,
  session API, hard-stop verb, worktree approval and toolchain trust.
- `preflightProject()` refuses an agent-controlled run when the project policy
  is not in force or the worktree is not approved.
- Project manifest may name only capabilities/resources already approved by host
  policy; it cannot define arbitrary paths, devices, limits, env vars,
  bubblewrap args or systemd properties.

## Operator checklist (Fedora/Linux)

1. Create a separate agent UID with its own HOME. Do not copy developer Chrome
   profile, NotebookLM credentials, cookies or tokens.
2. Provision an agent-owned workspace root **outside** developer HOME and inside
   host-approved roots (e.g. `/srv/agent-workspaces`).
3. Install Node/Bun/CLIs into a root-owned shared toolchain (`/usr/local/bin`,
   `/usr/bin`) read-only to the agent UID.
4. Approve each workflow worktree with `agent-account apply <path>`.
5. Provision ChatGPT/Chrome and NotebookLM credentials independently under the
   agent account.

## DeepAgents

DeepAgents runs through the #161 sandbox backend, never direct host
filesystem/shell. The sandbox is bound to the exact workflow worktree (#92).

## Known limitation

Network namespace is currently shared; there is no private-LAN/loopback
isolation. Heavy-pool semantics are cooperative.
