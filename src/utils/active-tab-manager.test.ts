import { describe, test, expect, vi } from 'vitest';
import { isValidUrl, isBlankPage, isRestrictedUrl, isValidTabId, resolveActiveTab } from './active-tab-manager';

describe('isValidTabId', () => {
	test('accepts zero and positive integer tab IDs', () => {
		expect(isValidTabId(0)).toBe(true);
		expect(isValidTabId(42)).toBe(true);
	});

	test('rejects missing, negative, and non-integer tab IDs', () => {
		expect(isValidTabId(undefined)).toBe(false);
		expect(isValidTabId(-1)).toBe(false);
		expect(isValidTabId(1.5)).toBe(false);
		expect(isValidTabId(Number.NaN)).toBe(false);
	});
});

describe('resolveActiveTab', () => {
	test('uses the active tab in the current window', async () => {
		const queryTabs = vi.fn(async (queryInfo: { active: boolean; currentWindow?: boolean }) =>
			queryInfo.currentWindow
				? [{ id: 0, url: 'https://example.com/' }]
				: [{ id: 7, url: 'https://other.example/' }]
		);

		await expect(resolveActiveTab(queryTabs)).resolves.toEqual({ id: 0, url: 'https://example.com/' });
		expect(queryTabs).toHaveBeenCalledTimes(1);
	});

	test('falls back to a normal active tab when the current window has none', async () => {
		const queryTabs = vi.fn(async (queryInfo: { active: boolean; currentWindow?: boolean }) =>
			queryInfo.currentWindow
				? []
				: [
					{ id: 1, url: 'chrome-extension://example/popup.html' },
					{ id: 2, url: 'https://example.com/' },
				]
		);

		await expect(resolveActiveTab(queryTabs)).resolves.toEqual({ id: 2, url: 'https://example.com/' });
	});

	test('rejects sentinel IDs during fallback', async () => {
		const queryTabs = vi.fn(async (queryInfo: { active: boolean; currentWindow?: boolean }) =>
			queryInfo.currentWindow
				? [{ id: -1, url: 'https://example.com/' }]
				: [{ id: -1, url: 'https://example.com/' }]
		);

		await expect(resolveActiveTab(queryTabs)).resolves.toBeUndefined();
	});
});

describe('isValidUrl', () => {
	test('returns true for http URLs', () => {
		expect(isValidUrl('http://example.com')).toBe(true);
	});

	test('returns true for https URLs', () => {
		expect(isValidUrl('https://example.com')).toBe(true);
	});

	test('returns true for file URLs', () => {
		expect(isValidUrl('file:///path/to/file.html')).toBe(true);
	});

	test('returns false for about: URLs', () => {
		expect(isValidUrl('about:blank')).toBe(false);
	});

	test('returns false for chrome: URLs', () => {
		expect(isValidUrl('chrome://extensions')).toBe(false);
	});
});

describe('isBlankPage', () => {
	test('returns true for about:blank', () => {
		expect(isBlankPage('about:blank')).toBe(true);
	});

	test('returns true for chrome://newtab/', () => {
		expect(isBlankPage('chrome://newtab/')).toBe(true);
	});

	test('returns true for edge://newtab/', () => {
		expect(isBlankPage('edge://newtab/')).toBe(true);
	});

	test('returns false for regular URLs', () => {
		expect(isBlankPage('https://example.com')).toBe(false);
	});
});

describe('isRestrictedUrl', () => {
	// Firefox addon store
	test('returns true for addons.mozilla.org', () => {
		expect(isRestrictedUrl('https://addons.mozilla.org')).toBe(true);
		expect(isRestrictedUrl('https://addons.mozilla.org/en-US/firefox/addon/some-addon/')).toBe(true);
	});

	// Chrome Web Store
	test('returns true for Chrome Web Store URLs', () => {
		expect(isRestrictedUrl('https://chrome.google.com/webstore')).toBe(true);
		expect(isRestrictedUrl('https://chrome.google.com/webstore/detail/some-extension/abc123')).toBe(true);
		expect(isRestrictedUrl('https://chromewebstore.google.com')).toBe(true);
		expect(isRestrictedUrl('https://chromewebstore.google.com/detail/some-extension/abc123')).toBe(true);
	});

	// Edge Add-ons
	test('returns true for Edge Add-ons URLs', () => {
		expect(isRestrictedUrl('https://microsoftedge.microsoft.com/addons')).toBe(true);
		expect(isRestrictedUrl('https://microsoftedge.microsoft.com/addons/detail/some-extension/abc123')).toBe(true);
	});

	// Non-restricted URLs
	test('returns false for regular URLs', () => {
		expect(isRestrictedUrl('https://example.com')).toBe(false);
		expect(isRestrictedUrl('https://google.com')).toBe(false);
		expect(isRestrictedUrl('https://mozilla.org')).toBe(false);
	});

	// Edge cases
	test('returns false for similar but non-restricted URLs', () => {
		// chrome.google.com but not /webstore
		expect(isRestrictedUrl('https://chrome.google.com/intl/en/chrome/')).toBe(false);
		// microsoftedge.microsoft.com but not /addons
		expect(isRestrictedUrl('https://microsoftedge.microsoft.com/')).toBe(false);
	});

	test('handles invalid URLs gracefully', () => {
		expect(isRestrictedUrl('')).toBe(false);
		expect(isRestrictedUrl('not-a-url')).toBe(false);
	});
});
