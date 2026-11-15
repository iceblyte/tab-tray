import type { EventRef } from 'obsidian';
import { TFile } from 'obsidian';
import { beforeEach, describe, expect, it } from 'vitest';
import { TrayStore } from '../src/core/store';
import { createEmptyData, type TrayData } from '../src/core/types';
import { FileFollow } from '../src/workspace/file-follow';
import type { EventHost } from '../src/workspace/host';

/** Minimal vault: path set plus the three events FileFollow subscribes to. */
class FakeVault {
	readonly files = new Set<string>();
	readonly #handlers = new Map<string, Set<(...args: unknown[]) => void>>();

	readonly on = (name: string, callback: (...args: unknown[]) => void): EventRef => {
		const set = this.#handlers.get(name) ?? new Set();
		set.add(callback);
		this.#handlers.set(name, set);
		return { name, callback } as unknown as EventRef;
	};

	readonly getAbstractFileByPath = (path: string) => (this.files.has(path) ? file(path) : null);

	emit(name: string, ...args: unknown[]): void {
		for (const callback of this.#handlers.get(name) ?? []) callback(...args);
	}
}

const host: EventHost = { registerEvent: () => undefined };

/** The host constructs these; the stub only needs the path. */
function file(path: string): TFile {
	const created = new TFile();
	created.path = path;
	return created;
}

function makeData(paths: string[]): TrayData {
	return {
		...createEmptyData(),
		groups: [
			{
				id: 'g1',
				name: 'Research',
				color: 'blue',
				members: paths.map((path) => ({ path, addedAt: 1 })),
			},
		],
	};
}

function setup(paths: string[]) {
	const vault = new FakeVault();
	for (const path of paths) vault.files.add(path);

	const store = new TrayStore(makeData(paths));
	const follow = new FileFollow({ vault } as never, store);
	follow.start(host);

	return { vault, store, follow };
}

beforeEach(() => {
	// `start()` schedules a lazy scan; nothing in these tests waits for it.
});

describe('FileFollow — rename (F7)', () => {
	it('rewrites the member path when a tracked file is renamed', () => {
		const { vault, store, follow } = setup(['notes/a.md']);

		vault.files.delete('notes/a.md');
		vault.files.add('notes/b.md');
		vault.emit('rename', file('notes/b.md'), 'notes/a.md');

		expect(store.snapshot().groups[0]?.members.map((m) => m.path)).toEqual(['notes/b.md']);
		follow.dispose();
	});

	it('ignores a rename that does not touch any member', () => {
		const { vault, store, follow } = setup(['notes/a.md']);

		vault.emit('rename', file('other/c.md'), 'other/b.md');

		expect(store.snapshot().groups[0]?.members.map((m) => m.path)).toEqual(['notes/a.md']);
		follow.dispose();
	});

	it('drops the stale entry when the new path is already a member', () => {
		const { vault, store, follow } = setup(['notes/a.md', 'notes/b.md']);

		vault.emit('rename', file('notes/b.md'), 'notes/a.md');

		// R2 still holds: one path, one group, no duplicate.
		expect(store.snapshot().groups[0]?.members.map((m) => m.path)).toEqual(['notes/b.md']);
		follow.dispose();
	});
});

describe('FileFollow — delete and create (R4)', () => {
	it('marks a deleted member missing instead of removing it', () => {
		const { vault, follow } = setup(['notes/a.md']);

		vault.files.delete('notes/a.md');
		vault.emit('delete', file('notes/a.md'));

		expect(follow.missing().has('notes/a.md')).toBe(true);
		follow.dispose();
	});

	it('clears the marker when the file comes back', () => {
		const { vault, follow } = setup(['notes/a.md']);

		vault.files.delete('notes/a.md');
		vault.emit('delete', file('notes/a.md'));
		vault.files.add('notes/a.md');
		vault.emit('create', file('notes/a.md'));

		expect(follow.missing().has('notes/a.md')).toBe(false);
		follow.dispose();
	});

	it('notifies listeners only when the missing set actually changes', () => {
		const { vault, follow } = setup(['notes/a.md']);
		let changes = 0;
		follow.onChange(() => {
			changes += 1;
		});

		vault.emit('delete', file('notes/a.md'));
		vault.emit('delete', file('notes/a.md'));

		expect(changes).toBe(1);
		follow.dispose();
	});

	it('does not track a deleted file that was never a member', () => {
		const { vault, follow } = setup(['notes/a.md']);

		vault.emit('delete', file('notes/other.md'));

		expect(follow.missing().size).toBe(0);
		follow.dispose();
	});
});

describe('FileFollow — startup scan (M5b)', () => {
	it('catches members that disappeared while Obsidian was closed', () => {
		const { vault, follow } = setup(['notes/a.md', 'notes/b.md']);

		// Simulate the vault changing between sessions: the file is gone from
		// disk but the group still lists it.
		vault.files.delete('notes/b.md');
		follow.scan();

		expect(follow.missing().has('notes/b.md')).toBe(true);
		expect(follow.missing().has('notes/a.md')).toBe(false);
		follow.dispose();
	});
});
