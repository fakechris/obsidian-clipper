import { describe, expect, it, vi, beforeEach } from 'vitest';
import browser from './browser-polyfill';
import { sendToWorker } from './worker-messaging';

describe('sendToWorker', () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it('returns the response on the first attempt', async () => {
		const sendMessage = vi.spyOn(browser.runtime, 'sendMessage').mockResolvedValue({ ok: true } as never);
		await expect(sendToWorker({ action: 'ping' })).resolves.toEqual({ ok: true });
		expect(sendMessage).toHaveBeenCalledTimes(1);
	});

	it('retries when the worker rejects with "Receiving end does not exist"', async () => {
		// This is the failure Comet produces: the message arrives before the
		// freshly started worker registered its listeners.
		const sendMessage = vi.spyOn(browser.runtime, 'sendMessage')
			.mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))
			.mockResolvedValueOnce({ ok: true } as never);

		await expect(sendToWorker({ action: 'ping' }, { delayMs: 1 })).resolves.toEqual({ ok: true });
		expect(sendMessage).toHaveBeenCalledTimes(2);
	});

	it('retries when the worker resolves with undefined', async () => {
		const sendMessage = vi.spyOn(browser.runtime, 'sendMessage')
			.mockResolvedValueOnce(undefined as never)
			.mockResolvedValueOnce({ ok: true } as never);

		await expect(sendToWorker({ action: 'ping' }, { delayMs: 1 })).resolves.toEqual({ ok: true });
		expect(sendMessage).toHaveBeenCalledTimes(2);
	});

	it('gives up after the configured number of attempts', async () => {
		const sendMessage = vi.spyOn(browser.runtime, 'sendMessage')
			.mockRejectedValue(new Error('Could not establish connection. Receiving end does not exist.'));

		await expect(sendToWorker({ action: 'ping' }, { attempts: 3, delayMs: 1 }))
			.rejects.toThrow('Could not establish connection. Receiving end does not exist.');
		expect(sendMessage).toHaveBeenCalledTimes(3);
	});

	it('passes a null response through instead of treating it as a failure', async () => {
		const sendMessage = vi.spyOn(browser.runtime, 'sendMessage').mockResolvedValue(null as never);
		await expect(sendToWorker({ action: 'ping' })).resolves.toBeNull();
		expect(sendMessage).toHaveBeenCalledTimes(1);
	});
});
