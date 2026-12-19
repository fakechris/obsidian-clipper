// @vitest-environment jsdom
import { describe, test, expect, vi, beforeEach } from 'vitest';

const executeScript = vi.fn();

vi.mock('./browser-polyfill', () => ({
	default: {
		scripting: {
			executeScript: (...args: any[]) => executeScript(...args),
		},
	},
}));

import { readFrameProbe, readFrameHtml, probeFrames, readFrameContent } from './frame-content';

/**
 * `executeScript({func})` serialises the function and evaluates it inside
 * the frame, where the module scope does not exist. Re-creating it the same
 * way here reproduces that environment.
 */
function reconstruct<T>(fn: () => T): () => T {
	return new Function(`return (${fn.toString()})`)() as () => T;
}

describe('frame probes', () => {
	beforeEach(() => {
		executeScript.mockReset();
		document.body.innerHTML = '';
	});

	test('the injected probe survives being detached from the module scope', () => {
		const probe = reconstruct(readFrameProbe)();
		expect(typeof probe.textLength).toBe('number');
		expect(typeof probe.paragraphLength).toBe('number');
		expect(probe.isTop).toBe(true);
	});

	test('the injected markup reader survives being detached from the module scope', () => {
		document.body.innerHTML = '<p>hello</p>';
		const result = reconstruct(readFrameHtml)();
		expect(result.html).toContain('hello');
	});

	test('the probe reports the text and the paragraph length of the frame', () => {
		document.documentElement.setAttribute('lang', 'en');
		document.body.innerHTML = '<h1>Title</h1><p>First paragraph.</p><p>Second paragraph.</p>';
		const probe = readFrameProbe();
		expect(probe.lang).toBe('en');
		expect(probe.paragraphLength).toBeGreaterThan(20);
		expect(probe.textLength).toBeGreaterThan(20);
	});

	test('the probe reports a selection made inside the frame', () => {
		document.body.innerHTML = '<p id="p">Selected text</p>';
		const paragraph = document.getElementById('p')!;
		const range = document.createRange();
		range.selectNodeContents(paragraph);
		const selection = window.getSelection()!;
		selection.removeAllRanges();
		selection.addRange(range);

		const probe = readFrameProbe();
		expect(probe.selectedHtml).toContain('Selected text');
	});

	test('the markup reader drops the parts that only weigh the frame down', () => {
		document.body.innerHTML = [
			'<p>Keep me</p>',
			'<script>alert(1)</script>',
			'<style>.a{}</style>',
			'<noscript>no</noscript>',
			'<iframe srcdoc="<html><body>bootstrap</body></html>"></iframe>',
		].join('');
		const { html } = readFrameHtml();
		expect(html).toContain('Keep me');
		expect(html).not.toContain('alert(1)');
		expect(html).not.toContain('.a{}');
		expect(html).not.toContain('bootstrap');
	});
});

describe('collecting frames', () => {
	beforeEach(() => {
		executeScript.mockReset();
	});

	test('probing reaches every frame', async () => {
		executeScript.mockResolvedValue([
			{ frameId: 0, result: { isTop: true, url: 'https://x.test/', lang: 'en', title: 'X', textLength: 10, paragraphLength: 5, selectedHtml: '' } },
			{ frameId: 7, result: { isTop: false, url: 'about:srcdoc', lang: 'en', title: '', textLength: 900, paragraphLength: 800, selectedHtml: '<p>hi</p>' } },
		]);

		const probes = await probeFrames(42);
		expect(executeScript).toHaveBeenCalledWith({
			target: { tabId: 42, allFrames: true },
			func: readFrameProbe,
		});
		expect(probes).toHaveLength(2);
		expect(probes[1].frameId).toBe(7);
		expect(probes[1].selectedHtml).toBe('<p>hi</p>');
	});

	test('reading the markup targets the given frames only', async () => {
		executeScript.mockResolvedValue([{ frameId: 7, result: { html: '<p>body</p>' } }]);

		const contents = await readFrameContent(42, [7]);
		expect(executeScript).toHaveBeenCalledWith({
			target: { tabId: 42, frameIds: [7] },
			func: readFrameHtml,
		});
		expect(contents).toEqual([{ frameId: 7, html: '<p>body</p>' }]);
	});

	test('no frame means no injection', async () => {
		expect(await readFrameContent(42, [])).toEqual([]);
		expect(executeScript).not.toHaveBeenCalled();
	});
});
