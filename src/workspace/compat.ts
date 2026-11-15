import type { App, WorkspaceLeaf } from 'obsidian';

/**
 * F4 / D18 — feature probe for the compact pinned row.
 *
 * Deliberately lenient: it only checks that a real editor tab header exposes the
 * inner container and the title element, because that is all the implementation
 * touches. Anything stricter (a specific icon element, a computed `display`)
 * produced false negatives on workspaces whose first header happened to be a
 * sidebar tab or a "new tab" button, which would disable the feature for
 * everyone.
 *
 * A negative answer still greys the switch out (P4 — degrade visibly), but the
 * probe must not cry wolf.
 *
 * The static probe cannot see the one thing that actually breaks the feature:
 * `pinned-row.ts` finds pinned tabs through
 * `.workspace-tab-header-status-icon.mod-pinned`. If the host renames that, the
 * static probe still passes, the switch stays on, and nothing happens. That gap
 * is what `verifyPinnedIndicator` closes — it compares "the host says this leaf
 * is pinned" with "its header shows the indicator", which is only answerable
 * once a pinned tab exists.
 */

export type CompactProbe =
	| { status: 'ok' }
	/** No editor tab header rendered yet — the workspace is still empty. */
	| { status: 'pending' }
	| { status: 'unsupported'; reason: string };

const HEADER_SELECTOR = '.workspace-tab-header';
const NEW_TAB_CLASS = 'workspace-tab-header-new-tab';
const INNER_SELECTOR = '.workspace-tab-header-inner';
const TITLE_SELECTOR = '.workspace-tab-header-inner-title';
const SIDEBAR_SELECTOR = '.mod-left-split, .mod-right-split';
const PINNED_SELECTOR = '.workspace-tab-header-status-icon.mod-pinned';

export function probeCompactPinnedRow(app: App): CompactProbe {
	try {
		const doc = app.workspace.containerEl?.ownerDocument ?? activeDocument;
		const headers = Array.from(doc.querySelectorAll<HTMLElement>(HEADER_SELECTOR)).filter(
			(header) => !header.classList.contains(NEW_TAB_CLASS) && !header.closest(SIDEBAR_SELECTOR),
		);

		if (headers.length === 0) return { status: 'pending' };

		const header = headers[0];
		if (!header?.querySelector(INNER_SELECTOR)) {
			return { status: 'unsupported', reason: 'missing .workspace-tab-header-inner' };
		}
		if (!header.querySelector(TITLE_SELECTOR)) {
			return { status: 'unsupported', reason: 'missing .workspace-tab-header-inner-title' };
		}

		return { status: 'ok' };
	} catch (error) {
		return { status: 'unsupported', reason: String(error) };
	}
}

/**
 * The decision table, kept free of the DOM so it can be tested.
 *
 * `pending` for "no evidence yet" is what keeps the check from crying wolf: an
 * empty workspace, or one where the user has never pinned anything, must not be
 * read as "unsupported".
 */
export function decidePinnedProbe(
	pinnedLeaves: number,
	headersSeen: number,
	indicatorsFound: number,
): CompactProbe {
	if (pinnedLeaves === 0) return { status: 'pending' };
	// A pinned leaf whose header has not rendered yet (deferred tab, collapsed
	// split) is not evidence either way.
	if (headersSeen === 0) return { status: 'pending' };
	if (indicatorsFound === 0) {
		return { status: 'unsupported', reason: `missing ${PINNED_SELECTOR}` };
	}
	return { status: 'ok' };
}

/**
 * Runtime half of D18: only meaningful once a pinned tab exists, so it is called
 * after a pin rather than at startup.
 */
export function verifyPinnedIndicator(app: App): CompactProbe {
	try {
		let pinnedLeaves = 0;
		let headersSeen = 0;
		let indicatorsFound = 0;

		app.workspace.iterateAllLeaves((leaf) => {
			const state = leaf.getViewState();
			if (!state.pinned) return;

			pinnedLeaves += 1;
			// `tabHeaderEl` is real but missing from the d.ts, like every other
			// place that pairs a leaf with its header.
			const header = (leaf as WorkspaceLeaf & { tabHeaderEl?: HTMLElement }).tabHeaderEl;
			if (!header) return;

			headersSeen += 1;
			if (header.querySelector(PINNED_SELECTOR)) indicatorsFound += 1;
		});

		return decidePinnedProbe(pinnedLeaves, headersSeen, indicatorsFound);
	} catch (error) {
		return { status: 'unsupported', reason: String(error) };
	}
}
