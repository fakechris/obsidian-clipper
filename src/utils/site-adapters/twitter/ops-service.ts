// Orchestration for the Twitter adapter: page-world injection, operation id
// discovery and caching.
//
// Two hard rules learned the hard way:
//
// 1. The clip must never wait for the discovery. Downloading X's JS bundles
//    takes ~5.5s (6.9 MB); that work happens in the background and the
//    current clip is served from the cache (or degrades gracefully).
// 2. The service worker must never die. A `sendResponse` after the message
//    channel closed throws "This function should be called during a message",
//    which kills the worker — and then every other extension feature fails
//    with "Could not establish connection. Receiving end does not exist.".

import browser from '../../browser-polyfill';
import {
	GraphqlOps,
	mergeOps,
	OPS_CACHE_KEY,
	OPS_CACHE_TTL_MS,
	TWEET_DETAIL_OP,
	USER_BY_SCREEN_NAME_OP,
} from './ops';
import { PageWorldArgs, PageWorldResult, twitterPageWorldRunner } from './page-world-runner';
import { scanBundlesForOps } from './scan';

/** Do not start another bundle scan within this window. */
const SCAN_RETRY_WINDOW_MS = 30 * 60 * 1000;

/**
 * Hard cap for one clip's worth of Twitter enrichment. It has to be larger
 * than the runner's own deadline (4s) so a partial result still arrives
 * before the cap fires — a timed-out clip must not lose the tweet.
 */
const PAYLOAD_TIMEOUT_MS = 5000;

/** How long the inline (blocking) part of a discovery may take. */
const INLINE_SCAN_BUDGET_MS = 1200;

interface StoredOps {
	fetchedAt: number;
	ops: GraphqlOps;
}

async function readOps(): Promise<StoredOps> {
	try {
		const data = await browser.storage.local.get(OPS_CACHE_KEY);
		const value = data[OPS_CACHE_KEY] as StoredOps | undefined;
		if (value && typeof value.fetchedAt === 'number' && value.ops) return value;
	} catch {
		// storage unavailable — fall back to discovering on every call
	}
	return { fetchedAt: 0, ops: {} };
}

async function writeOps(ops: GraphqlOps): Promise<void> {
	try {
		await browser.storage.local.set({ [OPS_CACHE_KEY]: { fetchedAt: Date.now(), ops } satisfies StoredOps });
	} catch {
		// ignore — the next clip will simply rediscover the ids
	}
}

async function clearOps(): Promise<void> {
	try {
		await browser.storage.local.remove(OPS_CACHE_KEY);
	} catch {
		// ignore
	}
}

export async function runInPageWorld(tabId: number, args: PageWorldArgs): Promise<PageWorldResult> {
	const results = await chrome.scripting.executeScript({
		target: { tabId },
		world: 'MAIN',
		func: twitterPageWorldRunner,
		args: [args],
	});
	const first = (results && results[0]) as any;
	return (first?.result || { trace: [] }) as PageWorldResult;
}

/**
 * Scan the bundles for operation ids. `budgetMs` limits how long the caller
 * is willing to wait; whatever is left over keeps running in the background.
 */
async function scanAndCache(urls: string[], budgetMs?: number): Promise<GraphqlOps> {
	if (budgetMs === undefined) {
		const result = await scanBundlesForOps(urls, {
			stopWhen: (ops) => !!ops[TWEET_DETAIL_OP] && !!ops[USER_BY_SCREEN_NAME_OP],
		});
		await writeOps(result.ops);
		return result.ops;
	}

	// Inline variant: race the scan against the budget, then let it finish
	// in the background and store the result for the next clip.
	const scan = scanBundlesForOps(urls, {
		stopWhen: (ops) => !!ops[TWEET_DETAIL_OP] && !!ops[USER_BY_SCREEN_NAME_OP],
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	const budget = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), budgetMs);
	});
	const settled = await Promise.race([scan.then((r) => r.ops), budget]);
	if (timer) clearTimeout(timer);
	if (settled) return settled;

	// Keep scanning in the background so the next clip is served from cache.
	void scan
		.then(async (result) => {
			await writeOps(result.ops);
		})
		.catch(() => {});
	return {};
}

/**
 * Fetch the tweet payload for a tweet id.
 * `handle` is the author screen name, used for the optional profile query.
 */
export async function fetchTwitterPayload(
	tabId: number,
	tweetId: string,
	handle?: string
): Promise<PageWorldResult> {
	const cached = await readOps();
	const scanIsFresh = Date.now() - cached.fetchedAt < SCAN_RETRY_WINDOW_MS;

	// Fast path: the operation ids are already known. Skip the extra
	// round trip that collects the bundle list — the fetch runner reports
	// the bundles it saw anyway.
	if (cached.ops[TWEET_DETAIL_OP]) {
		const result = await runInPageWorld(tabId, { mode: 'fetch', tweetId, handle, ops: cached.ops });
		if (!result.error || result.td) {
			// Refresh the ids in the background, but only *after* the payload
			// is in: a 7 MB bundle download in parallel starves the GraphQL
			// calls and makes the clip lose its data.
			if (!scanIsFresh) scheduleBackgroundScan(tabId, tweetId);
			return result;
		}
		// A stale id (X rotates them) — fall through and rediscover.
		await clearOps();
	}

	// Slow path: discover the operation ids first.
	const collected = await runInPageWorld(tabId, { mode: 'collect', tweetId });
	const captured: GraphqlOps = {};
	for (const [op, info] of Object.entries(collected.graphql || {})) {
		captured[op] = info.qid;
	}
	let ops = mergeOps(captured, cached.ops);

	const urls = collected.urls || [];
	if (!ops[TWEET_DETAIL_OP]) {
		// Nothing usable yet: take a short, bounded bite of the scan so this
		// clip can still succeed, and let the rest finish in the background.
		const inline = await scanAndCache(urls, INLINE_SCAN_BUDGET_MS);
		ops = mergeOps(ops, inline);
		if (!ops[TWEET_DETAIL_OP] && !scanIsFresh) {
			scheduleBackgroundScan(tabId, tweetId, urls);
		}
	} else if (!scanIsFresh) {
		scheduleBackgroundScan(tabId, tweetId, urls);
	}

	let result = await runInPageWorld(tabId, { mode: 'fetch', tweetId, handle, ops });

	// A stale id (X rotates them) shows up as a missing operation or an
	// error from the endpoint: drop the cache and try once more.
	const looksStale =
		result.error === 'no_TweetDetail_qid' ||
		/^TweetDetail_(404|400)/.test(result.error || '') ||
		/TweetDetail_graphql/.test(result.error || '');
	if (looksStale) {
		await clearOps();
		const rescanned = await scanAndCache(urls, INLINE_SCAN_BUDGET_MS);
		result = await runInPageWorld(tabId, {
			mode: 'fetch',
			tweetId,
			handle,
			ops: mergeOps(rescanned, captured),
		});
	}

	return result;
}

/**
 * Refresh the operation ids without blocking the clip. The download runs in
 * the background with a low concurrency so it does not starve the GraphQL
 * calls of the next clip.
 */
function scheduleBackgroundScan(tabId: number, tweetId: string, knownUrls?: string[]): void {
	// Give the current clip a head start before the download begins.
	setTimeout(() => {
		void (async () => {
			const urls = knownUrls && knownUrls.length > 0
				? knownUrls
				: (await runInPageWorld(tabId, { mode: 'collect', tweetId })).urls || [];
			if (urls.length > 0) await scanAndCache(urls);
		})().catch(() => {});
	}, 1500);
}

/**
 * Same as {@link fetchTwitterPayload} but guaranteed to return within
 * `timeoutMs` — the clip must not be blocked by the enrichment.
 */
export async function fetchTwitterPayloadBounded(
	tabId: number,
	tweetId: string,
	handle?: string,
	timeoutMs = PAYLOAD_TIMEOUT_MS
): Promise<PageWorldResult> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<PageWorldResult>((resolve) => {
		timer = setTimeout(() => resolve({ trace: ['twitter payload timeout'], error: 'timeout' }), timeoutMs);
	});
	try {
		return await Promise.race([fetchTwitterPayload(tabId, tweetId, handle), timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export { OPS_CACHE_TTL_MS };
