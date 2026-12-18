import { SiteAdapter } from '../types';
import { fetchTwitterDataInPageWorld } from './graphql';
import { buildTwitterFields } from './fields';
import { computeAuthorWeight } from './weight';

const STATUS_PATH_RE = /^\/([A-Za-z0-9_]+)\/status\/(\d+)/;

async function extract(_doc: Document, url: string): Promise<Record<string, string>> {
	const u = new URL(url);
	const m = u.pathname.match(STATUS_PATH_RE);
	if (!m) return {};
	const handle = m[1];
	const tweetId = m[2];
	console.log('[twitter-adapter] extract starting for tweet', tweetId);

	let pageData;
	try {
		pageData = await fetchTwitterDataInPageWorld(tweetId, handle);
	} catch (err) {
		console.warn('[twitter-adapter] page-world fetch failed:', err);
		return { 'twitter:_status': 'page_world_failed', 'twitter:_error': String((err as Error).message || err) };
	}

	console.log('[twitter-adapter] page-world trace:', pageData.trace.join(' | '));
	// A partial payload (the runner hit its deadline but the tweet is there)
	// is still worth mapping — dropping it would lose the whole clip.
	if (!pageData.td) {
		return {
			'twitter:_status': pageData.error || 'no_td',
			'twitter:_debug': pageData.trace.join('\n'),
		};
	}

	const { fields, signals } = buildTwitterFields({
		td: pageData.td,
		usr: pageData.usr,
		fyk: pageData.fyk,
		tweetId,
		handle,
	});

	if (fields['twitter:_status'] === 'no_focal_tweet') {
		return { ...fields, 'twitter:_debug': pageData.trace.join('\n') };
	}

	const weight = computeAuthorWeight(signals);
	return {
		...fields,
		'twitter:author_weight': String(weight.total),
		'twitter:author_weight_breakdown': JSON.stringify(weight),
		'twitter:_status': pageData.error ? `partial:${pageData.error}` : 'ok',
	};
}

export const twitterAdapter: SiteAdapter = {
	name: 'twitter',
	match: (url: string) => {
		try {
			const u = new URL(url);
			if (!/^(?:.*\.)?(?:x|twitter)\.com$/.test(u.hostname)) return false;
			return STATUS_PATH_RE.test(u.pathname);
		} catch {
			return false;
		}
	},
	extract,
};
