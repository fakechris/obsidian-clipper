import { describe, expect, it } from 'vitest';
import { buildTwitterFields, findFocalTweet } from './fields';

// Fixtures modelled on X's current (flat Relay) schema. The field names come
// from the GraphQL artifacts in X's own web bundles.
const NEW_SCHEMA_TWEET_DETAIL = {
	data: {
		tweet_result_by_rest_id: {
			result: {
				__typename: 'Tweet',
				rest_id: '2133608198263419246',
				created_at: 'Tue Dec 17 17:00:09 +0000 2026',
				details: { full_text: 'Legal Agent Benchmark 2.0 is out.' },
				counts: {
					reply_count: 12,
					retweet_count: 34,
					favorite_count: 567,
					quote_count: 8,
					bookmark_count: 90,
				},
				views: { count: '12345' },
				article: { article_results: { result: { __typename: 'ArticleEntity' } } },
				core: {
					user_results: {
						result: {
							rest_id: '123456',
							core: { screen_name: 'ItsJulioPereyra', name: 'Julio Pereyra' },
							avatar: { image_url: 'https://pbs.twimg.com/profile_images/1.jpg' },
							location: { location: 'Buenos Aires' },
							profile_bio: {
								description: 'Building legal agents',
								entities: { url: { urls: [{ expanded_url: 'https://example.com' }] } },
							},
							verification: { is_blue_verified: true },
						},
					},
				},
			},
		},
	},
};

const NEW_SCHEMA_USER_BY_SCREEN_NAME = {
	data: {
		user_result_by_screen_name: {
			result: {
				rest_id: '123456',
				core: { screen_name: 'ItsJulioPereyra', name: 'Julio Pereyra', created_at: 'Wed Mar 10 12:00:00 +0000 2016' },
				avatar: { image_url: 'https://pbs.twimg.com/profile_images/1.jpg' },
				legacy: {
					followers_count: 3121,
					friends_count: 795,
					statuses_count: 4200,
					listed_count: 35,
					media_count: 310,
					default_profile: true,
					description: 'Building legal agents',
				},
				relationship_perspectives: { following: true, followed_by: false },
			},
		},
	},
};

const OLD_SCHEMA_TWEET_DETAIL = {
	data: {
		threaded_conversation_with_injections_v2: {
			instructions: [
				{
					type: 'TimelineAddEntries',
					entries: [
						{
							content: {
								itemContent: {
									tweet_results: {
										result: {
											legacy: {
												full_text: 'old schema tweet',
												lang: 'en',
												created_at: 'Thu Apr 30 16:16:13 +0000 2026',
												favorite_count: 11,
												retweet_count: 22,
												reply_count: 33,
												quote_count: 44,
												bookmark_count: 55,
												view_count: 66,
											},
											core: {
												user_results: {
													result: {
														rest_id: '999',
														core: { screen_name: 'someone', name: 'Some One' },
														legacy: { followers_count: 100, friends_count: 50 },
													},
												},
											},
										},
									},
								},
							},
						},
					],
				},
			],
		},
	},
};

describe('findFocalTweet', () => {
	it('reads the current tweet_result_by_rest_id location', () => {
		const tweet = findFocalTweet(NEW_SCHEMA_TWEET_DETAIL);
		expect(tweet?.rest_id).toBe('2133608198263419246');
	});

	it('unwraps TweetWithVisibilityResults', () => {
		const tweet = findFocalTweet({
			data: { tweet_result_by_rest_id: { result: { __typename: 'TweetWithVisibilityResults', tweet: { rest_id: '7' } } } },
		});
		expect(tweet?.rest_id).toBe('7');
	});

	it('still reads the old timeline instructions', () => {
		const tweet = findFocalTweet(OLD_SCHEMA_TWEET_DETAIL);
		expect(tweet?.legacy?.full_text).toBe('old schema tweet');
	});
});

describe('buildTwitterFields', () => {
	it('maps the current schema', () => {
		const { fields } = buildTwitterFields({
			td: NEW_SCHEMA_TWEET_DETAIL,
			usr: NEW_SCHEMA_USER_BY_SCREEN_NAME,
			tweetId: '2133608198263419246',
			handle: 'ItsJulioPereyra',
		});

		expect(fields['twitter:tweet_text']).toBe('Legal Agent Benchmark 2.0 is out.');
		expect(fields['twitter:tweet_likes']).toBe('567');
		expect(fields['twitter:tweet_retweets']).toBe('34');
		expect(fields['twitter:tweet_replies']).toBe('12');
		expect(fields['twitter:tweet_quotes']).toBe('8');
		expect(fields['twitter:tweet_bookmarks']).toBe('90');
		expect(fields['twitter:tweet_views']).toBe('12345');
		expect(fields['twitter:tweet_is_article']).toBe('true');
		expect(fields['twitter:author_handle']).toBe('ItsJulioPereyra');
		expect(fields['twitter:author_name']).toBe('Julio Pereyra');
		expect(fields['twitter:author_bio']).toBe('Building legal agents');
		expect(fields['twitter:author_location']).toBe('Buenos Aires');
		expect(fields['twitter:author_website']).toBe('https://example.com');
		expect(fields['twitter:author_avatar']).toBe('https://pbs.twimg.com/profile_images/1.jpg');
		expect(fields['twitter:author_blue_verified']).toBe('true');
		expect(fields['twitter:tweet_url']).toBe('https://x.com/ItsJulioPereyra/status/2133608198263419246');
	});

	it('takes the author statistics from the profile query', () => {
		const { fields, signals } = buildTwitterFields({
			td: NEW_SCHEMA_TWEET_DETAIL,
			usr: NEW_SCHEMA_USER_BY_SCREEN_NAME,
			tweetId: '2133608198263419246',
			handle: 'ItsJulioPereyra',
		});

		expect(fields['twitter:followers']).toBe('3121');
		expect(fields['twitter:following']).toBe('795');
		expect(fields['twitter:tweets']).toBe('4200');
		expect(fields['twitter:listed']).toBe('35');
		expect(fields['twitter:media_count']).toBe('310');
		expect(fields['twitter:i_follow']).toBe('true');
		expect(fields['twitter:follows_me']).toBe('false');
		expect(signals.followers).toBe(3121);
		expect(signals.accountAgeYears).toBeGreaterThan(9);
	});

	it('maps the old schema', () => {
		const { fields } = buildTwitterFields({
			td: OLD_SCHEMA_TWEET_DETAIL,
			tweetId: '42',
			handle: 'someone',
		});

		expect(fields['twitter:tweet_text']).toBe('old schema tweet');
		expect(fields['twitter:tweet_lang']).toBe('en');
		expect(fields['twitter:tweet_likes']).toBe('11');
		expect(fields['twitter:tweet_views']).toBe('66');
		expect(fields['twitter:followers']).toBe('100');
		expect(fields['twitter:following']).toBe('50');
	});
});
