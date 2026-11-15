import type { Plugin } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';
import type { TrayController } from '../src/controller';
import type { Group } from '../src/core/types';
import { CommandRegistry } from '../src/integrations/commands';

interface CommandSpec {
	id: string;
	name: string;
	callback?: () => void;
	checkCallback?: (checking: boolean) => boolean;
}

/** Only the three members `CommandRegistry` touches. */
class FakePlugin {
	readonly commands = new Map<string, CommandSpec>();
	readonly removed: string[] = [];

	addCommand(spec: CommandSpec): CommandSpec {
		this.commands.set(spec.id, spec);
		return spec;
	}

	removeCommand(id: string): void {
		this.commands.delete(id);
		this.removed.push(id);
	}
}

function group(id: string, name: string): Group {
	return { id, name, color: 'blue', members: [] };
}

function setup(initial: Group[] = []) {
	const groups = [...initial];
	const calls = {
		expand: vi.fn(),
		collapse: vi.fn(),
		reopen: vi.fn(),
		recent: vi.fn(),
		debug: vi.fn(),
	};
	let closedTabs = false;

	const controller = {
		i18n: {
			// The key doubles as the display name, which keeps assertions readable.
			t: (key: string, params?: Record<string, string | number>) =>
				params ? `${key}:${Object.values(params).join(',')}` : key,
		},
		onChange: () => () => undefined,
		state: {
			get data() {
				return { groups };
			},
		},
		get hasClosedTabs() {
			return closedTabs;
		},
		promptNewGroup: vi.fn(),
		collapseActiveGroup: vi.fn(),
		openSidebar: vi.fn(),
		tidyAll: vi.fn(),
		expandGroup: calls.expand,
		collapseGroup: calls.collapse,
		reopenLastClosed: calls.reopen,
		openRecentClosed: calls.recent,
		copyDebugInfo: calls.debug,
	};

	const plugin = new FakePlugin();
	const registry = new CommandRegistry(
		plugin as unknown as Plugin,
		controller as unknown as TrayController,
	);

	return {
		plugin,
		registry,
		calls,
		setGroups(next: Group[]) {
			groups.length = 0;
			groups.push(...next);
		},
		setClosedTabs(value: boolean) {
			closedTabs = value;
		},
	};
}

describe('CommandRegistry — registration (F6)', () => {
	it('registers the fixed commands plus one pair per group', () => {
		const { plugin, registry } = setup([group('g1', 'Research'), group('g2', 'Writing')]);
		registry.start();

		expect(plugin.commands.has('new-group')).toBe(true);
		expect(plugin.commands.has('open-sidebar')).toBe(true);
		expect(plugin.commands.has('copy-debug-info')).toBe(true);
		expect(plugin.commands.has('open-group-g1')).toBe(true);
		expect(plugin.commands.has('collapse-group-g2')).toBe(true);
		// 8 fixed (including the legacy alias) + 2 per group.
		expect(plugin.commands.size).toBe(12);

		registry.dispose();
	});

	it('adds commands for a group created after start', () => {
		const { plugin, registry, setGroups } = setup();
		registry.start();

		setGroups([group('g1', 'Research')]);
		registry.sync();

		expect(plugin.commands.get('open-group-g1')?.name).toBe('cmd.openGroup:Research');
		registry.dispose();
	});

	it('renames the command when the group is renamed, keeping its id', () => {
		const { plugin, registry, setGroups } = setup([group('g1', 'Old')]);
		registry.start();
		expect(plugin.commands.get('open-group-g1')?.name).toBe('cmd.openGroup:Old');

		setGroups([group('g1', 'New')]);
		registry.sync();

		// D10: the id is derived from the group id, so a bound hotkey survives.
		expect(plugin.commands.get('open-group-g1')?.name).toBe('cmd.openGroup:New');
		registry.dispose();
	});

	it('removes both commands when a group is deleted', () => {
		const { plugin, registry, setGroups } = setup([group('g1', 'Research')]);
		registry.start();

		setGroups([]);
		registry.sync();

		expect(plugin.commands.has('open-group-g1')).toBe(false);
		expect(plugin.commands.has('collapse-group-g1')).toBe(false);
		registry.dispose();
	});

	it('unregisters everything on dispose', () => {
		const { plugin, registry } = setup([group('g1', 'Research')]);
		registry.start();

		registry.dispose();

		expect(plugin.commands.size).toBe(0);
	});
});

describe('CommandRegistry — dispatch', () => {
	it('runs a group command with replace mode', () => {
		const { plugin, registry, calls } = setup([group('g1', 'Research')]);
		registry.start();

		plugin.commands.get('open-group-g1')?.callback?.();

		expect(calls.expand).toHaveBeenCalledWith('g1', 'replace');
		registry.dispose();
	});
});

describe('CommandRegistry — commands hidden while empty (H1)', () => {
	it('hides both closed-tab commands when nothing has been closed', () => {
		const { plugin, registry } = setup();
		registry.start();

		expect(plugin.commands.get('reopen-closed-tabs')?.checkCallback?.(true)).toBe(false);
		expect(plugin.commands.get('recent-closed')?.checkCallback?.(true)).toBe(false);
		registry.dispose();
	});

	it('shows them once a tab has been closed, and does not run on check', () => {
		const { plugin, registry, calls, setClosedTabs } = setup();
		registry.start();
		setClosedTabs(true);

		const spec = plugin.commands.get('reopen-closed-tabs');
		expect(spec?.checkCallback?.(true)).toBe(true);
		expect(calls.reopen).not.toHaveBeenCalled();

		expect(spec?.checkCallback?.(false)).toBe(true);
		expect(calls.reopen).toHaveBeenCalledTimes(1);
		registry.dispose();
	});
});
