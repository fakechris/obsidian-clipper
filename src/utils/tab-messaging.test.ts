import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	runtimeSendMessage: vi.fn(),
	tabsSendMessage: vi.fn(),
	scriptingExecuteScript: vi.fn(),
	tabsExecuteScript: vi.fn(),
}));

vi.mock('./browser-polyfill', () => ({
	default: {
		runtime: { sendMessage: mocks.runtimeSendMessage },
		tabs: {
			sendMessage: mocks.tabsSendMessage,
			executeScript: mocks.tabsExecuteScript,
		},
		scripting: { executeScript: mocks.scriptingExecuteScript },
	},
}));

import { sendMessageToTab } from './tab-messaging';

describe('sendMessageToTab', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	test('uses the background worker when it is available', async () => {
		mocks.runtimeSendMessage.mockResolvedValue({ content: 'from background' });

		await expect(sendMessageToTab(7, { action: 'getPageContent' })).resolves.toEqual({ content: 'from background' });
		expect(mocks.tabsSendMessage).not.toHaveBeenCalled();
		expect(mocks.scriptingExecuteScript).not.toHaveBeenCalled();
	});

	test('falls back to direct tab messaging when the worker cannot be reached', async () => {
		mocks.runtimeSendMessage.mockRejectedValue(new Error('Receiving end does not exist'));
		mocks.tabsSendMessage.mockResolvedValue({ content: 'from tab' });

		await expect(sendMessageToTab(7, { action: 'getPageContent' })).resolves.toEqual({ content: 'from tab' });
		expect(mocks.scriptingExecuteScript).not.toHaveBeenCalled();
	});

	test('injects the content script and retries when no receiver is loaded', async () => {
		mocks.runtimeSendMessage.mockRejectedValue(new Error('Receiving end does not exist'));
		mocks.tabsSendMessage
			.mockRejectedValueOnce(new Error('Receiving end does not exist'))
			.mockResolvedValueOnce({ content: 'after injection' });
		mocks.scriptingExecuteScript.mockResolvedValue([]);

		await expect(sendMessageToTab(7, { action: 'getPageContent' })).resolves.toEqual({ content: 'after injection' });
		expect(mocks.scriptingExecuteScript).toHaveBeenCalledWith({
			target: { tabId: 7 },
			files: ['content.js'],
		});
	});

	test('falls back to the tab when the worker answers with nothing', async () => {
		// A terminated MV3 worker makes the polyfill resolve with undefined
		// instead of rejecting. That must not be treated as a success.
		mocks.runtimeSendMessage.mockResolvedValue(undefined);
		mocks.tabsSendMessage.mockResolvedValue({ content: 'direct' });

		await expect(sendMessageToTab(7, { action: 'getPageContent' })).resolves.toEqual({ content: 'direct' });
		expect(mocks.tabsSendMessage).toHaveBeenCalled();
	});

	test('fails when neither the worker nor the tab answers', async () => {
		mocks.runtimeSendMessage.mockResolvedValue(undefined);
		mocks.tabsSendMessage.mockResolvedValue(undefined);
		mocks.scriptingExecuteScript.mockResolvedValue([]);

		await expect(sendMessageToTab(7, { action: 'getPageContent' })).rejects.toThrow();
	});
});
