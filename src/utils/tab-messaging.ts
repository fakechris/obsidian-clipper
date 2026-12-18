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

export async function sendMessageToTab(tabId: number, message: any): Promise<any> {
	try {
		return await withTimeout(browser.runtime.sendMessage({
			action: 'sendMessageToTab',
			tabId,
			message
		}));
	} catch (backgroundError) {
		debugLog('Clipper', 'Background messaging unavailable, using direct tab messaging', backgroundError);

		try {
			return await withTimeout(browser.tabs.sendMessage(tabId, message));
		} catch {
			await injectContentScript(tabId);
			return withTimeout(browser.tabs.sendMessage(tabId, message));
		}
	}
}
