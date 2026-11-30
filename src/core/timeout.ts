/**
 * The timeout of a chat command, in milliseconds.
 *
 * The order of the precedence is the same for every command:
 * the flag of the command → the config file → the default of the provider.
 *
 * `defaultTimeoutMs` of the config file belongs to the chat commands only:
 * a chat timeout must not shorten a run of the review pipeline.
 */
export function chatTimeoutMs(
  flagMs: number | undefined,
  configMs: number | undefined,
  providerDefaultMs: number,
): number {
  return flagMs ?? configMs ?? providerDefaultMs;
}
