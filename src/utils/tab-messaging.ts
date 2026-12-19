import browser from './browser-polyfill';
import { debugLog } from './debug';

async function injectContentScript(tabId: number): Promise<void> {
	if (browser.scripting) {
		await browser.scripting.executeScript({
			target: { tabId },
			files: ['content.js']
		});
	} else {
		await browser.tabs.executeScript(tabId, { file: 'content.js' });
	}
}

/**
 * Send a message to a tab through the background worker, with a direct
 * fallback for Chromium browsers that fail to wake an idle MV3 worker.
 */

/** A clip request must never hang the popup forever. */
const MESSAGE_TIMEOUT_MS = 15000;

function withTimeout<T>(promise: Promise<T>, ms = MESSAGE_TIMEOUT_MS): Promise<T> {
	return Promise.race([
		promise,
		new Promise<T>((_, reject) => setTimeout(() => reject(new Error('message timeout')), ms)),
	]);
}

/**
 * An empty answer is not an answer.
 *
 * When the service worker is gone (idle termination) the polyfill resolves
 * the promise with `undefined` instead of rejecting it — Chrome closes the
 * message port without a reply and the polyfill maps that to `undefined`.
 * Treating that as a success meant the clip silently ended with no content
 * and the direct-tab fallback was never used.
 */
function assertResponse<T>(response: T | undefined | null, what: string): T {
	if (response === undefined || response === null) {
		throw new Error(`no response from ${what}`);
	}
	return response;
}

export async function sendMessageToTab(tabId: number, message: any): Promise<any> {
	try {
		const response = await withTimeout(browser.runtime.sendMessage({
			action: 'sendMessageToTab',
			tabId,
			message
		}));
		return assertResponse(response, 'the background worker');
	} catch (backgroundError) {
		debugLog('Clipper', 'Background messaging unavailable, using direct tab messaging', backgroundError);

		try {
			const response = await withTimeout(browser.tabs.sendMessage(tabId, message));
			return assertResponse(response, 'the tab');
		} catch {
			await injectContentScript(tabId);
			const response = await withTimeout(browser.tabs.sendMessage(tabId, message));
			return assertResponse(response, 'the tab');
		}
	}
}
