import { describe, expect, it, vi } from 'vitest';
import { makeSafeResponder } from './safe-respond';

describe('makeSafeResponder', () => {
	it('passes the response through', () => {
		const sendResponse = vi.fn();
		makeSafeResponder(sendResponse)({ ok: true });
		expect(sendResponse).toHaveBeenCalledWith({ ok: true });
	});

	it('swallows the error thrown when the channel is already closed', () => {
		// Chrome throws exactly this when the popup closed before we answered.
		const sendResponse = vi.fn(() => {
			throw new Error('This function should be called during a message.');
		});
		expect(() => makeSafeResponder(sendResponse)({ ok: true })).not.toThrow();
	});
});
