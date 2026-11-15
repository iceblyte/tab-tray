import { beforeEach, describe, expect, it } from 'vitest';
import { clearLogs, logLine, recentLogs } from '../src/core/log-buffer';

beforeEach(() => {
	clearLogs();
});

describe('logLine', () => {
	it('keeps the message and its arguments on one line', () => {
		logLine('[tab-tray] probe failed', { reason: 'x' });

		expect(recentLogs()).toEqual(['[tab-tray] probe failed {"reason":"x"}']);
	});

	it('formats errors by name and message', () => {
		logLine('boom', new Error('nope'));

		expect(recentLogs()[0]).toBe('boom Error: nope');
	});

	it('survives a value that cannot be serialised', () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;

		logLine('circular', circular);

		expect(recentLogs()[0]).toContain('circular');
	});

	it('ignores an empty message', () => {
		logLine('   ');

		expect(recentLogs()).toEqual([]);
	});
});

describe('recentLogs', () => {
	it('returns the newest lines up to the requested count', () => {
		for (let i = 0; i < 5; i += 1) logLine(`line ${i}`);

		expect(recentLogs(2)).toEqual(['line 3', 'line 4']);
	});

	it('caps the buffer so a long session cannot grow without bound', () => {
		for (let i = 0; i < 250; i += 1) logLine(`line ${i}`);

		expect(recentLogs(1000)).toHaveLength(200);
		expect(recentLogs(1)).toEqual(['line 249']);
	});

	it('returns nothing for a non-positive count', () => {
		logLine('one');

		expect(recentLogs(0)).toEqual([]);
	});
});
