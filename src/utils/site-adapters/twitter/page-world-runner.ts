// This function is injected into the tweet page's MAIN world via
// chrome.scripting.executeScript. It MUST be self-contained — no module
// imports, no closures over outer scope. Only browser globals are available.
// Args come in as the first parameter; result is returned and serialized
// back across the world boundary.
//
// Two modes:
//   'collect' — hand the background script the list of candidate JS bundles
//               and the GraphQL requests the page already made.
//   'fetch'   — with the operation ids known, run the GraphQL calls that
//               need the page's cookies (ct0) and return the payloads.

export interface PageWorldArgs {
	mode: 'collect' | 'fetch';
	tweetId: string;
	handle?: string;
	ops?: Record<string, string>;
}

export interface PageWorldResult {
	td?: any;
	fyk?: any;
	usr?: any;
	urls?: string[];
	graphql?: Record<string, { qid: string; url: string }>;
	trace: string[];
	error?: string;
}

export function twitterPageWorldRunner(input: PageWorldArgs): Promise<PageWorldResult> {
	// NOTE: everything this function touches has to live inside it — the
	// function is serialized and injected into the page's MAIN world, so
	// module scope does not exist there.
	const TWITTER_BEARER =
		'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
	// A single GraphQL request may not take longer than this.
	const GRAPHQL_TIMEOUT_MS = 3000;
	// The whole runner gives up after this, whatever it has collected.
	const RUNNER_DEADLINE_MS = 4000;
	// The optional "people you follow" query gets a much smaller budget — it
	// must never hold up the author profile.
	const OPTIONAL_QUERY_TIMEOUT_MS = 1200;

	// The trace and the partial result live outside `run` so the deadline can
	// hand back whatever was collected instead of throwing it away.
	const trace: string[] = [];
	const log = (m: string) => { trace.push(m); try { console.log('[twitter-page-world]', m); } catch {} };
	const state: { td: any; usr: any; fyk: any } = { td: null, usr: null, fyk: null };

	const run = async (): Promise<PageWorldResult> => {
		// ---------------------------------------------------------------- utils
		const graphqlRequests = (): Record<string, { qid: string; url: string }> => {
			const out: Record<string, { qid: string; url: string }> = {};
			let names: string[] = [];
			try {
				names = (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).map(e => e.name);
			} catch {}
			for (const url of names) {
				const m = url.match(/\/i\/api\/graphql\/([A-Za-z0-9_-]{4,80})\/([A-Za-z0-9_]{2,60})(?:\?|$)/);
				if (!m) continue;
				if (!out[m[2]]) out[m[2]] = { qid: m[1], url };
			}
			return out;
		};

		const bundleUrls = async (): Promise<string[]> => {
			const scriptUrls = (Array.from(document.querySelectorAll('script[src]')) as HTMLScriptElement[]).map(s => s.src);
			let perfUrls: string[] = [];
			try {
				perfUrls = (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
					.map(e => e.name)
					.filter(u => /\.js(\?|$)/.test(u));
			} catch {}
			const linkUrls = (Array.from(
				document.querySelectorAll('link[rel="modulepreload"], link[rel="preload"][as="script"]')
			) as HTMLLinkElement[]).map(l => l.href);
			let all = Array.from(new Set([...scriptUrls, ...perfUrls, ...linkUrls]))
				.filter(u => /(twimg\.com|x\.com).*\.js/.test(u));

			// X removes its <script> nodes and clears the resource timings after
			// boot, so the list can shrink to a handful of entries. The
			// server-rendered HTML still contains every bundle path.
			if (all.length < 8) {
				try {
					const r = await fetch(location.href, { credentials: 'include' });
					if (r.ok) {
						const html = await r.text();
						const found = new Set<string>();
						const re = /(?:src|href)=["']([^"']+\.js[^"']*)["']/g;
						let m: RegExpExecArray | null;
						while ((m = re.exec(html)) !== null) found.add(m[1]);
						const fromHtml = Array.from(found)
							.map(u => (u.startsWith('http') ? u : new URL(u, location.href).href))
							.filter(u => /(twimg\.com|x\.com).*\.js/.test(u));
						if (fromHtml.length > all.length) {
							log(`bundle list recovered from HTML: ${fromHtml.length}`);
							all = fromHtml;
						}
					}
				} catch (e) {
					log(`HTML re-fetch failed: ${(e as Error).message}`);
				}
			}
			return all;
		};

		const targetsTweet = (url: string, tweetId: string): boolean => {
			const m = url.match(/[?&]variables=([^&]*)/);
			if (!m) return false;
			try { return decodeURIComponent(m[1]).indexOf(tweetId) >= 0; } catch { return url.indexOf(tweetId) >= 0; }
		};

		const csrf = (): string | null => {
			const m = document.cookie.match(/(?:^|; )ct0=([^;]+)/);
			if (!m) return null;
			try { return decodeURIComponent(m[1]); } catch { return m[1]; }
		};

		const headers = (token: string): Record<string, string> => ({
			'authorization': `Bearer ${TWITTER_BEARER}`,
			'x-csrf-token': token,
			'x-twitter-active-user': 'yes',
			'x-twitter-auth-type': 'OAuth2Session',
			'x-twitter-client-language': 'en',
			'content-type': 'application/json',
		});

		// ------------------------------------------------------------- collect
		if (input.mode === 'collect') {
			const urls = await bundleUrls();
			const graphql = graphqlRequests();
			log(`collect: bundle candidates=${urls.length} graphqlRequests=${Object.keys(graphql).length}`);
			return { urls, graphql, trace };
		}

		// --------------------------------------------------------------- fetch
		const ops: Record<string, string> = { ...(input.ops || {}) };
		const captured = graphqlRequests();
		for (const [op, info] of Object.entries(captured)) {
			if (!ops[op]) ops[op] = info.qid;
		}
		log(`fetch: ${Object.keys(ops).length} ops known, ${Object.keys(captured).length} captured from the page`);

		const token = csrf();
		if (!token) return { trace, error: 'no_ct0_cookie' };

		const callGraphql = async (url: string): Promise<{ ok: boolean; status: number; json: any; error?: string }> => {
			// Every request is bounded: the injected function must always
			// settle, otherwise the service worker waits forever.
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), GRAPHQL_TIMEOUT_MS);
			try {
				const r = await fetch(url, {
					credentials: 'include',
					headers: headers(token),
					signal: controller.signal,
				});
				if (!r.ok) {
					let body = '';
					try { body = (await r.text()).slice(0, 300); } catch {}
					return { ok: false, status: r.status, json: null, error: body || `http_${r.status}` };
				}
				return { ok: true, status: r.status, json: await r.json() };
			} catch (e) {
				return { ok: false, status: 0, json: null, error: `threw_${(e as Error).message}` };
			} finally {
				clearTimeout(timer);
			}
		};

		/** The rest id of the author, taken from the tweet payload. */
		const authorRestId = (td: any): string | null => {
			if (!td) return null;
			const candidates: any[] = [];
			const direct = td?.data?.tweet_result_by_rest_id?.result;
			if (direct) candidates.push(direct.tweet || direct);
			const insts = td?.data?.threaded_conversation_with_injections_v2?.instructions || [];
			for (const ins of insts) {
				if (ins.type !== 'TimelineAddEntries') continue;
				for (const entry of (ins.entries || [])) {
					const item = entry?.content?.itemContent;
					const result = item?.tweet_results?.result || item?.post?.tweet_results?.result;
					if (result) candidates.push(result.tweet || result.visibilityResults?.tweet || result);
				}
			}
			for (const t of candidates) {
				const user = t?.core?.user_results?.result;
				const id = user?.rest_id || user?.legacy?.rest_id || t?.core?.user_results?.result?.legacy?.rest_id;
				if (id) return String(id);
			}
			return null;
		};

		// --- TweetDetail ------------------------------------------------------
		const tdQid = ops['TweetDetail'];
		if (!tdQid) return { trace, error: 'no_TweetDetail_qid' };

		const tdFeatures = {
			rweb_video_screen_enabled: false,
			profile_label_improvements_pcf_label_in_post_enabled: true,
			rweb_tipjar_consumption_enabled: true,
			verified_phone_label_enabled: false,
			creator_subscriptions_tweet_preview_api_enabled: true,
			responsive_web_graphql_timeline_navigation_enabled: true,
			responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
			premium_content_api_read_enabled: false,
			communities_web_enable_tweet_community_results_fetch: true,
			c9s_tweet_anatomy_moderator_badge_enabled: true,
			responsive_web_grok_analyze_button_fetch_trends_enabled: false,
			responsive_web_grok_analyze_post_followups_enabled: true,
			responsive_web_jetfuel_frame: false,
			responsive_web_grok_share_attachment_enabled: true,
			articles_preview_enabled: true,
			responsive_web_edit_tweet_api_enabled: true,
			graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
			view_counts_everywhere_api_enabled: true,
			longform_notetweets_consumption_enabled: true,
			responsive_web_twitter_article_tweet_consumption_enabled: true,
			tweet_awards_web_tipping_enabled: false,
			creator_subscriptions_quote_tweet_preview_enabled: false,
			freedom_of_speech_not_reach_fetch_enabled: true,
			standardized_nudges_misinfo: true,
			tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
			rweb_video_timestamps_enabled: true,
			longform_notetweets_rich_text_read_enabled: true,
			longform_notetweets_inline_media_enabled: true,
			responsive_web_enhance_cards_enabled: true,
			responsive_web_graphql_exclude_directive_enabled: true,
		};
		const tdVars = {
			focalTweetId: input.tweetId,
			referrer: 'tweet',
			with_rux_injections: false,
			includePromotedContent: false,
			withCommunity: true,
			withQuickPromoteEligibilityTweetFields: true,
			withBirdwatchNotes: true,
			withVoice: true,
			withV2Timeline: true,
		};
		const buildTdUrl = (features: Record<string, unknown>) =>
			`/i/api/graphql/${tdQid}/TweetDetail?variables=${encodeURIComponent(JSON.stringify(tdVars))}&features=${encodeURIComponent(JSON.stringify(features))}`;

		const tdPromise = (async (): Promise<any> => {
			// Preferred: replay the exact request the page itself made for this
			// tweet — its variables/features are guaranteed to be accepted.
			const capturedTd = captured['TweetDetail'];
			if (capturedTd && targetsTweet(capturedTd.url, input.tweetId)) {
				const replay = await callGraphql(capturedTd.url);
				if (replay.ok && replay.json && !replay.json.errors) {
					log('TweetDetail ok (replayed page request)');
					state.td = replay.json;
					return replay.json;
				}
				log(`TweetDetail replay failed: ${replay.error || JSON.stringify(replay.json?.errors || {}).slice(0, 200)}`);
			}
			let res = await callGraphql(buildTdUrl(tdFeatures));
			if (!res.ok || (res.json && res.json.errors)) {
				// The feature list may have rotated out; retry with the bare minimum.
				log(`TweetDetail attempt 1 failed: ${res.error || JSON.stringify(res.json?.errors || {}).slice(0, 200)}`);
				res = await callGraphql(buildTdUrl({}));
			}
			if (!res.ok) {
				log(`TweetDetail failed: ${res.error || res.status}`);
				return null;
			}
			if (res.json && res.json.errors) {
				log(`TweetDetail graphql error: ${JSON.stringify(res.json.errors).slice(0, 200)}`);
				return null;
			}
			log('TweetDetail ok');
			state.td = res.json;
			return res.json;
		})();

		// --- UserByScreenName -------------------------------------------------
		// The current TweetDetail query no longer returns follower statistics
		// (they live in the legacy user object), so the author profile is a
		// separate query. It only needs the handle, so it runs in parallel
		// with TweetDetail.
		const userQid = ops['UserByScreenName'];
		const usrPromise = (async (): Promise<any> => {
			if (!userQid || !input.handle) return null;
			// X renamed the variable: the Relay operation declares
			// `screen_name`, not `screenName`.
			const userVars = {
				screen_name: input.handle,
				withSafetyModeUserFields: true,
				withIdentity: true,
			};
			const userUrl = `/i/api/graphql/${userQid}/UserByScreenName?variables=${encodeURIComponent(JSON.stringify(userVars))}&features=${encodeURIComponent('{}')}`;
			const res = await callGraphql(userUrl);
			if (res.ok && res.json && !res.json.errors) {
				log('UserByScreenName ok');
				state.usr = res.json;
				return res.json;
			}
			log(`UserByScreenName failed: ${res.error || JSON.stringify(res.json?.errors || {}).slice(0, 160)}`);
			return null;
		})();

		const [td, usr] = await Promise.all([tdPromise, usrPromise]);
		state.td = state.td || td;
		state.usr = state.usr || usr;

		// --- FollowersYouKnow -------------------------------------------------
		// Optional: the operation may be gone and the result is only used for
		// the "mutuals" fields. It gets its own small budget so it cannot
		// delay the author profile.
		const fykQid = ops['FollowersYouKnow'];
		const userId = authorRestId(td);
		if (fykQid && userId) {
			const fykVars = { userId, count: 50, includePromotedContent: false };
			const fykUrl = `/i/api/graphql/${fykQid}/FollowersYouKnow?variables=${encodeURIComponent(JSON.stringify(fykVars))}&features=${encodeURIComponent('{}')}`;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const budget = new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), OPTIONAL_QUERY_TIMEOUT_MS);
			});
			try {
				const res = await Promise.race([callGraphql(fykUrl), budget]);
				if (timer) clearTimeout(timer);
				if (res && res.ok && res.json && !res.json.errors) {
					state.fyk = res.json;
					log('FYK ok');
				} else if (res) {
					log(`FYK failed: ${res.error || JSON.stringify(res.json?.errors || {}).slice(0, 160)}`);
				} else {
					log('FYK skipped (out of budget)');
				}
			} catch {
				if (timer) clearTimeout(timer);
			}
		} else if (fykQid) {
			log('FYK skipped (no user id)');
		}

		return { td: state.td, fyk: state.fyk, usr: state.usr, trace };
	};

	// The injected function must always settle — a pending promise would
	// keep the service worker waiting for the clip to finish. On timeout the
	// partial result is returned, so a slow optional query never costs us the
	// tweet and the author profile.
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<PageWorldResult>((resolve) => {
		deadlineTimer = setTimeout(() => {
			log('runner deadline exceeded — returning partial result');
			resolve({ td: state.td, usr: state.usr, fyk: state.fyk, trace, error: state.td ? 'deadline_partial' : 'deadline' });
		}, RUNNER_DEADLINE_MS);
	});
	return Promise.race([run(), deadline]).finally(() => {
		if (deadlineTimer) clearTimeout(deadlineTimer);
	});
}
