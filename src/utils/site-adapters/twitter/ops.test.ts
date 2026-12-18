import { describe, expect, it } from 'vitest';
import {
	extractOpsFromSource,
	isOpsCacheFresh,
	mergeOps,
	parseGraphqlRequestUrls,
	pickBundleCandidates,
	urlTargetsTweet,
	OPS_CACHE_TTL_MS,
} from './ops';

// Real snippets taken from X's current web bundles (Dec 2026).
const RELAY_SNIPPET =
	'}]},params:{id:`PqRFDgBWYONy_0e0Hpm4LQ`,metadata:{},name:`CachedFocalTweetQuery`,operationKind:`query`,text:null,providedVariables:{__relay_internal__pv__xclientsfe';

const RELAY_TWEET_DETAIL_SNIPPET =
	'params:{id:`BefcKTJ8-cIKW76KRyjx6w`,metadata:{},name:`TweetDetail`,operationKind:`query`,text:null,providedVariables:{__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider:ce}}';

const LEGACY_SNIPPET = '{queryId:"zztU7C3rWqPFi4hZ7tPq2A",operationName:"TweetDetail"}';

describe('extractOpsFromSource', () => {
	it('reads the current Relay persisted-query format', () => {
		const ops = extractOpsFromSource(RELAY_TWEET_DETAIL_SNIPPET);
		expect(ops.TweetDetail).toBe('BefcKTJ8-cIKW76KRyjx6w');
	});

	it('reads other operations from the same format', () => {
		const ops = extractOpsFromSource(RELAY_SNIPPET);
		expect(ops.CachedFocalTweetQuery).toBe('PqRFDgBWYONy_0e0Hpm4LQ');
	});

	it('still understands the pre-2026 queryId format', () => {
		const ops = extractOpsFromSource(LEGACY_SNIPPET);
		expect(ops.TweetDetail).toBe('zztU7C3rWqPFi4hZ7tPq2A');
	});

	it('returns nothing for sources without operation ids', () => {
		expect(extractOpsFromSource('')).toEqual({});
		expect(extractOpsFromSource('function main(){return 1}')).toEqual({});
	});

	it('keeps the first id seen for an operation', () => {
		const src = `${RELAY_TWEET_DETAIL_SNIPPET}params:{id:\`OTHER000000000000000\`,metadata:{},name:\`TweetDetail\`}`;
		expect(extractOpsFromSource(src).TweetDetail).toBe('BefcKTJ8-cIKW76KRyjx6w');
	});
});

describe('mergeOps', () => {
	it('merges without overwriting existing ids', () => {
		const merged = mergeOps({ TweetDetail: 'a' }, { TweetDetail: 'b', UserByScreenName: 'c' });
		expect(merged).toEqual({ TweetDetail: 'a', UserByScreenName: 'c' });
	});
});

describe('isOpsCacheFresh', () => {
	it('is fresh right after a fetch and stale after the TTL', () => {
		const cache = { fetchedAt: Date.now(), ops: { TweetDetail: 'x' } };
		expect(isOpsCacheFresh(cache)).toBe(true);
		expect(isOpsCacheFresh({ fetchedAt: Date.now() - OPS_CACHE_TTL_MS - 1, ops: { TweetDetail: 'x' } })).toBe(false);
	});

	it('is never fresh without a TweetDetail id', () => {
		expect(isOpsCacheFresh({ fetchedAt: Date.now(), ops: {} })).toBe(false);
		expect(isOpsCacheFresh(undefined)).toBe(false);
	});
});

describe('pickBundleCandidates', () => {
	const urls = [
		'https://abs.twimg.com/x-web/x-web/assets/styles-ceb4927b7c5a3.css',
		'https://abs.twimg.com/x-web/x-web/assets/startup-vendor-cdd3e24fcdfde.js',
		'https://abs.twimg.com/x-web/x-web/assets/c69c13e8ee0eb.js',
		'https://abs.twimg.com/x-web/x-web/assets/c69c13e8ee0eb.js',
		'https://abs.twimg.com/x-web/x-web/assets/startup-cf99aa928033f.js',
	];

	it('keeps only javascript bundles on x/twimg hosts', () => {
		const picked = pickBundleCandidates(urls);
		expect(picked).toHaveLength(3);
		expect(picked.every((u) => u.endsWith('.js'))).toBe(true);
	});

	it('de-duplicates and puts the big shared chunks last', () => {
		const picked = pickBundleCandidates(urls);
		expect(picked[0]).toContain('c69c13e8ee0eb.js');
		expect(picked[picked.length - 1]).toContain('startup-cf99aa928033f.js');
	});

	it('honours the limit', () => {
		const many = Array.from({ length: 200 }, (_, i) => `https://abs.twimg.com/x-web/x-web/assets/chunk-${i}.js`);
		expect(pickBundleCandidates(many, 32)).toHaveLength(32);
	});
});

describe('parseGraphqlRequestUrls', () => {
	it('extracts the operation name and query id from a captured request', () => {
		const url = 'https://x.com/i/api/graphql/BefcKTJ8-cIKW76KRyjx6w/TweetDetail?variables=%7B%7D&features=%7B%7D';
		const parsed = parseGraphqlRequestUrls([url]);
		expect(parsed.TweetDetail.qid).toBe('BefcKTJ8-cIKW76KRyjx6w');
		expect(parsed.TweetDetail.url).toBe(url);
	});
});

describe('urlTargetsTweet', () => {
	it('detects that the captured request was for our tweet', () => {
		const url =
			'https://x.com/i/api/graphql/BefcKTJ8-cIKW76KRyjx6w/TweetDetail?variables=%7B%22focalTweetId%22%3A%222133608198263419246%22%7D&features=%7B%7D';
		expect(urlTargetsTweet(url, '2133608198263419246')).toBe(true);
		expect(urlTargetsTweet(url, '1111111111111111111')).toBe(false);
	});
});
