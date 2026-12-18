// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { twitterPageWorldRunner } from './page-world-runner';

/**
 * The runner is injected into the page's MAIN world by
 * chrome.scripting.executeScript({ func }), which serialises the function
 * and evaluates it where the module scope does not exist. Re-creating it the
 * same way here reproduces that environment.
 */
function loadAsInjected(): typeof twitterPageWorldRunner {
	const source = twitterPageWorldRunner.toString();
	// eslint-disable-next-line no-new-func
	return new Function(`return (${source});`)() as typeof twitterPageWorldRunner;
}

afterEach(() => {
	vi.unstubAllGlobals();
	document.cookie = 'ct0=; expires=Thu, 01 Jan 1970 00:00:00 GMT';
});

describe('twitterPageWorldRunner', () => {
	it('collects bundle candidates and the GraphQL requests of the page', async () => {
		const result = await loadAsInjected()({ mode: 'collect', tweetId: '1' });
		expect(Array.isArray(result.urls)).toBe(true);
		expect(result.graphql).toBeTypeOf('object');
		expect(result.trace.length).toBeGreaterThan(0);
	});

	it('runs without the module scope of the extension', async () => {
		// Without a ct0 cookie the runner must report a normal result instead
		// of throwing a ReferenceError for a module level constant.
		const result = await loadAsInjected()({ mode: 'fetch', tweetId: '1', ops: { TweetDetail: 'QID' } });
		expect(result.error).toBe('no_ct0_cookie');
	});

	it('queries GraphQL with the page cookies when ct0 is present', async () => {
		document.cookie = 'ct0=test-token';
		const fetchMock = vi.fn(async (_url: string, _init: unknown) => ({
			ok: true,
			status: 200,
			json: async () => ({ data: { tweet_result_by_rest_id: { result: { rest_id: '1' } } } }),
		}));
		vi.stubGlobal('fetch', fetchMock);

		const result = await loadAsInjected()({
			mode: 'fetch',
			tweetId: '1',
			handle: 'someone',
			ops: { TweetDetail: 'QID' },
		});

		expect(result.error).toBeUndefined();
		expect(result.td?.data?.tweet_result_by_rest_id?.result?.rest_id).toBe('1');
		const requested = String(fetchMock.mock.calls[0][0]);
		expect(requested).toContain('/i/api/graphql/QID/TweetDetail');
		const headers = (fetchMock.mock.calls[0][1] as any).headers;
		expect(headers['x-csrf-token']).toBe('test-token');
	});

	it('reports a missing operation id instead of throwing', async () => {
		document.cookie = 'ct0=test-token';
		vi.stubGlobal('fetch', vi.fn());
		const result = await loadAsInjected()({ mode: 'fetch', tweetId: '1', ops: {} });
		expect(result.error).toBe('no_TweetDetail_qid');
	});

	it('uses the variable names X expects (screen_name / userId)', async () => {
		document.cookie = 'ct0=test-token';
		const calls: string[] = [];
		const fetchMock = vi.fn(async (url: string) => {
			calls.push(String(url));
			if (String(url).includes('TweetDetail')) {
				return {
					ok: true,
					status: 200,
					json: async () => ({
						data: {
							tweet_result_by_rest_id: {
								result: { core: { user_results: { result: { rest_id: '42' } } } },
							},
						},
					}),
				};
			}
			return { ok: true, status: 200, json: async () => ({ data: {} }) };
		});
		vi.stubGlobal('fetch', fetchMock);

		await loadAsInjected()({
			mode: 'fetch',
			tweetId: '1',
			handle: 'someone',
			ops: { TweetDetail: 'QID', UserByScreenName: 'U', FollowersYouKnow: 'F' },
		});

		const variablesOf = (op: string) => {
			const call = calls.find((c) => c.includes(op));
			expect(call, `no request for ${op}`).toBeTruthy();
			const match = String(call).match(/variables=([^&]*)/);
			return JSON.parse(decodeURIComponent(match![1]));
		};

		// X renamed the variable: `screenName` is rejected with
		// "must be defined" for path ["variable","screen_name"].
		const userVars = variablesOf('UserByScreenName');
		expect(userVars.screen_name).toBe('someone');
		expect(userVars.screenName).toBeUndefined();

		// FollowersYouKnow needs the author's rest id, not the handle.
		const fykVars = variablesOf('FollowersYouKnow');
		expect(fykVars.userId).toBe('42');
		expect(fykVars.screenName).toBeUndefined();
	});

	it('returns the partial payload when the deadline is hit', async () => {
		document.cookie = 'ct0=test-token';
		vi.useFakeTimers();
		try {
			const fetchMock = vi.fn(async (url: string) => {
				if (String(url).includes('TweetDetail')) {
					return {
						ok: true,
						status: 200,
						json: async () => ({ data: { tweet_result_by_rest_id: { result: { rest_id: '1' } } } }),
					};
				}
				// The profile query never answers.
				return new Promise(() => {});
			});
			vi.stubGlobal('fetch', fetchMock);

			const promise = loadAsInjected()({
				mode: 'fetch',
				tweetId: '1',
				handle: 'someone',
				ops: { TweetDetail: 'QID', UserByScreenName: 'U' },
			});
			await vi.advanceTimersByTimeAsync(4200);
			const result = await promise;

			// The tweet must survive — a slow optional query may not cost us
			// the whole clip.
			expect(result.td?.data?.tweet_result_by_rest_id?.result?.rest_id).toBe('1');
			expect(result.error).toBe('deadline_partial');
		} finally {
			vi.useRealTimers();
		}
	});
});
