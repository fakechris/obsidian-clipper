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
export async function sendMessageToTab(tabId: number, message: any): Promise<any> {
	try {
		return await browser.runtime.sendMessage({
			action: 'sendMessageToTab',
			tabId,
			message
		});
	} catch (backgroundError) {
		debugLog('Clipper', 'Background messaging unavailable, using direct tab messaging', backgroundError);

		try {
			return await browser.tabs.sendMessage(tabId, message);
		} catch {
			await injectContentScript(tabId);
			return browser.tabs.sendMessage(tabId, message);
		}
	}
}
