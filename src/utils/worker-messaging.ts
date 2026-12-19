import browser from './browser-polyfill';

/**
 * Talking to the MV3 background worker fails in **two different ways**, and
 * a retry that only covers one of them never fires on the browsers where the
 * other one happens:
 *
 *  - The polyfill **rejects** with "Could not establish connection. Receiving
 *    end does not exist." when the worker has no listener yet. Chrome starts a
 *    terminated worker to deliver the message, but on some builds (Comet is
 *    the one we hit) the message arrives before the module finished
 *    evaluating, so nobody is listening yet.
 *  - The polyfill **resolves with undefined** when the port closes without
 *    an answer.
 *
 * `fetchTwitterDataInPageWorld` only handled the second case, so on Comet the
 * retry never ran and the raw rejection surfaced as
 * "[twitter-adapter] page-world fetch failed".
 *
 * The helper below handles both, and waits between attempts so a worker that
 * is still starting up gets a chance to register its listeners.
 */

export interface SendToWorkerOptions {
	/** How many times to try in total (1 = no retry). */
	attempts?: number;
	/** Base delay between attempts; it grows linearly with the attempt number. */
	delayMs?: number;
}

export async function sendToWorker<T = unknown>(
	message: unknown,
	{ attempts = 3, delayMs = 250 }: SendToWorkerOptions = {}
): Promise<T> {
	let lastError: unknown = new Error('The background worker did not answer.');

	for (let attempt = 0; attempt < attempts; attempt++) {
		try {
			const response = await browser.runtime.sendMessage(message);
			// `undefined` means the port closed without an answer.
			if (response !== undefined) {
				return response as T;
			}
			lastError = new Error('The background worker closed the connection without answering.');
		} catch (error) {
			lastError = error;
		}

		if (attempt < attempts - 1) {
			await new Promise((resolve) => setTimeout(resolve, delayMs * (attempt + 1)));
		}
	}

	throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
