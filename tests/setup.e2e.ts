/**
 * The scenarios of the end-to-end suite drive the CLI of the developer.
 *
 * The stub CLIs of the scenarios are programs of the developer in a private
 * directory: the account of the agent cannot reach them. The suite turns the
 * account off explicitly — the isolation has a scenario of its own
 * (`tests/e2e/agent-account.e2e.ts`), and it runs the real launcher.
 */
process.env.TEN_X_CHAT_AGENT_ACCOUNT = 'off';
