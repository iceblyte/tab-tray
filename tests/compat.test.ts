import { describe, expect, it } from 'vitest';
import { decidePinnedProbe } from '../src/workspace/compat';

/**
 * The decision table is the part that can be wrong in a way users notice:
 * concluding "unsupported" too early greys the switch out for everyone.
 */
describe('decidePinnedProbe', () => {
	it('waits while nothing is pinned', () => {
		expect(decidePinnedProbe(0, 0, 0).status).toBe('pending');
	});

	it('waits when the pinned header has not rendered yet', () => {
		// A deferred tab or a collapsed split: the leaf is pinned, but there is
		// no header to look at, which is not evidence of a broken build.
		expect(decidePinnedProbe(2, 0, 0).status).toBe('pending');
	});

	it('reports unsupported when pinned headers exist without an indicator', () => {
		const probe = decidePinnedProbe(1, 1, 0);

		expect(probe.status).toBe('unsupported');
		if (probe.status === 'unsupported') {
			expect(probe.reason).toContain('mod-pinned');
		}
	});

	it('passes as soon as one pinned header shows the indicator', () => {
		expect(decidePinnedProbe(3, 3, 1).status).toBe('ok');
	});

	it('does not require every pinned header to be painted', () => {
		// One header is enough: the others may belong to a window that is
		// currently hidden, and that says nothing about the selector.
		expect(decidePinnedProbe(5, 1, 1).status).toBe('ok');
	});
});
