/**
 * Live content of every frame in a tab.
 *
 * Some sites render the article into a frame — an "HTML document reader"
 * widget uses `<iframe sandbox="allow-scripts" srcdoc="...">`. Such a frame
 * has an opaque origin, so nothing on the page can read it: `contentDocument`
 * throws and the `srcdoc` attribute only holds the static bootstrap HTML,
 * not what the page actually renders. Parsing that static copy gives the
 * wrong language and the wrong version of the text.
 *
 * The service worker can reach it: `scripting.executeScript({allFrames:true})`
 * injects into every frame — sandboxed ones included — and each frame
 * reports its own live DOM and its own selection.
 */

import browser from './browser-polyfill';

/** What every frame can tell us without shipping its markup around. */
export interface FrameProbe {
	frameId: number;
	isTop: boolean;
	url: string;
	lang: string;
	title: string;
	/** Length of the rendered text of the frame. */
	textLength: number;
	/** Length of the paragraph-ish text — a better "this holds the article" signal. */
	paragraphLength: number;
	/** HTML of the selection made inside the frame. */
	selectedHtml: string;
}

export interface FrameMarkup {
	frameId: number;
	html: string;
}

/**
 * Injected into every frame of the tab.
 *
 * MUST be self-contained: `executeScript({func})` serialises the function
 * source and evaluates it inside the frame, where no module scope exists.
 * No imports, no closures over outer variables — browser globals only.
 */
export function readFrameProbe(): Omit<FrameProbe, 'frameId'> {
	const probe: Omit<FrameProbe, 'frameId'> = {
		isTop: false,
		url: '',
		lang: '',
		title: '',
		textLength: 0,
		paragraphLength: 0,
		selectedHtml: '',
	};

	try {
		probe.isTop = window.top === window;
	} catch {
		// Cross-origin parent — we are not the top frame then.
		probe.isTop = false;
	}
	try {
		probe.url = location.href;
	} catch {
		// Ignore.
	}
	try {
		probe.lang = document.documentElement ? (document.documentElement.getAttribute('lang') || '') : '';
	} catch {
		// Ignore.
	}
	try {
		probe.title = document.title || '';
	} catch {
		// Ignore.
	}

	const body = document.body;
	if (!body) return probe;

	try {
		probe.textLength = (body.innerText || body.textContent || '').trim().length;
	} catch {
		// Ignore.
	}

	try {
		const nodes = document.querySelectorAll('p, li, blockquote, h1, h2, h3, h4');
		for (let i = 0; i < nodes.length; i++) {
			probe.paragraphLength += (nodes[i].textContent || '').trim().length;
		}
	} catch {
		// Ignore.
	}

	// The selection made inside this frame. The top level window cannot see
	// it, so each frame reports its own.
	try {
		const selection = document.defaultView ? document.defaultView.getSelection() : null;
		if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
			const holder = document.createElement('div');
			holder.appendChild(selection.getRangeAt(0).cloneContents());
			probe.selectedHtml = holder.innerHTML;
		}
	} catch {
		// Ignore.
	}

	return probe;
}

/**
 * Injected into a single frame to read its live body markup.
 *
 * Self-contained for the same reason as `readFrameProbe`.
 */
export function readFrameHtml(): { html: string } {
	const body = document.body;
	if (!body) return { html: '' };
	try {
		const clone = body.cloneNode(true) as HTMLElement;
		const junk = clone.querySelectorAll('script, style, noscript, template, svg, canvas, video, audio, iframe, link, meta');
		for (let i = 0; i < junk.length; i++) {
			junk[i].remove();
		}
		// A nested `srcdoc` attribute carries a full copy of the bootstrap
		// HTML — hundreds of kilobytes of noise.
		const withSrcdoc = clone.querySelectorAll('[srcdoc]');
		for (let i = 0; i < withSrcdoc.length; i++) {
			withSrcdoc[i].removeAttribute('srcdoc');
		}
		return { html: clone.innerHTML };
	} catch {
		return { html: '' };
	}
}

interface InjectionResultLike<T> {
	frameId?: number;
	result?: T | null;
}

async function executeInFrames<T>(
	tabId: number,
	target: { allFrames: true } | { frameIds: number[] },
	func: () => T
): Promise<InjectionResultLike<T>[]> {
	return await browser.scripting.executeScript({
		target: { tabId, ...target },
		func,
	}) as InjectionResultLike<T>[];
}

/**
 * Probe every frame of the tab. Cheap: no markup is shipped.
 */
export async function probeFrames(tabId: number): Promise<FrameProbe[]> {
	const results = await executeInFrames(tabId, { allFrames: true }, readFrameProbe);
	const probes: FrameProbe[] = [];
	for (const entry of results || []) {
		if (!entry || !entry.result) continue;
		probes.push({ ...entry.result, frameId: typeof entry.frameId === 'number' ? entry.frameId : 0 });
	}
	return probes;
}

/**
 * Read the live markup of the given frames.
 */
export async function readFrameContent(tabId: number, frameIds: number[]): Promise<FrameMarkup[]> {
	if (!frameIds.length) return [];
	const results = await executeInFrames(tabId, { frameIds }, readFrameHtml);
	const contents: FrameMarkup[] = [];
	for (const entry of results || []) {
		if (!entry || !entry.result) continue;
		contents.push({
			frameId: typeof entry.frameId === 'number' ? entry.frameId : 0,
			html: (entry.result as { html?: string }).html || '',
		});
	}
	return contents;
}
