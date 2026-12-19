import browser from './utils/browser-polyfill';
import * as highlighter from './utils/highlighter';
import { removeExistingHighlights } from './utils/highlighter-overlays';
import { loadSettings, generalSettings } from './utils/storage-utils';
import { getDomain } from './utils/string-utils';
import { extractContentBySelector as extractContentBySelectorShared } from './utils/shared';
import Defuddle from 'defuddle';
import { createMarkdownContent } from 'defuddle/full';
import { flattenShadowDom } from './utils/flatten-shadow-dom';
import { serializeChildren } from './utils/dom-utils';
import { saveFile } from './utils/file-utils';
import { debugLog } from './utils/debug';
import { updateSidebarWidth, addResizeHandle, cleanupResizeHandlers } from './utils/iframe-resize';
import { parseForClip } from './utils/clip-utils';
import { runSiteAdapters } from './utils/site-adapters';
import { FrameMarkup, FrameProbe } from './utils/frame-content';

declare global {
	interface Window {
		obsidianClipperGeneration?: number;
	}
}

// IIFE to scope variables and allow safe re-execution
(function() {
	// Bump the generation counter on every injection. Older listeners close
	// over their own generation value and bail out when they see a newer one,
	// so a zombie content script (runtime invalidated after extension update)
	// will silently yield to the freshly-injected instance.
	window.obsidianClipperGeneration = (window.obsidianClipperGeneration ?? 0) + 1;
	const myGeneration = window.obsidianClipperGeneration;

	debugLog('Clipper', 'Initializing content script, generation', myGeneration);

	let isHighlighterMode = false;
	const iframeId = 'obsidian-clipper-iframe';
	const containerId = 'obsidian-clipper-container';

	function removeContainer(container: HTMLElement) {
		container.classList.add('is-closing');
		updateSidebarWidth(document, null);
		cleanupResizeHandlers(document);
		container.addEventListener('animationend', () => {
			container.remove();
			highlighter.repositionHighlights();
		}, { once: true });
	}

	async function toggleIframe() {
		const existingContainer = document.getElementById(containerId);
		if (existingContainer) {
			removeContainer(existingContainer);
			return;
		}

		await ensureHighlighterCSS();

		const container = document.createElement('div');
		container.id = containerId;
		container.classList.add('is-open');

		const { clipperIframeWidth, clipperIframeHeight } = await browser.storage.local.get(['clipperIframeWidth', 'clipperIframeHeight']);
		if (clipperIframeWidth) {
			container.style.width = `${clipperIframeWidth}px`;
		}
		if (clipperIframeHeight) {
			container.style.height = `${clipperIframeHeight}px`;
		}

		const iframe = document.createElement('iframe');
		iframe.id = iframeId;
		iframe.allow = 'clipboard-write; web-share';
		iframe.src = browser.runtime.getURL('side-panel.html?context=iframe');
		container.appendChild(iframe);

		const resizeCallbacks = {
			onResize: () => highlighter.repositionHighlights(),
			onResizeEnd: () => highlighter.repositionHighlights(),
		};
		addResizeHandle(document, container, 'w', resizeCallbacks);
		addResizeHandle(document, container, 's', resizeCallbacks);
		addResizeHandle(document, container, 'sw', resizeCallbacks);

		document.body.appendChild(container);
		updateSidebarWidth(document, container);
		container.addEventListener('animationend', () => highlighter.repositionHighlights(), { once: true });
	}

	// Firefox
	browser.runtime.sendMessage({ action: "contentScriptLoaded" });

	/** A frame of the page together with its live markup. */
	interface FrameArticle {
		probe: FrameProbe;
		html: string;
	}

	interface ContentResponse {
		content: string;
		selectedHtml: string;
		extractedContent: { [key: string]: string };
		schemaOrgData: any;
		fullHtml: string;
		highlights: string[];
		title: string;
		description: string;
		domain: string;
		favicon: string;
		image: string;
		parseTime: number;
		published: string;
		author: string;
		site: string;
		wordCount: number;
		language: string;
		metaTags: { name?: string | null; property?: string | null; content: string | null }[];
	}

	let initializationPromise: Promise<void> = Promise.resolve();

	/**
	 * The readable text of a document.
	 */
	function textLength(doc: Document): number {
		try {
			const body = doc.body;
			if (!body) return 0;
			// innerText needs a rendered document; textContent works for the
			// detached documents we parse ourselves.
			return Math.max(
				(body.innerText || '').trim().length,
				(body.textContent || '').trim().length
			);
		} catch {
			return 0;
		}
	}

	/**
	 * The live content of the frames of the page.
	 *
	 * The article can live inside a frame — an "HTML document reader" widget
	 * renders the post into a sandboxed `srcdoc` iframe and leaves the top
	 * level document with just a title. A sandboxed frame has an opaque
	 * origin, so the page cannot read it: `contentDocument` throws and the
	 * `srcdoc` attribute only holds the static bootstrap HTML — the wrong
	 * language, the wrong version of the text. The service worker can reach
	 * it, so it injects into every frame and each frame reports its own
	 * live DOM and its own selection.
	 */
	async function fetchFrameProbes(): Promise<FrameProbe[]> {
		try {
			const response = await Promise.race([
				browser.runtime.sendMessage({ action: 'clip:getFrameContent' }),
				new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
			]) as { ok?: boolean; probes?: FrameProbe[] } | null;
			if (!response || !response.ok) return [];
			return response.probes || [];
		} catch (error) {
			debugLog('Clipper', 'Frame probe unavailable:', error);
			return [];
		}
	}

	async function fetchFrameMarkup(frameIds: number[]): Promise<FrameMarkup[]> {
		if (!frameIds.length) return [];
		try {
			const response = await Promise.race([
				browser.runtime.sendMessage({ action: 'clip:getFrameContent', frameIds }),
				new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
			]) as { ok?: boolean; markup?: FrameMarkup[] } | null;
			if (!response || !response.ok) return [];
			return response.markup || [];
		} catch (error) {
			debugLog('Clipper', 'Frame markup unavailable:', error);
			return [];
		}
	}

	/**
	 * The head of the page, without the parts that only weigh it down.
	 *
	 * A frame carries the article but none of the metadata, so the head of
	 * the outer page is grafted onto it — that is where the publication
	 * date, the author and the site name live.
	 */
	function sanitizedHeadHtml(): string {
		try {
			const head = document.head;
			if (!head) return '';
			const clone = head.cloneNode(true) as HTMLElement;
			clone.querySelectorAll('script, style, link').forEach(el => el.remove());
			return clone.innerHTML;
		} catch {
			return '';
		}
	}

	function escapeAttributeValue(value: string): string {
		return value
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;');
	}

	/**
	 * A document holding the live content of a frame.
	 */
	function buildFrameDocument(probe: FrameProbe | undefined, html: string): Document | null {
		if (!html) return null;
		try {
			const lang = probe?.lang || document.documentElement?.getAttribute('lang') || '';
			const parsed = new DOMParser().parseFromString(
				`<!DOCTYPE html><html lang="${escapeAttributeValue(lang)}"><head>${sanitizedHeadHtml()}</head><body>${html}</body></html>`,
				'text/html'
			);
			return parsed && parsed.body ? parsed : null;
		} catch {
			return null;
		}
	}

	/**
	 * How much paragraph text a document holds.
	 */
	function articleScore(doc: Document): number {
		try {
			let length = 0;
			doc.querySelectorAll('p, li, blockquote, h1, h2, h3').forEach((el) => {
				length += (el.textContent || '').trim().length;
			});
			return length;
		} catch {
			return 0;
		}
	}

	/**
	 * The documents to try, richest article first.
	 *
	 * Paragraph text is the signal, not raw text length: a sidebar or an
	 * embedded player can hold a lot of text without holding the article.
	 */
	function extractionCandidates(frames: FrameArticle[]): Document[] {
		const all: Document[] = [document];
		for (const frame of frames) {
			const doc = buildFrameDocument(frame.probe, frame.html);
			if (doc) all.push(doc);
		}
		// Richest paragraph text first — the parse below stops at the first
		// document that yields a real article.
		return all.sort((a, b) => articleScore(b) - articleScore(a));
	}

	/**
	 * The selected text. A selection made inside a frame is invisible to the
	 * top level window, so the frames report their own selection.
	 */
	function collectSelection(probes: FrameProbe[]): string {
		const selection = window.getSelection();
		if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
			const range = selection.getRangeAt(0);
			const clonedSelection = range.cloneContents();
			const div = document.createElement('div');
			div.appendChild(clonedSelection);
			const html = serializeChildren(div);
			if (html) return html;
		}
		for (const probe of probes) {
			if (probe.isTop) continue;
			if (probe.selectedHtml) return probe.selectedHtml;
		}
		return '';
	}

	browser.runtime.onMessage.addListener((request: any, sender, sendResponse) => {
		// If a newer generation of this content script has been injected,
		// yield to it rather than responding from a potentially stale context.
		if (window.obsidianClipperGeneration !== myGeneration) {
			return;
		}

		if (request.action === "ping") {
			initializationPromise.then(() => sendResponse({}));
			return true;
		}

		if (request.action === "toggle-iframe") {
			toggleIframe().then(() => {
				sendResponse({ success: true });
			});
			return true;
		}

		if (request.action === "close-iframe") {
			const existingContainer = document.getElementById(containerId);
			if (existingContainer) {
				removeContainer(existingContainer);
			}
			return;
		}

		if (request.action === "copy-text-to-clipboard") {
			const textArea = document.createElement("textarea");
			textArea.value = request.text;
			document.body.appendChild(textArea);
			textArea.select();
			try {
				document.execCommand('copy');
				sendResponse({success: true});
			} catch (err) {
				sendResponse({success: false});
			}
			document.body.removeChild(textArea);
			return true;
		}

		if (request.action === "copyMarkdownToClipboard") {
			flattenShadowDom(document).then(() => {
				try {
					const defuddled = parseForClip(document);

					// Convert HTML content to markdown
					const markdown = createMarkdownContent(defuddled.content, document.URL);

					// Copy to clipboard
					const textArea = document.createElement("textarea");
					textArea.value = markdown;
					document.body.appendChild(textArea);
					textArea.select();
					document.execCommand('copy');
					document.body.removeChild(textArea);

					sendResponse({ success: true });
				} catch (err) {
					console.error('Failed to copy markdown to clipboard:', err);
					sendResponse({ success: false, error: (err as Error).message });
				}
			});
			return true;
		}

		if (request.action === "saveMarkdownToFile") {
			flattenShadowDom(document).then(async () => {
				try {
					const defuddled = parseForClip(document);
					const markdown = createMarkdownContent(defuddled.content, document.URL);
					const title = defuddled.title || document.title || 'Untitled';
					const fileName = title.replace(/[/\\?%*:|"<>]/g, '-');
					await saveFile({
						content: markdown,
						fileName,
						mimeType: 'text/markdown',
					});
					sendResponse({ success: true });
				} catch (err) {
					console.error('Failed to save markdown file:', err);
					sendResponse({ success: false, error: (err as Error).message });
				}
			});
			return true;
		}

		if (request.action === "getPageContent") {
			// The whole handler is bounded: the clip must always get an
			// answer, even if one of the steps below misbehaves. The timer
			// guards the *entire* handler — a promise race around the first
			// step only is not enough, because everything after it runs
			// unmonitored and a stuck parse would leave the popup waiting.
			let responded = false;
			const respond = (payload: ContentResponse | { success: boolean; error: string }) => {
				if (responded) return;
				responded = true;
				clearTimeout(overallTimer);
				sendResponse(payload);
			};
			const overallTimer = setTimeout(
				() => respond({ success: false, error: 'getPageContent timeout' }),
				12000
			);

			// Flatten shadow DOM before extraction (async, needs main world)
			const flattenTimeout = new Promise<void>(resolve => setTimeout(resolve, 3000));
			Promise.race([flattenShadowDom(document), flattenTimeout]).then(async () => {
				// The real article can live inside a frame (an "HTML document
				// reader" widget renders the post into a sandboxed iframe and
				// leaves the top level document with just a title). The frames
				// are read live through the service worker — parsing the
				// `srcdoc` attribute would only give the static bootstrap.
				const probes = await fetchFrameProbes();
				const selectedHtml = collectSelection(probes);

				const frames: FrameArticle[] = [];
				const topScore = articleScore(document);
				const ranked = probes
					.filter((probe) => !probe.isTop && probe.textLength >= 200)
					.sort((a, b) => b.paragraphLength - a.paragraphLength)
					.slice(0, 2);
				// The article normally lives in the top level document — a
				// frame is only worth its markup when it holds clearly more
				// paragraph text than the page itself.
				if (ranked.length && (topScore <= 1000 || ranked[0].paragraphLength > topScore)) {
					const markup = await fetchFrameMarkup(ranked.map((probe) => probe.frameId));
					for (const entry of markup) {
						const probe = ranked.find((candidate) => candidate.frameId === entry.frameId);
						if (!probe) continue;
						frames.push({ probe, html: entry.html });
					}
				}

				// Defuddle only sees the document it is given, so the candidates
				// are tried richest text first.
				const candidates = extractionCandidates(frames);

				// Use parseAsync to ensure async variables like {{transcript}} are available.
				// If it hangs (e.g. another extension has corrupted fetch), fall back to sync parse.
				const parseDocument = async (doc: Document) => {
					const defuddle = new Defuddle(doc, { url: document.URL });
					const parseTimeout = new Promise<never>((_, reject) =>
						setTimeout(() => reject(new Error('parseAsync timeout')), 8000)
					);
					return Promise.race([defuddle.parseAsync(), parseTimeout])
						.catch(() => defuddle.parse());
				};

				let defuddled: any = null;
				for (const candidate of candidates) {
					try {
						const result = await parseDocument(candidate);
						if (result && (!defuddled || (result.content?.length || 0) > (defuddled.content?.length || 0))) {
							defuddled = result;
						}
						// Good enough — do not spend the budget on the others.
						if ((defuddled?.content?.length || 0) > 200) break;
					} catch (error) {
						console.warn('[Obsidian Clipper] extraction failed for a candidate document:', error);
					}
				}
				if (!defuddled) {
					defuddled = await parseDocument(document);
				}

				// Site-specific enrichment (e.g. Twitter author follower stats).
				// Runs alongside Defuddle instead of after it: the two are
				// independent, so the clip waits for the slower one only.
				const adapterPromise = runSiteAdapters(document.URL, document)
					.catch(() => ({}) as Record<string, string>);

				const adapterData = await adapterPromise;
				const extractedContent: { [key: string]: string } = {
					...defuddled.variables,
					...adapterData,
				};

				// Create a new DOMParser
				const parser = new DOMParser();
				// Parse the document's HTML
				const doc = parser.parseFromString(document.documentElement.outerHTML, 'text/html');

				// Remove all script and style elements
				doc.querySelectorAll('script, style').forEach(el => el.remove());

				// Remove style attributes from all elements
				doc.querySelectorAll('*').forEach(el => el.removeAttribute('style'));

				// Convert all relative URLs to absolute
				doc.querySelectorAll('[src], [href]').forEach(element => {
					['src', 'href', 'srcset'].forEach(attr => {
						const value = element.getAttribute(attr);
						if (!value) return;

						if (attr === 'srcset') {
							const newSrcset = value.split(',').map(src => {
								const [url, size] = src.trim().split(' ');
								try {
									const absoluteUrl = new URL(url, document.baseURI).href;
									return `${absoluteUrl}${size ? ' ' + size : ''}`;
								} catch (e) {
									return src;
								}
							}).join(', ');
							element.setAttribute(attr, newSrcset);
						} else if (!value.startsWith('http') && !value.startsWith('data:') && !value.startsWith('#') && !value.startsWith('//')) {
							try {
								const absoluteUrl = new URL(value, document.baseURI).href;
								element.setAttribute(attr, absoluteUrl);
							} catch (e) {
								console.warn(`Failed to process ${attr} URL:`, value);
							}
						}
					});
				});

				// Get the modified HTML without scripts, styles, and style attributes
				const cleanedHtml = doc.documentElement.outerHTML;

				const response: ContentResponse = {
					author: defuddled.author,
					content: defuddled.content,
					description: defuddled.description,
					domain: getDomain(document.URL),
					extractedContent: extractedContent,
					favicon: defuddled.favicon,
					fullHtml: cleanedHtml,
					highlights: highlighter.getHighlights(),
					image: defuddled.image,
					language: defuddled.language || '',
					parseTime: defuddled.parseTime,
					published: defuddled.published,
					schemaOrgData: defuddled.schemaOrgData,
					selectedHtml: selectedHtml,
					site: defuddled.site || new URL(document.URL).hostname.replace(/^www\./, ''),
					title: defuddled.title || document.title,
					wordCount: defuddled.wordCount,
					metaTags: defuddled.metaTags || []
				};
				if (defuddled.title) {
					highlighter.setPageTitle(defuddled.title);
				}
				highlighter.updatePageDomainSettings({ site: defuddled.site, favicon: defuddled.favicon });
				respond(response);
			}).catch((error: unknown) => {
				console.error('[Obsidian Clipper] getPageContent error:', error);
				respond({ success: false, error: error instanceof Error ? error.message : String(error) });
			});
			return true;
		} else if (request.action === "extractContent") {
			const content = extractContentBySelector(request.selector, request.attribute, request.extractHtml);
			sendResponse({ content: content });
		} else if (request.action === "paintHighlights") {
			ensureHighlighterCSS().then(() => highlighter.loadHighlights()).then(() => {
				if (generalSettings.alwaysShowHighlights) {
					highlighter.applyHighlights();
				}
				sendResponse({ success: true });
			});
			return true;
		} else if (request.action === "setHighlighterMode") {
			isHighlighterMode = request.isActive;
			ensureHighlighterCSS();
			highlighter.toggleHighlighterMenu(isHighlighterMode);
			updateHasHighlights();
			sendResponse({ success: true });
			return true;
		} else if (request.action === "getHighlighterMode") {
			browser.runtime.sendMessage({ action: "getHighlighterMode" }).then(sendResponse);
			return true;
		} else if (request.action === "toggleHighlighter") {
			ensureHighlighterCSS();
			highlighter.toggleHighlighterMenu(request.isActive);
			updateHasHighlights();
			sendResponse({ success: true });
		} else if (request.action === "highlightSelection") {
			ensureHighlighterCSS();
			highlighter.toggleHighlighterMenu(request.isActive);
			const selection = window.getSelection();
			if (selection && !selection.isCollapsed) {
				highlighter.handleTextSelection(selection);
			}
			updateHasHighlights();
			sendResponse({ success: true });
		} else if (request.action === "highlightElement") {
			ensureHighlighterCSS();
			highlighter.toggleHighlighterMenu(request.isActive);
			if (request.targetElementInfo) {
				const { mediaType, srcUrl, pageUrl } = request.targetElementInfo;
				
				let elementToHighlight: Element | null = null;

				// Function to compare URLs, handling both absolute and relative paths
				const urlMatches = (elementSrc: string, targetSrc: string) => {
					const elementUrl = new URL(elementSrc, pageUrl);
					const targetUrl = new URL(targetSrc, pageUrl);
					return elementUrl.href === targetUrl.href;
				};

				// Try to find the element using the src attribute
				elementToHighlight = document.querySelector(`${mediaType}[src="${srcUrl}"]`);

				// If not found, try with relative URL
				if (!elementToHighlight) {
					const relativeSrc = new URL(srcUrl).pathname;
					elementToHighlight = document.querySelector(`${mediaType}[src="${relativeSrc}"]`);
				}

				// If still not found, iterate through all elements of the media type
				if (!elementToHighlight) {
					const elements = Array.from(document.getElementsByTagName(mediaType));
					for (const el of elements) {
						if (el instanceof HTMLImageElement || el instanceof HTMLVideoElement || el instanceof HTMLAudioElement) {
							if (urlMatches(el.src, srcUrl)) {
								elementToHighlight = el;
								break;
							}
						}
					}
				}

				if (elementToHighlight) {
					highlighter.highlightElement(elementToHighlight);
				} else {
					console.warn('Could not find element to highlight. Info:', request.targetElementInfo);
				}
			}
			updateHasHighlights();
			sendResponse({ success: true });
		} else if (request.action === "clearHighlights") {
			highlighter.clearHighlights();
			updateHasHighlights();
			sendResponse({ success: true });
		} else if (request.action === "getHighlighterState") {
			browser.runtime.sendMessage({ action: "getHighlighterMode" })
				.then(response => {
					sendResponse(response);
				})
				.catch(error => {
					console.error("Error getting highlighter mode:", error);
					sendResponse({ isActive: false });
				});
			return true;
		} else if (request.action === "getReaderModeState") {
			sendResponse({ isActive: document.documentElement.classList.contains('obsidian-reader-active') });
			return true;
		}
		return true;
	});

	function extractContentBySelector(selector: string, attribute?: string, extractHtml: boolean = false): string | string[] {
		return extractContentBySelectorShared(document, selector, attribute, extractHtml);
	}

	function updateHasHighlights() {
		const hasHighlights = highlighter.getHighlights().length > 0;
		browser.runtime.sendMessage({ action: "updateHasHighlights", hasHighlights });
	}

	let highlighterCSSPromise: Promise<void> | null = null;
	function ensureHighlighterCSS(): Promise<void> {
		if (!highlighterCSSPromise) {
			highlighterCSSPromise = new Promise<void>((resolve) => {
				const link = document.createElement('link');
				link.rel = 'stylesheet';
				link.href = browser.runtime.getURL('highlighter.css');
				link.onload = () => resolve();
				link.onerror = () => resolve();
				(document.head || document.documentElement).appendChild(link);
			});
		}
		return highlighterCSSPromise;
	}

	async function initializeHighlighter() {
		await loadSettings();

		if (generalSettings.alwaysShowHighlights) {
			const result = await browser.storage.local.get('highlights');
			const allHighlights = (result.highlights || {}) as Record<string, unknown>;
			if (allHighlights[window.location.href]) {
				await ensureHighlighterCSS();
			}
		}

		await highlighter.loadHighlights();
		highlighter.setPageTitle(document.title);
		updateHasHighlights();
	}

	// A ping should only report ready after settings and saved highlights have
	// finished loading. This keeps the first lazy-loaded action from racing
	// content-script initialization.
	initializationPromise = initializeHighlighter().catch((error) => {
		console.error('[Obsidian Clipper] Failed to initialize highlighter:', error);
	});

	// Expose highlighter API on window so reader-script.js (a separate
	// webpack bundle injected when reader mode activates) can delegate
	// all state operations to this single module instance. Without this,
	// both bundles own a copy of highlighter.ts with independent mutable
	// state — the bridge ensures one source of truth per tab.
	window.__obsidianHighlighter = {
		toggleHighlighterMenu: highlighter.toggleHighlighterMenu,
		handleTextSelection: highlighter.handleTextSelection,
		highlightElement: highlighter.highlightElement,
		applyHighlights: highlighter.applyHighlights,
		loadHighlights: highlighter.loadHighlights,
		invalidateHighlightCache: highlighter.invalidateHighlightCache,
		repositionHighlights: highlighter.repositionHighlights,
		getHighlights: highlighter.getHighlights,
		setPageUrl: highlighter.setPageUrl,
		setPageTitle: highlighter.setPageTitle,
		updatePageDomainSettings: highlighter.updatePageDomainSettings,
		clearHighlights: highlighter.clearHighlights,
		saveHighlights: highlighter.saveHighlights,
		updateHighlighterMenu: highlighter.updateHighlighterMenu,
		removeExistingHighlights,
		ensureHighlighterCSS: () => { ensureHighlighterCSS(); },
	} satisfies highlighter.HighlighterAPI;

	// Call updateHasHighlights when the page loads
	window.addEventListener('load', updateHasHighlights);

	// Deactivate highlighter mode on unload
	function handlePageUnload() {
		if (isHighlighterMode) {
			highlighter.toggleHighlighterMenu(false);
			browser.runtime.sendMessage({ action: "highlighterModeChanged", isActive: false });
			browser.storage.local.set({ isHighlighterMode: false });
		}
	}

	window.addEventListener('beforeunload', handlePageUnload);

	// Listen for custom events from the reader script
	document.addEventListener('obsidian-reader-init', async () => {
		// Find the highlighter button
		const button = document.querySelector('[data-action="toggle-highlighter"]');
		if (button) {
			// Handle highlighter button clicks
			button.addEventListener('click', async (e) => {
				try {
					// First try to get the tab ID from the background script
					const response = await browser.runtime.sendMessage({ action: "ensureContentScriptLoaded" });
					
					let tabId: number | undefined;
					if (response && typeof response === 'object') {
						tabId = (response as { tabId: number }).tabId;
					}

					// If we didn't get a tab ID, try to get it from the background script
					if (!tabId) {
						try {
							const response = await browser.runtime.sendMessage({ action: "getActiveTab" }) as { tabId?: number; error?: string };
							if (response && !response.error && response.tabId) {
								tabId = response.tabId;
							}
						} catch (error) {
							console.error('[Content] Failed to get tab ID from background script:', error);
						}
					}

					if (tabId) {
						await browser.runtime.sendMessage({ action: "toggleHighlighterMode", tabId });
					} else {
						console.error('[Content]','Could not determine tab ID');
					}
				} catch (error) {
					console.error('[Content]','Error in toggle flow:', error);
				}
			});
		}
	});

})();
