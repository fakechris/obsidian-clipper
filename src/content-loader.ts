import { hasStoredHighlights } from './utils/url-utils';

// Keep the declarative content script intentionally small. The background
// checks whether this URL has saved highlights and injects the full content
// script only when they need to be rendered.
try {
	type StorageChange = { newValue?: unknown };
	type LoadResponse = { loaded?: boolean } | undefined;
	type ExtensionApi = {
		runtime: {
			sendMessage(message: unknown): Promise<unknown> | undefined;
			sendMessage(message: unknown, callback: (response: LoadResponse) => void): void;
			lastError?: { message?: string } | undefined;
		};
		storage: {
			onChanged: {
				addListener(listener: (changes: Record<string, StorageChange>, areaName: string) => void): void;
			};
		};
	};

	const hasPromiseApi = typeof browser !== 'undefined';
	const extensionApi = (hasPromiseApi ? browser : chrome) as unknown as ExtensionApi;
	// Once the full content script is loaded it tracks highlight changes itself.
	let contentScriptLoaded = false;

	const requestContentScript = () => {
		const message = {
			action: 'loadContentScriptForHighlights',
			url: window.location.href,
		};
		try {
			if (hasPromiseApi) {
				// Firefox / Safari: promise based API.
				const request = extensionApi.runtime.sendMessage(message) as Promise<LoadResponse> | undefined;
				request?.then((response) => {
					if (response?.loaded) {
						contentScriptLoaded = true;
					}
				}).catch(() => {
					// The extension may have been updated while this page was open.
				});
				return;
			}
			// Chrome: always pass a callback. A callback-less sendMessage makes
			// Chrome log "Unchecked runtime.lastError: Could not establish
			// connection. Receiving end does not exist." for every page load
			// whenever the service worker does not answer.
			extensionApi.runtime.sendMessage(message, (response) => {
				// Reading lastError marks it as handled; otherwise Chrome
				// reports it as an unchecked error in the page console.
				try { void extensionApi.runtime.lastError; } catch {}
				if (response?.loaded) {
					contentScriptLoaded = true;
				}
			});
		} catch {
			// The extension may have been updated while this page was open.
		}
	};

	requestContentScript();

	// If another tab or extension page creates the first highlight for this
	// page, wake the full content script so cross-tab updates remain live.
	extensionApi.storage.onChanged.addListener((changes, areaName) => {
		if (contentScriptLoaded || areaName !== 'local' || !changes.highlights) return;
		if (hasStoredHighlights(changes.highlights.newValue, window.location.href)) {
			requestContentScript();
		}
	});
} catch {
	// The extension may have been updated while this page was open.
}
