import { type App, Notice, Platform, type WorkspaceLeaf } from 'obsidian';
import { recentLogs } from './core/log-buffer';
import type { RejectReason, StoreNotice, TrayStore } from './core/store';
import {
	COLOR_KEYS,
	type ColorKey,
	findGroup,
	findGroupOfPath,
	type Group,
	type Settings,
	type TrayData,
} from './core/types';
import type { I18n } from './i18n';
import { readDroppedFiles } from './integrations/dnd';
import { ConfirmModal } from './ui/confirm-modal';
import { baseName } from './ui/file-utils';
import { NewGroupModal } from './ui/new-group-modal';
import { RecentClosedModal } from './ui/recent-closed-modal';
import { VIEW_TYPE_GROUPS } from './ui/view-types';
import type { CloseTracker } from './workspace/close-tracker';
import type { ClosedEntry, ClosedStack, CloseReason } from './workspace/closed-stack';
import { probeCompactPinnedRow, verifyPinnedIndicator } from './workspace/compat';
import type { WorkspaceExecutor } from './workspace/execute';
import type { FileFollow } from './workspace/file-follow';
import type { PinTracker } from './workspace/pin-tracker';
import {
	countOpen,
	type ExpandMode,
	type LeafSnapshot,
	listOpenTabs,
	type TabListEntry,
} from './workspace/plan';

/**
 * The facade every view talks to.
 *
 * Views are disposable subscribers (P5): they hold one snapshot, call actions,
 * and never touch the store, the workspace or the executor directly. That keeps
 * Svelte out of the Obsidian API and makes both views replaceable.
 */

export interface RuntimeState {
	data: TrayData;
	leaves: LeafSnapshot[];
	tabs: TabListEntry[];
	openCounts: ReadonlyMap<string, number>;
	missing: ReadonlySet<string>;
	pinned: ReadonlySet<string>;
	compactAvailable: boolean;
	/** R11: the window a click would act on right now. */
	currentWindowId: string;
	revision: number;
}

export interface ControllerDeps {
	app: App;
	store: TrayStore;
	tracker: PinTracker;
	fileFollow: FileFollow;
	executor: WorkspaceExecutor;
	i18n: I18n;
	closedStack: ClosedStack;
	closeTracker: CloseTracker;
	/** Shown in the debug dump; the controller has no access to the manifest. */
	version: string;
	/** Absolute-or-vault path of `data.json`, for the same dump. */
	dataPath: string;
}

type NoticeKind = 'info' | 'warn' | 'error' | 'ok';

export class TrayController {
	readonly #app: App;
	readonly #store: TrayStore;
	readonly #tracker: PinTracker;
	readonly #fileFollow: FileFollow;
	readonly #executor: WorkspaceExecutor;
	readonly #i18n: I18n;
	readonly #closedStack: ClosedStack;
	readonly #closeTracker: CloseTracker;
	readonly #version: string;
	readonly #dataPath: string;

	readonly #listeners = new Set<(state: RuntimeState) => void>();
	readonly #unsubs: Array<() => void> = [];

	#state: RuntimeState;
	#revision = 0;
	#firstExpandShown = false;
	/** D18: the runtime probe runs at most once per session. */
	#compactVerified = false;

	constructor(deps: ControllerDeps) {
		this.#app = deps.app;
		this.#store = deps.store;
		this.#tracker = deps.tracker;
		this.#fileFollow = deps.fileFollow;
		this.#executor = deps.executor;
		this.#i18n = deps.i18n;
		this.#closedStack = deps.closedStack;
		this.#closeTracker = deps.closeTracker;
		this.#version = deps.version;
		this.#dataPath = deps.dataPath;
		this.#state = this.#compute();
	}

	get state(): RuntimeState {
		return this.#state;
	}

	get i18n(): I18n {
		return this.#i18n;
	}

	start(): void {
		this.#unsubs.push(
			this.#store.on('change', () => this.#refresh()),
			this.#store.on('notice', (notice) => this.#onStoreNotice(notice)),
			this.#store.on('reject', (reason) => this.#onReject(reason)),
			this.#tracker.onChange(() => this.#refresh()),
			this.#tracker.onPinChange((path, pinned) => {
				if (pinned) {
					this.#removePinnedMember(path);
					// D18 runtime half: a pin is the first moment the check can
					// answer "does this header show its indicator?".
					this.verifyCompactRow();
				}
			}),
			this.#fileFollow.onChange(() => this.#refresh()),
			this.#i18n.onChange(() => this.#refresh()),
		);
		this.#refresh();
		// A pinned member from an older build (or pinned while the plugin was
		// off) must not stay in a group: the new rule is "pinning removes it".
		this.#reconcilePinnedMembers();
	}

	onChange(listener: (state: RuntimeState) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	dispose(): void {
		for (const unsub of this.#unsubs) unsub();
		this.#unsubs.length = 0;
		this.#listeners.clear();
	}

	// ------------------------------------------------------------------ groups

	createGroup(name?: string, color?: ColorKey): string | null {
		const groups = this.#state.data.groups;
		const nextColor: ColorKey = color ?? COLOR_KEYS[groups.length % COLOR_KEYS.length] ?? 'blue';
		const result = this.#store.applyMutation({
			op: 'group.create',
			name: name ?? this.#i18n.t('group.defaultName'),
			color: nextColor,
		});
		if (!result.ok) return null;

		const next = this.#store.snapshot().groups;
		return next[next.length - 1]?.id ?? null;
	}

	/**
	 * F3-6 — one dialog for every "new group" entry point.
	 *
	 * `onCreated` runs after the group exists, which is what lets the context
	 * menu create a named, coloured group and move the file into it in a single
	 * user gesture.
	 */
	promptNewGroup(onCreated?: (groupId: string) => void): void {
		const groups = this.#state.data.groups;
		const color = COLOR_KEYS[groups.length % COLOR_KEYS.length] ?? 'blue';

		new NewGroupModal(this.#app, {
			i18n: this.#i18n,
			initialName: this.#i18n.t('group.defaultName'),
			initialColor: color,
			onSubmit: (name, chosen) => {
				const id = this.createGroup(name, chosen);
				if (id && onCreated) onCreated(id);
			},
		}).open();
	}

	renameGroup(groupId: string, name: string): boolean {
		return this.#store.applyMutation({ op: 'group.rename', groupId, name }).ok;
	}

	recolorGroup(groupId: string, color: ColorKey): boolean {
		return this.#store.applyMutation({ op: 'group.recolor', groupId, color }).ok;
	}

	deleteGroup(groupId: string): void {
		const group = findGroup(this.#state.data, groupId);
		const result = this.#store.applyMutation({ op: 'group.delete', groupId });
		if (result.ok && group) {
			this.#notify(this.#i18n.t('notice.groupDeleted', { name: group.name }), 'info');
		}
	}

	reorderGroups(order: string[]): void {
		this.#store.applyMutation({ op: 'group.reorder', order });
	}

	// ----------------------------------------------------------------- members

	addMember(groupId: string, path: string): boolean {
		return this.#store.applyMutation({ op: 'member.add', groupId, path }).ok;
	}

	removeMember(groupId: string, path: string): void {
		this.#store.applyMutation({ op: 'member.remove', groupId, path });
	}

	/** F3 — remove a file from whichever group owns it, with a confirmation notice. */
	removeMemberFromGroup(path: string): boolean {
		const owner = findGroupOfPath(this.#state.data, path);
		if (!owner) return false;

		const result = this.#store.applyMutation({ op: 'member.remove', groupId: owner.id, path });
		if (result.ok) {
			this.#notify(
				this.#i18n.t('notice.memberRemoved', {
					file: baseName(path),
					group: owner.name,
				}),
				'info',
			);
		}
		return result.ok;
	}

	moveMember(from: string, to: string, path: string): void {
		this.#store.applyMutation({ op: 'member.move', from, to, path });
	}

	reorderMembers(groupId: string, order: string[]): void {
		this.#store.applyMutation({ op: 'member.reorder', groupId, order });
	}

	/**
	 * One entry point for every drag result, so a cross-group drop and an
	 * in-group reorder follow the same rules.
	 */
	moveMemberTo(from: string, to: string, path: string, beforePath: string | null): void {
		if (beforePath === path) return;

		if (from === to) {
			const group = findGroup(this.#state.data, to);
			if (!group) return;
			const order = group.members.map((m) => m.path).filter((p) => p !== path);
			const index = beforePath === null ? order.length : order.indexOf(beforePath);
			order.splice(index < 0 ? order.length : index, 0, path);
			this.reorderMembers(to, order);
			return;
		}

		const result = this.#store.applyMutation({ op: 'member.move', from, to, path });
		if (!result.ok || beforePath === null) return;

		const group = findGroup(this.#store.snapshot(), to);
		if (!group) return;
		const order = group.members.map((m) => m.path).filter((p) => p !== path);
		const index = order.indexOf(beforePath);
		if (index < 0) return;
		order.splice(index, 0, path);
		this.reorderMembers(to, order);
	}

	/** F3-3: files dropped from the explorer onto a group. */
	addDroppedFiles(groupId: string, event: DragEvent): number {
		const paths = readDroppedFiles(this.#app, event);
		let added = 0;
		for (const path of paths) {
			if (this.addMember(groupId, path)) added += 1;
		}
		return added;
	}

	/** A1: deletion is confirmed before anything is written. */
	confirmDeleteGroup(groupId: string): void {
		const group = findGroup(this.#state.data, groupId);
		if (!group) return;

		new ConfirmModal(this.#app, {
			title: this.#i18n.t('modal.delete.title'),
			body: this.#i18n.t('modal.delete.body'),
			params: { name: group.name, count: group.members.length },
			bold: ['name', 'count'],
			cancel: this.#i18n.t('modal.delete.cancel'),
			confirm: this.#i18n.t('modal.delete.confirm'),
			onConfirm: () => this.deleteGroup(groupId),
		}).open();
	}

	// ---------------------------------------------------------- expand/collapse

	async expandGroup(groupId: string, mode: ExpandMode = 'replace'): Promise<void> {
		const group = findGroup(this.#state.data, groupId);
		if (!group || group.members.length === 0) return;

		const outcome = await this.#withReason('expand', () => this.#executor.expand(group, mode));

		if (outcome.skippedMissing > 0) {
			this.#notify(
				this.#i18n.t('notice.missingSkipped', { count: outcome.skippedMissing }),
				'warn',
			);
		}
		if (outcome.opened === 0 && outcome.closed === 0) return;

		const replaced = mode === 'replace' && outcome.closed > 0;
		const message = replaced
			? this.#i18n.t('notice.expandedReplaced', { name: group.name, count: outcome.opened })
			: this.#i18n.t('notice.expanded', { name: group.name, count: outcome.opened });

		// Anything that closed tabs is undoable, including the case where the
		// whole group turned out to be missing: the pane was still cleared.
		if (outcome.closed > 0) this.#notifyUndoable(message, 'ok');
		else this.#notify(message, 'ok');

		if (replaced && !this.#firstExpandShown) {
			this.#firstExpandShown = true;
			this.#notify(this.#i18n.t('notice.firstExpandHint'), 'info', 8000);
		}
	}

	async collapseGroup(groupId: string): Promise<void> {
		const group = findGroup(this.#state.data, groupId);
		if (!group) return;

		const outcome = await this.#withReason('collapse', () =>
			this.#executor.collapse(group.members.map((m) => m.path)),
		);

		// Pinned members are skipped here as a race guard only: R6 removes a
		// member the moment it is pinned, so a pinned member should never
		// survive in `group.members`. Closing the rest is still the right
		// outcome, so the run continues rather than stopping to warn.
		if (outcome.closed === 0) {
			this.#notify(this.#i18n.t('notice.nothingToCollapse', { name: group.name }), 'info');
			return;
		}
		this.#notifyUndoable(
			this.#i18n.t('notice.collapsed', { name: group.name, count: outcome.closed }),
			'ok',
		);
	}

	async tidyAll(): Promise<void> {
		const groups = this.#state.data.groups;
		if (groups.length === 0) return;

		const outcome = await this.#withReason('collapse', () => this.#executor.tidyAll(groups));
		if (outcome.closed === 0) {
			this.#notify(this.#i18n.t('notice.nothingToCollapseAll'), 'info');
			return;
		}
		this.#notifyUndoable(this.#i18n.t('notice.collapsedAll', { count: outcome.closed }), 'ok');
	}

	/** F6: "collapse the active group" — the group owning the active file (D12). */
	async collapseActiveGroup(): Promise<void> {
		const active =
			this.#state.leaves.find((leaf) => leaf.active && leaf.path !== null) ??
			this.#state.leaves.find((leaf) => leaf.leafId === this.#tracker.lastActiveEditorLeafId);
		const group = active?.path ? findGroupOfPath(this.#state.data, active.path) : undefined;
		if (!group) {
			this.#notify(this.#i18n.t('notice.noActiveGroup'), 'info');
			return;
		}
		await this.collapseGroup(group.id);
	}

	// -------------------------------------------------------------------- tabs

	async openMember(path: string, options: { newTab?: boolean } = {}): Promise<void> {
		const result = await this.#executor.openMember(path, options);
		if (result === 'failed') {
			this.#notify(this.#i18n.t('notice.openFailed', { name: baseName(path) }), 'error');
		}
	}

	async focusTab(path: string): Promise<void> {
		await this.#executor.focusPath(path);
	}

	async closeFile(path: string): Promise<void> {
		// One tab is not worth a notice; the command and the list still cover it.
		await this.#withReason('close', () => this.#executor.closePaths([path]));
	}

	async closeOthers(path: string): Promise<void> {
		const closed = await this.#withReason('close-others', () => this.#executor.closeOthers(path));
		if (closed > 1) {
			this.#notifyUndoable(this.#i18n.t('notice.closedTabs', { count: closed }), 'info');
		}
	}

	// ---------------------------------------------------------- recently closed

	/** H1: newest first, for the list view. */
	get closedTabs(): readonly ClosedEntry[] {
		return this.#closedStack.entries();
	}

	get hasClosedTabs(): boolean {
		return !this.#closedStack.isEmpty;
	}

	/** Undo: restores the newest batch, which is what one action closed. */
	async reopenLastClosed(): Promise<void> {
		const batch = this.#closedStack.peekBatch();
		if (batch.length === 0) {
			this.#notify(this.#i18n.t('notice.reopenEmpty'), 'info');
			return;
		}
		await this.#reopen(batch.map((entry) => entry.path));
	}

	async reopenClosed(paths: readonly string[]): Promise<void> {
		await this.#reopen(paths);
	}

	openRecentClosed(): void {
		new RecentClosedModal(this.#app, {
			i18n: this.#i18n,
			entries: this.#closedStack.entries(),
			onPick: (paths) => {
				void this.#reopen(paths);
			},
		}).open();
	}

	setPinned(path: string, pinned: boolean): void {
		this.#executor.setPinned(path, pinned);
	}

	// ------------------------------------------------------------------- misc

	groupOfPath(path: string): Group | null {
		return findGroupOfPath(this.#state.data, path) ?? null;
	}

	isPinned(path: string): boolean {
		return this.#state.pinned.has(path);
	}

	/** R12: files outside the vault can never be group members. */
	isExternalPath(path: string): boolean {
		return this.#tracker.isExternalPath(path);
	}

	updateSettings(patch: Partial<Settings>): void {
		const languageChanged = patch.language !== undefined;
		const result = this.#store.applyMutation({ op: 'settings.update', patch });
		if (result.ok && languageChanged) this.#i18n.notify();
	}

	/**
	 * D18 runtime half — closes the gap the static probe cannot see.
	 *
	 * The static probe only proves the header shape; `pinned-row.ts` also needs
	 * the pinned indicator to exist. If the host renames it, the switch stays on
	 * and nothing happens, which is the one failure mode a user cannot explain.
	 *
	 * Safe to call at any time: with no pinned tab there is no evidence, and a
	 * `pending` answer retries rather than concluding. The header paints a frame
	 * or two after the pin, so an immediate single read would be a false
	 * negative.
	 */
	verifyCompactRow(): void {
		if (this.#compactVerified) return;
		if (!this.#state.data.settings.compactPinnedRowAvailable) return;
		this.#attemptCompactVerify(0);
	}

	/** F1 + F9 live in one list; the old mode switch is gone. */
	async openSidebar(): Promise<void> {
		await this.#revealView(VIEW_TYPE_GROUPS, 'left');
	}

	notify(message: string, kind: NoticeKind = 'info', duration = 5000): void {
		this.#notify(message, kind, duration);
	}

	/**
	 * H5 — the diagnostic exit.
	 *
	 * Copy, never upload. A report like "the pinned row stopped collapsing" is
	 * unanswerable without the host version, the probe verdict and the settings
	 * that decide the code path, and asking a user to type those out is how
	 * issues die.
	 */
	async copyDebugInfo(): Promise<void> {
		try {
			await navigator.clipboard.writeText(this.#debugInfo());
			this.#notify(this.#i18n.t('notice.debugCopied'), 'ok');
		} catch {
			this.#notify(this.#i18n.t('notice.debugCopyFailed'), 'error');
		}
	}

	// --------------------------------------------------------------- internals

	#compute(): RuntimeState {
		const data = this.#store.snapshot();
		const leaves = this.#tracker.snapshot.leaves;
		const tabs = listOpenTabs(leaves, (path) => findGroupOfPath(data, path)?.id ?? null);

		const openCounts = new Map<string, number>();
		for (const group of data.groups) {
			openCounts.set(
				group.id,
				countOpen(
					group.members.map((member) => member.path),
					leaves,
				),
			);
		}

		const pinned = new Set<string>();
		for (const leaf of leaves) {
			if (leaf.isVaultFile && leaf.pinned && leaf.path) pinned.add(leaf.path);
		}

		return {
			data,
			leaves,
			tabs,
			openCounts,
			missing: this.#fileFollow.missing(),
			pinned,
			compactAvailable: data.settings.compactPinnedRowAvailable,
			currentWindowId: this.#executor.currentWindowId(),
			revision: this.#revision,
		};
	}

	/** F2/R5 — pinning is a membership-ending action now, with a visible notice. */
	#removePinnedMember(path: string): void {
		const owner = findGroupOfPath(this.#state.data, path);
		if (!owner) return;

		const result = this.#store.applyMutation({ op: 'member.remove', groupId: owner.id, path });
		if (!result.ok) return;

		this.#notify(
			this.#i18n.t('notice.pinnedRemoved', { file: baseName(path), group: owner.name }),
			'info',
			8000,
		);
	}

	/** Startup pass for members that were already pinned when the plugin loaded. */
	#reconcilePinnedMembers(): void {
		const pinned = this.#state.pinned;
		if (pinned.size === 0) return;

		const removed: Array<{ file: string; group: string }> = [];
		for (const group of [...this.#state.data.groups]) {
			for (const member of [...group.members]) {
				if (!pinned.has(member.path)) continue;
				const result = this.#store.applyMutation({
					op: 'member.remove',
					groupId: group.id,
					path: member.path,
				});
				if (result.ok) removed.push({ file: baseName(member.path), group: group.name });
			}
		}

		if (removed.length === 0) return;
		if (removed.length === 1) {
			const item = removed[0];
			if (item) this.#notify(this.#i18n.t('notice.pinnedRemoved', item), 'info', 8000);
			return;
		}
		this.#notify(this.#i18n.t('notice.pinnedRemovedMany', { count: removed.length }), 'info', 8000);
	}

	#refresh(): void {
		this.#revision += 1;
		this.#state = this.#compute();
		for (const listener of this.#listeners) listener(this.#state);
	}

	#onStoreNotice(notice: StoreNotice): void {
		if (notice.type === 'moved') {
			const to = findGroup(this.#state.data, notice.toGroupId);
			this.#notify(
				this.#i18n.t('notice.moved', {
					from: notice.fromGroupName,
					to: to?.name ?? '?',
				}),
				'info',
			);
			return;
		}
		const group = findGroup(this.#state.data, notice.groupId);
		this.#notify(
			this.#i18n.t('notice.softLimit', {
				name: group?.name ?? '?',
				count: notice.count,
				limit: notice.limit,
			}),
			'warn',
		);
	}

	#onReject(reason: RejectReason): void {
		if (reason === 'pinned') {
			this.#notify(this.#i18n.t('notice.pinnedBlocked'), 'error');
			return;
		}
		if (reason === 'external') {
			this.#notify(this.#i18n.t('notice.externalBlocked'), 'error');
			return;
		}
		if (reason === 'group-not-found' || reason === 'duplicate-id') {
			this.#notify(this.#i18n.t('notice.rejected', { reason }), 'warn');
		}
		// Validation failures are guarded by the UI and stay silent.
	}

	#notify(message: string, kind: NoticeKind, duration = 5000): void {
		const notice = new Notice(message, duration);
		notice.containerEl.addClass('tab-tray-notice', `tab-tray-notice-${kind}`);
	}

	/**
	 * The text behind "Copy debug info": facts a maintainer cannot guess from a
	 * screenshot, and nothing that identifies the user's notes.
	 */
	#debugInfo(): string {
		const data = this.#state.data;
		const members = data.groups.reduce((total, group) => total + group.members.length, 0);
		const probe = probeCompactPinnedRow(this.#app);
		const host = this.#app as unknown as { version?: string };

		return [
			`Tab Tray ${this.#version}`,
			`Obsidian ${host.version ?? 'unknown'} (${platformName()})`,
			`groups ${data.groups.length} · members ${members} · open tabs ${this.#state.tabs.length}`,
			`compactPinnedRow ${data.settings.compactPinnedRow} · available ${data.settings.compactPinnedRowAvailable}`,
			`probe ${probe.status}${probe.status === 'unsupported' ? ` — ${probe.reason}` : ''}`,
			`groupColors ${data.settings.groupColors} · softLimit ${data.settings.softLimit}`,
			`recently closed ${this.#closedStack.size}`,
			`data ${this.#dataPath}`,
			'',
			...recentLogs(30),
		].join('\n');
	}

	/** Three short attempts, then the verdict stands for the session. */
	#attemptCompactVerify(attempt: number): void {
		window.setTimeout(() => {
			if (this.#compactVerified) return;

			const probe = verifyPinnedIndicator(this.#app);
			if (probe.status === 'pending') {
				if (attempt < 2) this.#attemptCompactVerify(attempt + 1);
				return;
			}

			this.#compactVerified = true;
			if (probe.status === 'ok') return;

			// Degrade visibly (P4): grey the switch out and say why once.
			this.updateSettings({ compactPinnedRowAvailable: false });
			this.#notify(this.#i18n.t('notice.compactUnavailable'), 'warn', 8000);
		}, 120);
	}

	/**
	 * Same notice, plus the one action a user reaches for right after a
	 * destructive click. It sits in the notice rather than in the command
	 * palette because the mistake is discovered while the notice is on screen.
	 */
	#notifyUndoable(message: string, kind: NoticeKind): void {
		const notice = new Notice(message, 8000);
		notice.containerEl.addClass('tab-tray-notice', `tab-tray-notice-${kind}`);

		const undo = notice.messageEl.createEl('button', {
			cls: 'tab-tray-notice-undo',
			text: this.#i18n.t('notice.undo'),
		});
		undo.addEventListener('click', (event) => {
			event.preventDefault();
			event.stopPropagation();
			notice.hide();
			void this.reopenLastClosed();
		});
	}

	/**
	 * Labels the closes that happen inside `run`.
	 *
	 * The label has to be set before the executor rescans (it rescans
	 * synchronously), which is why this wraps the call instead of recording
	 * afterwards: by then the batch is already in the stack.
	 */
	async #withReason<T>(reason: CloseReason, run: () => Promise<T>): Promise<T> {
		this.#closeTracker.setReason(reason);
		try {
			return await run();
		} finally {
			this.#closeTracker.resetReason();
		}
	}

	async #reopen(paths: readonly string[]): Promise<void> {
		if (paths.length === 0) return;

		const outcome = await this.#executor.reopen(paths);
		// Drop them either way: a missing file cannot be reopened later, and
		// leaving it would make "undo" keep retrying the same dead entry.
		this.#closedStack.remove(paths);

		const restored = outcome.opened + outcome.focused;
		if (restored === 0) {
			this.#notify(this.#i18n.t('notice.reopenFailed', { count: outcome.missing }), 'error');
			return;
		}
		if (outcome.missing > 0) {
			this.#notify(
				this.#i18n.t('notice.reopenedSome', { count: restored, missing: outcome.missing }),
				'warn',
				8000,
			);
			return;
		}
		this.#notify(this.#i18n.t('notice.reopened', { count: restored }), 'ok');
	}

	#findLeaf(type: string): WorkspaceLeaf | null {
		let found: WorkspaceLeaf | null = null;
		this.#app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view?.getViewType?.() === type) found = leaf;
		});
		return found;
	}

	async #revealView(type: string, side: 'left' | 'right'): Promise<void> {
		const existing = this.#findLeaf(type);
		if (existing) {
			await this.#app.workspace.revealLeaf(existing);
			return;
		}

		const leaf =
			side === 'left'
				? this.#app.workspace.getLeftLeaf(false)
				: this.#app.workspace.getRightLeaf(false);
		if (!leaf) return;

		await leaf.setViewState({ type, active: true });
		await this.#app.workspace.revealLeaf(leaf);
	}
}

function platformName(): string {
	if (Platform.isMacOS) return 'macOS';
	if (Platform.isWin) return 'Windows';
	if (Platform.isLinux) return 'Linux';
	return 'unknown';
}
