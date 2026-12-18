import { describe, expect, it, vi } from 'vitest';
import { scanBundlesForOps } from './scan';

const TWITTER_BUNDLE = 'https://abs.twimg.com/x-web/x-web/assets/route-chunk.js';
const RELAY_BODY = 'params:{id:`BefcKTJ8-cIKW76KRyjx6w`,metadata:{},name:`TweetDetail`,operationKind:`query`}';

function fakeFetch(body: string) {
	return vi.fn(async () => ({
		ok: true,
		status: 200,
		text: async () => body,
	})) as unknown as typeof fetch;
}

describe('scanBundlesForOps', () => {
	it('finds the operation id in a bundle', async () => {
		const result = await scanBundlesForOps([TWITTER_BUNDLE], { fetchImpl: fakeFetch(RELAY_BODY) });
		expect(result.ops.TweetDetail).toBe('BefcKTJ8-cIKW76KRyjx6w');
		expect(result.scanned).toBe(1);
	});

	it('stops as soon as the wanted operations are found', async () => {
		const urls = Array.from({ length: 20 }, (_, i) => `https://abs.twimg.com/x-web/x-web/assets/chunk-${i}.js`);
		const fetchImpl = fakeFetch(RELAY_BODY);
		const result = await scanBundlesForOps(urls, {
			fetchImpl,
			stopWhen: (ops) => !!ops.TweetDetail,
		});
		expect(result.ops.TweetDetail).toBe('BefcKTJ8-cIKW76KRyjx6w');
		// With the early exit the scan must not walk through every bundle.
		expect(result.scanned).toBeLessThan(urls.length);
	});

	it('ignores bundles that are not javascript on x/twimg hosts', async () => {
		const fetchImpl = fakeFetch(RELAY_BODY);
		const result = await scanBundlesForOps(
			['https://abs.twimg.com/x-web/x-web/assets/styles-abc.css', 'https://example.com/other.js'],
			{ fetchImpl }
		);
		expect(result.scanned).toBe(0);
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it('survives failing bundles', async () => {
		const failing = vi.fn(async () => {
			throw new Error('network');
		}) as unknown as typeof fetch;
		const result = await scanBundlesForOps([TWITTER_BUNDLE], { fetchImpl: failing });
		expect(result.ops).toEqual({});
	});
});
