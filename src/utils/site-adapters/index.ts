import { SiteAdapter } from './types';
import { twitterAdapter } from './twitter';

const adapters: SiteAdapter[] = [twitterAdapter];

/**
 * Upper bound for a single adapter. Adapters must never hold up the clip —
 * but they run next to Defuddle, which needs several seconds on its own, so
 * this may be generous.
 */
const ADAPTER_TIMEOUT_MS = 6000;

async function runAdapter(adapter: SiteAdapter, url: string, doc: Document): Promise<Record<string, string>> {
	const matched = adapter.match(url);
	console.log(`[site-adapters] ${adapter.name}.match(${url}) = ${matched}`);
	if (!matched) return {};

	let timer: ReturnType<typeof setTimeout> | undefined;
	let timedOut = false;
	const timeout = new Promise<Record<string, string>>(resolve => {
		timer = setTimeout(() => {
			timedOut = true;
			console.warn(`[site-adapter:${adapter.name}] timed out after ${ADAPTER_TIMEOUT_MS}ms`);
			resolve({ [`${adapter.name}:_status`]: 'timeout' });
		}, ADAPTER_TIMEOUT_MS);
	});

	try {
		const result = await Promise.race([adapter.extract(doc, url), timeout]);
		// The timer is cleared here so a slow-but-successful adapter does not
		// log a misleading "timed out" after it already produced its fields.
		if (timer) clearTimeout(timer);
		if (!timedOut) console.log(`[site-adapters] ${adapter.name} produced ${Object.keys(result).length} fields`);
		return result;
	} catch (err) {
		if (timer) clearTimeout(timer);
		console.warn(`[site-adapter:${adapter.name}] extract threw:`, err);
		return {
			[`${adapter.name}:_status`]: 'threw',
			[`${adapter.name}:_error`]: String((err as Error).message || err),
		};
	}
}

export async function runSiteAdapters(url: string, doc: Document): Promise<Record<string, string>> {
	console.log('[site-adapters] runSiteAdapters called for', url);
	// Adapters run concurrently: a slow site adapter must not delay the others.
	const results = await Promise.all(adapters.map((adapter) => runAdapter(adapter, url, doc)));
	return Object.assign({}, ...results) as Record<string, string>;
}
