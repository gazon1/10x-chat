import chalk from 'chalk';
import { BackendError, type BackendFailure } from '../backend/contract.js';

/**
 * The failure hints of a run.
 *
 * A run of this build talks to an external CLI through a backend, so the
 * failures it has to explain are the ones of the backend contract: a busy
 * window, an answer that did not arrive, a request whose state is unknown.
 * The browser runtime that had its own kinds (a bot challenge, a lost
 * session) is gone.
 */

/** Print the hint of a failed run — nothing for an error without a kind. */
export function printFailureHint(error: unknown): void {
  if (error instanceof BackendError) {
    console.error(chalk.yellow(`Hint: ${backendFailureHint(error.failure)}`));
  }
}

/**
 * What the user can do about a failure of a backend.
 *
 * The kinds of a backend are not the kinds of a provider run: a busy backend
 * and a backend that does not know whether the request ran need their own
 * advice.
 */
export function backendFailureHint(failure: BackendFailure): string {
  switch (failure.kind) {
    case 'busy':
      return 'Another run uses the ChatGPT window. Wait for it — the next run queues behind it.';
    case 'unavailable':
      return 'The backend is not there: chatgpt-use must be installed and ChatGPT must be logged in.';
    case 'timeout':
      return 'The answer did not arrive in time. The request can be resumed — it is not sent again.';
    case 'cancelled':
      return 'The request was cancelled.';
    case 'unknown_submission':
      return 'The backend does not know whether the request ran — it must not be sent again. Look it up with: chatgpt-use status <request-id>';
    case 'rejected':
      return 'The backend refused the request before it ran — it cannot do what the run asked for.';
    case 'invalid_output':
      // An unusable answer is not always a request that may be sent again:
      // the request that reached the model must not be sent twice.
      return failure.submission === 'not_submitted'
        ? 'The answer of the backend was not usable. Run it again.'
        : 'The answer of the backend was not usable — the request may have reached the model. ' +
            'Do not send it again; look it up with: chatgpt-use status <request-id>';
  }
}
