// Mapping from X's GraphQL payloads to the clip's `twitter:` fields.
//
// X migrated its web client from the old `legacy` shape to a flat Relay
// schema. Both are supported here so the adapter keeps working across a
// deployment of X's web app.

import { WeightSignals } from './weight';

export interface TwitterPayload {
	td?: any;
	usr?: any;
	fyk?: any;
	tweetId: string;
	handle?: string;
}

function s(v: unknown): string {
	if (v === undefined || v === null) return '';
	return String(v);
}

function n(v: unknown): number {
	const num = Number(v);
	return Number.isFinite(num) ? num : 0;
}

/** First defined value wins — used to support both the old and the new schema. */
function pick<T>(...values: (T | undefined | null)[]): T | undefined {
	for (const value of values) {
		if (value !== undefined && value !== null) return value;
	}
	return undefined;
}

/**
 * The focal tweet. X moved it from the timeline instructions to a dedicated
 * `tweet_result_by_rest_id` field; the old path is kept as a fallback.
 */
export function findFocalTweet(td: any): any | null {
	const direct = td?.data?.tweet_result_by_rest_id?.result;
	if (direct) {
		if (direct.tweet) return direct.tweet;       // TweetWithVisibilityResults
		if (direct.__typename === 'TweetTombstone' || direct.__typename === 'TweetUnavailable') return null;
		return direct;
	}

	const insts = td?.data?.threaded_conversation_with_injections_v2?.instructions || [];
	for (const ins of insts) {
		if (ins.type !== 'TimelineAddEntries') continue;
		for (const entry of (ins.entries || [])) {
			const item = entry?.content?.itemContent;
			const result = item?.tweet_results?.result;
			if (result) return result.tweet || result;
			const post = item?.post?.tweet_results?.result;   // current entry layout
			if (post) return post.tweet || post.visibilityResults?.tweet || post;
		}
	}
	return null;
}

/** The author object of a tweet (new and old schema both use core.user_results). */
function tweetAuthor(tweet: any): any | null {
	return tweet?.core?.user_results?.result || null;
}

/** The author object of a UserByScreenName response. */
function profileAuthor(usr: any): any | null {
	return usr?.data?.user_result_by_screen_name?.result || null;
}

function yearsSince(twitterDate: string): number {
	if (!twitterDate) return 0;
	const t = new Date(twitterDate).getTime();
	if (Number.isNaN(t)) return 0;
	return (Date.now() - t) / (365.25 * 24 * 3600 * 1000);
}

function firstUrl(urls: any): string {
	if (!Array.isArray(urls)) return '';
	for (const u of urls) {
		const expanded = u?.expanded_url || u?.url;
		if (expanded) return String(expanded);
	}
	return '';
}

export interface TwitterFieldsResult {
	fields: Record<string, string>;
	signals: WeightSignals;
}

export function buildTwitterFields(payload: TwitterPayload): TwitterFieldsResult {
	const { td, usr, fyk, tweetId, handle } = payload;

	const focal = findFocalTweet(td);
	if (!focal) return { fields: { 'twitter:_status': 'no_focal_tweet' }, signals: null as unknown as WeightSignals };

	// The profile query (optional) carries the legacy user object: follower
	// counts and relationship perspectives are not part of TweetDetail any more.
	const profile = profileAuthor(usr);
	const user = { ...(tweetAuthor(focal) || {}), ...(profile || {}) };
	const userLegacy = user?.legacy || {};
	const tweetLegacy = focal?.legacy || {};

	const counts = focal?.counts || {};
	const views = focal?.views || {};
	const details = focal?.details || {};
	const noteText = focal?.note_tweet?.note_tweet_results?.result?.text;

	const tweetText = String(
		pick(details.full_text, noteText, tweetLegacy.full_text, focal?.text) || ''
	).trim();

	const followers = n(pick(userLegacy.followers_count, user.followers_count));
	const following = n(pick(userLegacy.friends_count, user.friends_count));
	const accountAgeYears = yearsSince(String(pick(user?.core?.created_at, userLegacy.created_at) || ''));

	let mutualsCount = 0;
	const mutualHandles: string[] = [];
	const mutualTopFollowers: number[] = [];
	let mutualsBlueCount = 0;
	if (fyk) {
		const insts =
			fyk?.data?.user?.result?.timeline?.timeline?.instructions ||
			fyk?.data?.user?.result?.timeline?.instructions ||
			[];
		for (const ins of insts) {
			for (const entry of (ins.entries || [])) {
				if (entry?.entryId && !entry.entryId.startsWith('user-')) continue;
				const mu = entry?.content?.itemContent?.user_results?.result;
				if (!mu) continue;
				mutualsCount++;
				const mh = mu?.core?.screen_name;
				if (mh) mutualHandles.push(mh);
				mutualTopFollowers.push(n(mu?.legacy?.followers_count));
				if (mu?.is_blue_verified || mu?.verification?.is_blue_verified) mutualsBlueCount++;
			}
		}
	}

	const isBlueVerified = Boolean(
		pick(user?.verification?.is_blue_verified, user?.is_blue_verified)
	);
	const legacyVerified = Boolean(
		pick(user?.verification?.verified, userLegacy?.verified)
	);
	const companyLabel = String(
		pick(
			user?.affiliates_highlighted_label?.label?.description,
			user?.identity_profile_labels?.highlighted_label?.label?.description
		) || ''
	);

	const signals = {
		followers,
		following,
		listedCount: n(pick(userLegacy.listed_count, user.listed_count)),
		statusesCount: n(pick(userLegacy.statuses_count, user.tweet_counts?.tweets)),
		mediaCount: n(pick(userLegacy.media_count, user.tweet_counts?.media_tweets)),
		accountAgeYears,
		mutualsCount,
		mutualsTopFollowers: mutualTopFollowers.slice(0, 10),
		mutualsBlueRatio: mutualsCount > 0 ? mutualsBlueCount / mutualsCount : 0,
		iFollow: Boolean(user?.relationship_perspectives?.following),
		followsMe: Boolean(user?.relationship_perspectives?.followed_by),
		isBlueVerified,
		hasCompanyLabel: companyLabel !== '',
		defaultProfile: Boolean(pick(userLegacy.default_profile, user.default_profile)),
	};

	const fields: Record<string, string> = {
		'twitter:tweet_id': tweetId,
		'twitter:tweet_url': `https://x.com/${user?.core?.screen_name || handle || ''}/status/${tweetId}`,
		'twitter:tweet_text': tweetText,
		'twitter:tweet_lang': s(pick(tweetLegacy.lang, details.lang)),
		'twitter:tweet_created_at': s(pick(focal?.created_at, tweetLegacy.created_at)),
		'twitter:tweet_likes': s(pick(counts.favorite_count, tweetLegacy.favorite_count)),
		'twitter:tweet_retweets': s(pick(counts.retweet_count, tweetLegacy.retweet_count)),
		'twitter:tweet_replies': s(pick(counts.reply_count, tweetLegacy.reply_count)),
		'twitter:tweet_quotes': s(pick(counts.quote_count, tweetLegacy.quote_count)),
		'twitter:tweet_bookmarks': s(pick(counts.bookmark_count, tweetLegacy.bookmark_count)),
		'twitter:tweet_views': s(pick(views.count, tweetLegacy.view_count)),
		'twitter:tweet_is_article': focal?.article?.article_results?.result || focal?.article ? 'true' : 'false',

		'twitter:author_id': s(user?.rest_id),
		'twitter:author_handle': s(pick(user?.core?.screen_name, handle)),
		'twitter:author_name': s(user?.core?.name),
		'twitter:author_bio': s(pick(user?.profile_bio?.description, userLegacy.description)),
		'twitter:author_location': s(user?.location?.location),
		'twitter:author_website': s(firstUrl(
			pick(user?.profile_bio?.entities?.url?.urls, userLegacy.entities?.url?.urls)
		) || userLegacy.url),
		'twitter:author_avatar': s(user?.avatar?.image_url),
		'twitter:author_banner': s(pick(userLegacy.profile_banner_url, user?.banner?.image_url)),
		'twitter:author_created_at': s(pick(user?.core?.created_at, userLegacy.created_at)),
		'twitter:author_age_years': accountAgeYears.toFixed(1),
		'twitter:author_blue_verified': isBlueVerified ? 'true' : 'false',
		'twitter:author_legacy_verified': legacyVerified ? 'true' : 'false',
		'twitter:author_company': companyLabel,

		'twitter:followers': s(followers),
		'twitter:following': s(following),
		'twitter:tweets': s(signals.statusesCount),
		'twitter:listed': s(signals.listedCount),
		'twitter:media_count': s(signals.mediaCount),

		'twitter:i_follow': signals.iFollow ? 'true' : 'false',
		'twitter:follows_me': signals.followsMe ? 'true' : 'false',

		'twitter:mutuals_count': s(mutualsCount),
		'twitter:mutuals_handles': mutualHandles.join(', '),
		'twitter:mutuals_top': mutualHandles.slice(0, 3).join(', '),
		'twitter:mutuals_blue_ratio': signals.mutualsBlueRatio.toFixed(2),
	};

	return { fields, signals };
}
