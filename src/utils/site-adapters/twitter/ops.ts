// Discovery of X's GraphQL operation ids ("query ids").
//
// X rotates these ids every few weeks and has changed the way they are
// encoded twice:
//
//   legacy (until ~2026-11):  queryId:"<qid>", operationName:"<Op>"
//   current Relay format:    params:{id:`<qid>`,metadata:{},name:`<Op>`}
//
// The old `queryId:"..."` regex matched nothing in today's bundles, which
// silently broke the whole Twitter adapter. Everything in this module is a
// pure function so the parsing rules can be unit tested against real
// bundle snippets.

export type GraphqlOps = Record<string, string>;

export const TWEET_DETAIL_OP = 'TweetDetail';
export const USER_BY_SCREEN_NAME_OP = 'UserByScreenName';
export const FOLLOWERS_YOU_KNOW_OP = 'FollowersYouKnow';

/** Extension storage key holding the discovered operation ids. */
export const OPS_CACHE_KEY = 'twitter_graphql_ops_v2';

/** How long a discovered operation id set is considered fresh. */
export const OPS_CACHE_TTL_MS = 12 * 60 * 60 * 1000;

export interface OpsCache {
	fetchedAt: number;
	ops: GraphqlOps;
}

// Relay persisted-query format (backtick-quoted, id before name).
const RELAY_ID_THEN_NAME = /params:\{id:`([^`]{4,80})`[^`]{0,300}?name:`([A-Za-z0-9_]{2,60})`/g;
// Same format but the name is written before the id.
const RELAY_NAME_THEN_ID = /name:`([A-Za-z0-9_]{2,60})`[^`]{0,300}?params:\{id:`([^`]{4,80})`/g;
// Double-quoted variant of the Relay format.
const RELAY_ID_THEN_NAME_DQ = /params:\{id:"([^"]{4,80})"[^"]{0,300}?name:"([A-Za-z0-9_]{2,60})"/g;
// Pre-2026 format.
const LEGACY_QUERY_ID = /queryId:"([A-Za-z0-9_-]{6,80})"[^{}]{0,160}?operationName:"([A-Za-z0-9_]{2,60})"/g;

/**
 * Extract `{ operationName: queryId }` pairs from a bundle source.
 * First match wins, so an older deployment's id is not overwritten by a
 * later, unrelated occurrence.
 */
export function extractOpsFromSource(src: string): GraphqlOps {
	const ops: GraphqlOps = {};
	if (!src) return ops;

	let m: RegExpExecArray | null;
	RELAY_ID_THEN_NAME.lastIndex = 0;
	while ((m = RELAY_ID_THEN_NAME.exec(src)) !== null) {
		if (!ops[m[2]]) ops[m[2]] = m[1];
	}
	RELAY_NAME_THEN_ID.lastIndex = 0;
	while ((m = RELAY_NAME_THEN_ID.exec(src)) !== null) {
		if (!ops[m[1]]) ops[m[1]] = m[2];
	}
	RELAY_ID_THEN_NAME_DQ.lastIndex = 0;
	while ((m = RELAY_ID_THEN_NAME_DQ.exec(src)) !== null) {
		if (!ops[m[2]]) ops[m[2]] = m[1];
	}
	LEGACY_QUERY_ID.lastIndex = 0;
	while ((m = LEGACY_QUERY_ID.exec(src)) !== null) {
		if (!ops[m[2]]) ops[m[2]] = m[1];
	}
	return ops;
}

export function mergeOps(...sources: GraphqlOps[]): GraphqlOps {
	const out: GraphqlOps = {};
	for (const src of sources) {
		for (const [op, qid] of Object.entries(src || {})) {
			if (!out[op]) out[op] = qid;
		}
	}
	return out;
}

export function isOpsCacheFresh(cache: OpsCache | undefined | null, now = Date.now()): boolean {
	if (!cache || typeof cache.fetchedAt !== 'number') return false;
	if (!cache.ops || !cache.ops[TWEET_DETAIL_OP]) return false;
	return now - cache.fetchedAt < OPS_CACHE_TTL_MS;
}

const BUNDLE_URL_RE = /(?:twimg\.com|x\.com).*\.js(?:\?|$)/;

/**
 * Pick the JavaScript bundles worth scanning for operation ids.
 *
 * The list grows with the number of resources the page has loaded, which is
 * exactly why the scan used to get slower the longer a tab stayed open.
 * Route chunks (the ones that actually carry the tweet operations) are tried
 * first; the huge shared `startup-*` chunks are kept but moved to the end.
 */
export function pickBundleCandidates(urls: string[], limit = 64): string[] {
	const seen = new Set<string>();
	const routeFirst: string[] = [];
	const shared: string[] = [];
	for (const raw of urls || []) {
		if (!raw) continue;
		const url = raw.split('#')[0];
		if (!BUNDLE_URL_RE.test(url)) continue;
		if (seen.has(url)) continue;
		seen.add(url);
		if (/startup-|entry-client|\/main\./.test(url)) shared.push(url);
		else routeFirst.push(url);
	}
	const ordered = [...routeFirst, ...shared];
	return ordered.slice(0, limit);
}

/**
 * Parse GraphQL request URLs the page has already issued.
 * Returns `{ opName: { qid, url } }` — the URL is kept so it can be replayed
 * verbatim (its variables/features are exactly what X accepted).
 */
export function parseGraphqlRequestUrls(
	urls: string[]
): Record<string, { qid: string; url: string }> {
	const out: Record<string, { qid: string; url: string }> = {};
	for (const url of urls || []) {
		const m = url.match(/\/i\/api\/graphql\/([A-Za-z0-9_-]{4,80})\/([A-Za-z0-9_]{2,60})(?:\?|$)/);
		if (!m) continue;
		const qid = m[1];
		const op = m[2];
		if (!out[op]) out[op] = { qid, url };
	}
	return out;
}

/**
 * True when a captured GraphQL URL was issued for the tweet we are clipping.
 * The variables JSON of the captured request contains the tweet id.
 */
export function urlTargetsTweet(url: string, tweetId: string): boolean {
	if (!url || !tweetId) return false;
	const vars = url.match(/[?&]variables=([^&]*)/);
	if (!vars) return false;
	try {
		const decoded = decodeURIComponent(vars[1]);
		return decoded.indexOf(tweetId) >= 0;
	} catch {
		return url.indexOf(tweetId) >= 0;
	}
}
