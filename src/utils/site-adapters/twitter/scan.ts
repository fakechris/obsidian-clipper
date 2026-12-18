// Bundle scanning for X's GraphQL operation ids.
//
// This runs in the background service worker (not in the page), so the
// extension's host permissions cover the cross-origin bundle downloads and
// the result can be cached at extension level — one scan serves every tab.

import { extractOpsFromSource, GraphqlOps, pickBundleCandidates } from './ops';

export interface ScanOptions {
	/** How many bundles are downloaded at the same time. */
	concurrency?: number;
	/** Upper bound on how many bundles are considered. */
	limit?: number;
	/** Stop as soon as this predicate is satisfied. */
	stopWhen?: (ops: GraphqlOps) => boolean;
	fetchImpl?: typeof fetch;
}

export interface ScanResult {
	ops: GraphqlOps;
	scanned: number;
	bytes: number;
	ms: number;
	aborted: boolean;
}

export async function scanBundlesForOps(
	urls: string[],
	options: ScanOptions = {}
): Promise<ScanResult> {
	const {
		// A low concurrency on purpose: the scan downloads ~7 MB of bundles and
		// must not starve the GraphQL calls of a clip that is running at the
		// same time.
		concurrency = 3,
		limit = 64,
		stopWhen,
		fetchImpl = fetch,
	} = options;

	const candidates = pickBundleCandidates(urls, limit);
	const ops: GraphqlOps = {};
	const controller = new AbortController();
	const started = Date.now();
	let scanned = 0;
	let bytes = 0;
	let aborted = false;
	let cursor = 0;
	let done = false;

	const worker = async (): Promise<void> => {
		while (!done) {
			const index = cursor++;
			if (index >= candidates.length) return;
			const url = candidates[index];
			try {
				const res = await fetchImpl(url, {
					signal: controller.signal,
					credentials: 'omit',
					cache: 'default',
				});
				if (!res.ok) continue;
				const text = await res.text();
				bytes += text.length;
				scanned++;
				const found = extractOpsFromSource(text);
				for (const [op, qid] of Object.entries(found)) {
					if (!ops[op]) ops[op] = qid;
				}
				if (stopWhen && stopWhen(ops)) {
					done = true;
					aborted = true;
					controller.abort();
					return;
				}
			} catch {
				// Aborted or network error — keep going with the next bundle.
			}
		}
	};

	const workers = Array.from(
		{ length: Math.max(1, Math.min(concurrency, candidates.length)) },
		() => worker()
	);
	await Promise.all(workers);

	return { ops, scanned, bytes, ms: Date.now() - started, aborted };
}
