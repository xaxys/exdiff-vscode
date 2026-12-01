import * as vscode from 'vscode';

import { CancelledError } from '../core/types';

/**
 * Runs `task` behind the standard cancellable ExDiff notification progress.
 *
 * The first argument is the initial message; `report()` forwards core progress
 * text (from `ensureSnapshot`'s `onProgress`) to the notification, and `signal`
 * aborts immediately when the user clicks Cancel.
 */
export async function withExProgress<T>(
  message: string,
  task: (report: (message: string) => void, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  return await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'ExDiff',
      cancellable: true,
    },
    async (progress, token) => {
      const controller = new AbortController();
      if (token.isCancellationRequested) {
        controller.abort();
      }

      const listener = token.onCancellationRequested(() => {
        progress.report({ message: vscode.l10n.t('Cancelling…') });
        controller.abort();
      });

      try {
        progress.report({ message });
        const result = await task(
          (next) => {
            if (!token.isCancellationRequested) {
              progress.report({ message: stripPrefix(next) });
            }
          },
          controller.signal,
        );
        if (token.isCancellationRequested) {
          throw new CancelledError();
        }
        return result;
      } finally {
        listener.dispose();
      }
    },
  );
}

/** Core progress strings are already prefixed with `ExDiff:`; the title shows it. */
function stripPrefix(message: string): string {
  return message.replace(/^ExDiff:\s*/i, '');
}
