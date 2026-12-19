// Content scripts run in an isolated world that does not see the page's
// performance entries or active <script src> nodes (X removes them after
// boot). The actual GraphQL fetches must therefore happen in the page's
// MAIN world. We delegate to the service worker, which uses
// chrome.scripting.executeScript({world:'MAIN'}) to inject and run
// `twitterPageWorldRunner` in the tab.

import browser from '../../browser-polyfill';
import type { PageWorldResult } from './page-world-runner';

interface FetchResponse { ok: boolean; result?: PageWorldResult; error?: string }

/**
 * The background worker is not guaranteed to be alive: Chrome terminates an
 * idle MV3 worker after 30 seconds and some builds do not bring it back
 * reliably. When that happens the polyfill resolves with `undefined`
 * instead of rejecting, so the first attempt has to be checked explicitly
 * and retried once.
 */
async function requestPayload(tweetId: string, handle?: string): Promise<FetchResponse | undefined> {
	return browser.runtime.sendMessage({
		action: 'twitter:fetchInPageWorld',
		args: { tweetId, handle },
	}) as Promise<FetchResponse | undefined>;
}

export async function fetchTwitterDataInPageWorld(tweetId: string, handle?: string): Promise<PageWorldResult> {
	let resp = await requestPayload(tweetId, handle);
	if (!resp) {
		// The worker was probably just terminated — give it a moment to come
		// back and try once more before giving up on the enrichment.
		await new Promise(r => setTimeout(r, 400));
		resp = await requestPayload(tweetId, handle);
	}
	if (!resp?.ok) {
		throw new Error(resp?.error || 'page-world fetch failed');
	}
	if (!resp.result) {
		throw new Error('page-world fetch returned no result');
	}
	return resp.result;
}
