// User-facing stash operations, independent from extension session installation.

import { persistTmpImages } from "./assets.ts";
import type { PiUi } from "./host.ts";
import {
	beginAddIntent,
	beginRestoreIntent,
	completeIntent,
	type MutationIntent,
} from "./intents.ts";
import type { CommittedMutationError } from "./lock.ts";
import { StashOverlayComponent } from "./overlay.ts";
import { scopeLabel } from "./paths.ts";
import { removePrivateDirectory } from "./private-fs.ts";
import {
	type AssetDirRemover,
	committedMutation,
	completeIntentOrAggregate,
	describeError,
	drainAssetCleanup,
	finalizeIntentSafely,
	refreshVisibleStore,
	refreshWidget,
	reportMutationStatus,
	type StashTarget,
	safeNotify,
} from "./stash-cleanup.ts";
import { createNewId, type ResolvedEntry, resolveBySelector, type StashEntry } from "./types.ts";

const EDITOR_USE_BLOCKED_MESSAGE =
	"Clear or stash the current editor draft before applying or popping";
const APPLY_MISSING_MESSAGE = "No stashed drafts";
const APPLY_SELECTED_MISSING_MESSAGE = 'No stash entry matching "{selector}"';
const APPLY_SUCCESS_MESSAGE = "Applied [{index}]";
const DROP_FAILED_MESSAGE = "Failed to drop stash entry";
const REFRESH_FAILED_MESSAGE = "Failed to refresh stash";
const ASSET_CLEANUP_FAILED_MESSAGE = "Draft removed, but failed to remove persisted images";
const ASSET_TRANSFER_CLEANUP_FAILED_MESSAGE =
	"Stashed draft, but failed to remove older persisted images";
const ROLLBACK_FAILED_MESSAGE = "stash persistence and staged-asset rollback both failed";

async function rollbackStagedAdd(
	error: unknown,
	assetDir: string,
	intent: MutationIntent,
	remove: AssetDirRemover,
): Promise<never> {
	const rollbackErrors: unknown[] = [error];
	try {
		await remove(assetDir);
	} catch (rollbackError) {
		rollbackErrors.push(rollbackError);
	}
	try {
		await completeIntent(intent);
	} catch (intentError) {
		rollbackErrors.push(intentError);
	}
	if (rollbackErrors.length > 1) {
		throw new AggregateError(rollbackErrors, ROLLBACK_FAILED_MESSAGE);
	}
	throw error;
}

async function commitStagedEntry(
	target: StashTarget,
	id: string,
	staged: Awaited<ReturnType<typeof persistTmpImages>>,
	intent: MutationIntent,
	remove: AssetDirRemover,
): Promise<CommittedMutationError<StashEntry> | undefined> {
	try {
		await target.store.add({
			id,
			text: staged.text,
			assetCount: staged.count > 0 ? staged.count : undefined,
			cleanupIds: staged.transferredAssetIds,
		});
		return undefined;
	} catch (error) {
		const committed = committedMutation<StashEntry>(error);
		if (committed) return committed;
		await rollbackStagedAdd(error, target.paths.assetDir(id), intent, remove);
	}
}

export async function doStash(
	target: StashTarget,
	draft?: string,
	remove: AssetDirRemover = removePrivateDirectory,
	signal?: AbortSignal,
): Promise<void> {
	const { ui, store, paths } = target;
	if (signal?.aborted) return;
	// Only shortcut invocations omit draft and therefore own editor clearing.
	const readsEditor = draft === undefined;
	const text = draft ?? ui.getEditorText();
	if (text.trim().length === 0) {
		safeNotify(ui, "Nothing to stash", "info");
		return;
	}

	const id = createNewId();
	const assetDir = paths.assetDir(id);
	const intent = await beginAddIntent(paths, id);
	let staged: Awaited<ReturnType<typeof persistTmpImages>>;
	try {
		staged = await persistTmpImages({ text, assetDir, ownedAssetsRoot: paths.assetsRoot });
	} catch (error) {
		await completeIntentOrAggregate(intent, error);
		throw error;
	}
	const committedFailure = await commitStagedEntry(target, id, staged, intent, remove);
	const intentFinalizeFailed = await finalizeIntentSafely(intent);
	if (signal?.aborted) return;
	if (readsEditor && ui.getEditorText() === text) ui.setEditorText("");
	if (!committedFailure?.hasFailure("lock-release")) {
		await drainAssetCleanup(target, remove, ASSET_TRANSFER_CLEANUP_FAILED_MESSAGE, signal);
	}
	if (signal?.aborted) return;
	refreshWidget(ui, store);
	const successMessage =
		staged.count > 0
			? `Stashed [0] · ${staged.count} image${staged.count > 1 ? "s" : ""} persisted`
			: "Stashed [0]";
	reportMutationStatus(ui, successMessage, committedFailure, intentFinalizeFailed);
}

export async function openOverlay(
	target: StashTarget & { cwd: string },
	signal?: AbortSignal,
): Promise<void> {
	const { cwd, ui, store } = target;
	await refreshVisibleStore(ui, store);
	if (signal?.aborted) return;
	const entries = store.entries;
	if (entries.length === 0) {
		safeNotify(ui, "No stashed drafts", "info");
		return;
	}

	const cwdLabel = scopeLabel(cwd, process.env.HOME);
	let overlay: StashOverlayComponent | undefined;
	let cancelOverlay: (() => void) | undefined;
	const chosen = await ui.custom<StashEntry | undefined>(
		(tui, _theme, keybindings, done) => {
			overlay = new StashOverlayComponent(
				tui,
				ui.theme,
				entries,
				cwdLabel,
				{
					onPop: (entry) => done(entry),
					onClose: () => done(undefined),
					onDrop: async (entry) => {
						let dropped: ResolvedEntry | undefined;
						try {
							dropped = await store.drop(entry.id);
						} catch (error) {
							if (!signal?.aborted) {
								safeNotify(ui, `${DROP_FAILED_MESSAGE}: ${describeError(error)}`, "error");
							}
							return false;
						}
						if (signal?.aborted) return false;
						if (!dropped) {
							safeNotify(ui, "Entry already gone", "warning");
							return true;
						}
						refreshWidget(ui, store);
						await drainAssetCleanup(target, undefined, ASSET_CLEANUP_FAILED_MESSAGE, signal);
						if (!signal?.aborted) safeNotify(ui, `Dropped [${dropped.index}]`, "info");
						return true;
					},
					onRefresh: async () => {
						await refreshVisibleStore(ui, store);
						return store.entries;
					},
					onRefreshError: (error) => {
						if (!signal?.aborted) {
							safeNotify(ui, `${REFRESH_FAILED_MESSAGE}: ${describeError(error)}`, "error");
						}
					},
				},
				keybindings,
			);
			cancelOverlay = () => overlay?.cancel();
			if (signal?.aborted) cancelOverlay();
			else signal?.addEventListener("abort", cancelOverlay, { once: true });
			return overlay;
		},
		{ overlay: true, overlayOptions: { width: "70%", maxHeight: "80%" } },
	);
	signal?.removeEventListener("abort", cancelOverlay ?? (() => {}));
	await overlay?.settle();
	if (!chosen || signal?.aborted) return;
	await popEntry(target, chosen.id, "Stash entry vanished before pop", signal);
}

function editorIsReadyForStashUse(ui: PiUi): boolean {
	if (ui.getEditorText().trim().length === 0) return true;
	safeNotify(ui, EDITOR_USE_BLOCKED_MESSAGE, "warning");
	return false;
}

export async function doApply(
	target: StashTarget,
	selector?: string,
	signal?: AbortSignal,
): Promise<void> {
	const { ui, store } = target;
	await refreshVisibleStore(ui, store);
	if (signal?.aborted || !editorIsReadyForStashUse(ui)) return;
	const resolved = resolveBySelector(store.entries, selector);
	if (!resolved) {
		safeNotify(
			ui,
			selector
				? APPLY_SELECTED_MISSING_MESSAGE.replace("{selector}", selector)
				: APPLY_MISSING_MESSAGE,
			"warning",
		);
		return;
	}
	ui.setEditorText(resolved.entry.text);
	safeNotify(ui, APPLY_SUCCESS_MESSAGE.replace("{index}", String(resolved.index)), "info");
}

type PopExecution = {
	editorBlocked: boolean;
	intent: MutationIntent | undefined;
	resolved: ResolvedEntry | undefined;
	committedFailure: CommittedMutationError<ResolvedEntry | undefined> | undefined;
};

async function executePopStoreMutation(
	target: StashTarget,
	selector: string | undefined,
	signal?: AbortSignal,
): Promise<PopExecution> {
	const { ui, store, paths } = target;
	let editorBlocked = false;
	let poppedText: string | undefined;
	let intent: MutationIntent | undefined;
	const priorText = ui.getEditorText();
	try {
		const resolved = await store.pop(selector, async (candidate) => {
			if (signal?.aborted) return false;
			if (!editorIsReadyForStashUse(ui)) {
				editorBlocked = true;
				return false;
			}
			intent = await beginRestoreIntent(paths, candidate.entry);
			poppedText = candidate.entry.text;
			ui.setEditorText(poppedText);
			return true;
		});
		return { editorBlocked, intent, resolved, committedFailure: undefined };
	} catch (error) {
		const committed = committedMutation<ResolvedEntry | undefined>(error);
		if (committed) {
			return { editorBlocked, intent, resolved: committed.result, committedFailure: committed };
		}
		if (poppedText !== undefined && ui.getEditorText() === poppedText) {
			ui.setEditorText(priorText);
		}
		if (intent) await completeIntentOrAggregate(intent, error);
		throw error;
	}
}

async function popEntry(
	target: StashTarget,
	selector: string | undefined,
	missingMessage: string,
	signal?: AbortSignal,
): Promise<void> {
	const { ui, store } = target;
	if (signal?.aborted) return;
	const { editorBlocked, intent, resolved, committedFailure } = await executePopStoreMutation(
		target,
		selector,
		signal,
	);
	if (editorBlocked || (!resolved && signal?.aborted)) return;
	if (!resolved) {
		refreshWidget(ui, store);
		safeNotify(ui, missingMessage, "warning");
		return;
	}
	const intentFinalizeFailed = await finalizeIntentSafely(intent);
	if (signal?.aborted) return;
	refreshWidget(ui, store);
	reportMutationStatus(ui, `Popped [${resolved.index}]`, committedFailure, intentFinalizeFailed);
}

export async function doPop(
	target: StashTarget,
	selector?: string,
	signal?: AbortSignal,
): Promise<void> {
	await popEntry(
		target,
		selector,
		selector ? `No stash entry matching "${selector}"` : "No stashed drafts",
		signal,
	);
}

export async function doDrop(
	target: StashTarget,
	selector?: string,
	remove: AssetDirRemover = removePrivateDirectory,
	signal?: AbortSignal,
): Promise<void> {
	const { ui, store } = target;
	if (signal?.aborted) return;
	let resolved: ResolvedEntry | undefined;
	let committedFailure: CommittedMutationError<ResolvedEntry | undefined> | undefined;
	try {
		resolved = await store.drop(selector);
	} catch (error) {
		const committed = committedMutation<ResolvedEntry | undefined>(error);
		if (!committed) throw error;
		resolved = committed.result;
		committedFailure = committed;
	}
	if (signal?.aborted) return;
	if (!resolved) {
		safeNotify(
			ui,
			selector ? `No stash entry matching "${selector}"` : "No stashed drafts",
			"warning",
		);
		return;
	}
	refreshWidget(ui, store);
	if (!committedFailure?.hasFailure("lock-release")) {
		await drainAssetCleanup(target, remove, ASSET_CLEANUP_FAILED_MESSAGE, signal);
	}
	if (signal?.aborted) return;
	reportMutationStatus(ui, `Dropped [${resolved.index}]`, committedFailure);
}

function hasAnyClearableStashState(store: StashTarget["store"]): boolean {
	return (
		store.entryCount > 0 ||
		store.restoredAssetLeaseIds.length > 0 ||
		store.pendingAssetCleanupIds.length > 0
	);
}

export async function doClear(
	target: StashTarget,
	remove: AssetDirRemover = removePrivateDirectory,
	signal?: AbortSignal,
): Promise<void> {
	const { ui, store } = target;
	await refreshVisibleStore(ui, store);
	if (signal?.aborted) return;
	if (!hasAnyClearableStashState(store)) {
		safeNotify(ui, "No stashed drafts", "info");
		return;
	}
	const ok = await ui.confirm(
		"Clear stash?",
		"Delete every stashed draft and copied image for this worktree?",
		{ signal },
	);
	if (!ok || signal?.aborted) return;
	let ids: string[];
	let committedFailure: CommittedMutationError<string[]> | undefined;
	try {
		ids = await store.clear();
	} catch (error) {
		const committed = committedMutation<string[]>(error);
		if (!committed) throw error;
		ids = committed.result;
		committedFailure = committed;
	}
	if (signal?.aborted) return;
	refreshWidget(ui, store);
	if (!committedFailure?.hasFailure("lock-release")) {
		await drainAssetCleanup(target, remove, ASSET_CLEANUP_FAILED_MESSAGE, signal);
	}
	if (signal?.aborted) return;
	const successMessage = `Cleared ${ids.length} draft${ids.length === 1 ? "" : "s"}`;
	reportMutationStatus(ui, successMessage, committedFailure);
}
