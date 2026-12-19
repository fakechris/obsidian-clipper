// Content scripts run in an isolated world that does not see the page's
// performance entries or active <script src> nodes (X removes them after
// boot). The actual GraphQL fetches must therefore happen in the page's
// MAIN world. We delegate to the service worker, which uses
// chrome.scripting.executeScript({world:'MAIN'}) to inject and run
// `twitterPageWorldRunner` in the tab.

import { sendToWorker } from '../../worker-messaging';
import type { PageWorldResult } from './page-world-runner';

interface FetchResponse { ok: boolean; result?: PageWorldResult; error?: string }

/**
 * The background worker is not guaranteed to be alive: Chrome terminates an
 * idle MV3 worker after 30 seconds and some builds do not bring it back
 * reliably. When that happens the request fails in one of two ways — the
 * polyfill rejects with "Could not establish connection. Receiving end does
 * not exist.", or it resolves with `undefined` because the port closed
 * without an answer. `sendToWorker` handles both and retries, so the caller
 * does not have to care which one happened.
 */
async function requestPayload(tweetId: string, handle?: string): Promise<FetchResponse | undefined> {
	return sendToWorker<FetchResponse | undefined>({
		action: 'twitter:fetchInPageWorld',
		args: { tweetId, handle },
	});
}

export async function fetchTwitterDataInPageWorld(tweetId: string, handle?: string): Promise<PageWorldResult> {
	const resp = await requestPayload(tweetId, handle);
	if (!resp?.ok) {
		throw new Error(resp?.error || 'page-world fetch failed');
	}
	if (!resp.result) {
		throw new Error('page-world fetch returned no result');
	}
	return resp.result;
}
