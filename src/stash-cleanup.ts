import path from "node:path";

import type { PiUi } from "./host.ts";
import { completeIntent, type MutationIntent } from "./intents.ts";
import { CommittedMutationError } from "./lock.ts";
import { migrateAllLegacyStashes } from "./migrate.ts";
import type { StashPaths } from "./paths.ts";
import { removePrivateDirectory, syncPrivateDirectory } from "./private-fs.ts";
import type { RestoredAssetCleanup, StashStore } from "./store.ts";
import { sanitizeTerminalText } from "./terminal.ts";
import { themedWidgetLines } from "./widget.ts";

const STASH_WIDGET_KEY = "pi-stash";
const widgetOpenHints = new WeakMap<PiUi, string>();
const CORRUPT_RECOVERY_MESSAGE = "Corrupt stash data was quarantined for recovery";
const UPGRADE_SYNC_WARNING_MESSAGE =
	"Stash schema upgrade committed, but the storage directory sync failed";
const ASSET_CLEANUP_FAILED_MESSAGE = "Draft removed, but failed to remove persisted images";
const LOCK_RELEASE_FAILED_MESSAGE = "failed to release storage lock";
const DIRECTORY_SYNC_FAILED_MESSAGE = "storage directory sync failed";
const INTENT_ROLLBACK_FAILED_MESSAGE = "stash operation and recovery-intent rollback both failed";
const INTENT_FINALIZE_FAILED_MESSAGE = "failed to finalize crash-recovery intent";
const MIGRATION_SUMMARY_MESSAGE =
	"Stash migration: migrated {migrated}, skipped {skipped} for manual review";
const MIGRATION_SKIPPED_GUIDANCE_MESSAGE =
	"Exit Pi and review private backups of these files before changing them";
const MAX_SKIPPED_FILES_LISTED = 3;

export type StashTarget = {
	ui: PiUi;
	store: StashStore;
	paths: StashPaths;
};

export type AssetDirRemover = (assetDir: string) => Promise<void>;

export type AssetCleanupReport = {
	removed: number;
	removalFailed: number;
	acknowledgementFailed: number;
};

export function safeNotify(ui: PiUi, message: string, type?: "info" | "warning" | "error"): void {
	ui.notify(sanitizeTerminalText(message), type);
}

export function showUnavailable(ui: PiUi, reason: string): void {
	const title = ui.theme.fg("error", " Stash unavailable");
	ui.setWidget(STASH_WIDGET_KEY, [
		`${title} ${ui.theme.fg("muted", sanitizeTerminalText(reason))}`,
	]);
}

export function clearStashWidget(ui: PiUi): void {
	widgetOpenHints.delete(ui);
	ui.setWidget(STASH_WIDGET_KEY, undefined);
}

export function setWidgetOpenHint(ui: PiUi, hint?: string): void {
	if (hint) widgetOpenHints.set(ui, hint);
	else widgetOpenHints.delete(ui);
}

export function refreshWidget(ui: PiUi, store: StashStore): void {
	const recoveryPath = store.takeCorruptRecoveryPath();
	if (recoveryPath) {
		safeNotify(ui, `${CORRUPT_RECOVERY_MESSAGE}: ${recoveryPath}`, "warning");
	}
	const durabilityWarning = store.takeDurabilityWarning();
	if (durabilityWarning) {
		safeNotify(ui, `${UPGRADE_SYNC_WARNING_MESSAGE}: ${durabilityWarning}`, "warning");
	}
	if (store.entries.length === 0) {
		ui.setWidget(STASH_WIDGET_KEY, undefined);
		return;
	}
	const entries = store.entries;
	const openHint = widgetOpenHints.get(ui);
	ui.setWidget(STASH_WIDGET_KEY, (_tui, theme) => ({
		render: (width) => themedWidgetLines(entries, theme, { openHint, width }),
		invalidate: () => {},
	}));
}

export async function refreshVisibleStore(ui: PiUi, store: StashStore): Promise<void> {
	await store.refresh();
	refreshWidget(ui, store);
}

export function describeError(error: unknown): string {
	return error instanceof Error ? error.message : "unknown error";
}

export function committedMutation<Result>(
	error: unknown,
): CommittedMutationError<Result> | undefined {
	return error instanceof CommittedMutationError ? error : undefined;
}

export function describeCommittedFailure(error: CommittedMutationError): string {
	return error.failures
		.map(({ phase }) =>
			phase === "lock-release" ? LOCK_RELEASE_FAILED_MESSAGE : DIRECTORY_SYNC_FAILED_MESSAGE,
		)
		.join(" and ");
}

export async function completeIntentOrAggregate(
	intent: MutationIntent,
	operationError: unknown,
): Promise<void> {
	try {
		await completeIntent(intent);
	} catch (intentError) {
		throw new AggregateError([operationError, intentError], INTENT_ROLLBACK_FAILED_MESSAGE);
	}
}

export async function finalizeIntentSafely(intent: MutationIntent | undefined): Promise<boolean> {
	if (!intent) return false;
	try {
		await completeIntent(intent);
		return false;
	} catch {
		return true;
	}
}

export function reportMutationStatus(
	ui: PiUi,
	successMessage: string,
	committedFailure?: CommittedMutationError,
	intentFinalizeFailed = false,
): void {
	const failure = committedFailure ? describeCommittedFailure(committedFailure) : undefined;
	const reportedFailure =
		failure ?? (intentFinalizeFailed ? INTENT_FINALIZE_FAILED_MESSAGE : undefined);
	safeNotify(
		ui,
		reportedFailure ? `${successMessage}, but ${reportedFailure}` : successMessage,
		reportedFailure ? "error" : "info",
	);
}

export async function drainAssetCleanup(
	target: StashTarget,
	remove: AssetDirRemover = removePrivateDirectory,
	failureMessage = ASSET_CLEANUP_FAILED_MESSAGE,
	signal?: AbortSignal,
	syncDirectory: typeof syncPrivateDirectory = syncPrivateDirectory,
): Promise<AssetCleanupReport> {
	const { ui, store, paths } = target;
	const pendingIds = [...store.pendingAssetCleanupIds];
	if (pendingIds.length > 0) {
		// Cleanup is destructive, so the metadata that surrendered asset ownership
		// must survive a crash before any directory can be removed.
		await syncDirectory(path.dirname(paths.stashFile), "stash storage directory");
	}
	const report: AssetCleanupReport = {
		removed: 0,
		removalFailed: 0,
		acknowledgementFailed: 0,
	};
	const committedFailures: CommittedMutationError[] = [];
	for (const id of pendingIds) {
		if (signal?.aborted) break;
		try {
			await remove(paths.assetDir(id));
			report.removed += 1;
		} catch {
			report.removalFailed += 1;
			continue;
		}
		try {
			await store.completeAssetCleanup(id);
		} catch (error) {
			const committed = committedMutation(error);
			if (committed) committedFailures.push(committed);
			else report.acknowledgementFailed += 1;
		}
	}
	if (signal?.aborted) return report;
	if (report.removalFailed > 0 || report.acknowledgementFailed > 0) {
		safeNotify(ui, failureMessage, "error");
	}
	for (const failure of committedFailures) {
		safeNotify(ui, `Asset cleanup committed, but ${describeCommittedFailure(failure)}`, "error");
	}
	return report;
}

export async function doAssetCleanup(
	target: StashTarget,
	remove: AssetDirRemover = removePrivateDirectory,
	signal?: AbortSignal,
): Promise<void> {
	const { ui, store, paths } = target;
	await refreshVisibleStore(ui, store);
	if (signal?.aborted) return;
	const editorText = ui.getEditorText();
	const activeIds = store.restoredAssetLeaseIds.filter((id) =>
		editorText.includes(`${paths.assetDir(id)}${path.sep}`),
	);
	let lifecycle: RestoredAssetCleanup;
	try {
		lifecycle = await store.queueRestoredAssetCleanup(activeIds);
	} catch (error) {
		const committed = committedMutation<RestoredAssetCleanup>(error);
		if (!committed) throw error;
		lifecycle = committed.result;
		safeNotify(ui, `Asset cleanup committed, but ${describeCommittedFailure(committed)}`, "error");
	}
	const report = await drainAssetCleanup(target, remove, ASSET_CLEANUP_FAILED_MESSAGE, signal);
	if (signal?.aborted) return;
	safeNotify(
		ui,
		`Asset cleanup: removed ${report.removed}, retained ${lifecycle.retained.length}, removal failed ${report.removalFailed}, acknowledgement failed ${report.acknowledgementFailed}`,
		report.removalFailed > 0 || report.acknowledgementFailed > 0 ? "error" : "info",
	);
}

export async function doMigrateAll(
	ui: PiUi,
	destinationBaseDir: string,
	legacyBaseDir: string,
	authoritativeCwd: string,
	signal?: AbortSignal,
): Promise<void> {
	if (signal?.aborted) return;
	const summary = await migrateAllLegacyStashes(destinationBaseDir, legacyBaseDir, {
		authoritativeCwd,
		signal,
	});
	if (signal?.aborted) return;
	safeNotify(
		ui,
		MIGRATION_SUMMARY_MESSAGE.replace("{migrated}", String(summary.migrated)).replace(
			"{skipped}",
			String(summary.skipped.length),
		),
		summary.skipped.length > 0 ? "warning" : "info",
	);
	if (summary.skipped.length > 0) {
		const listed = summary.skipped
			.slice(0, MAX_SKIPPED_FILES_LISTED)
			.map(({ file, reason }) => `${file} (${reason})`)
			.join("; ");
		const more = summary.skipped.length - MAX_SKIPPED_FILES_LISTED;
		safeNotify(
			ui,
			`Skipped ${summary.skipped.length} legacy migration${summary.skipped.length === 1 ? "" : "s"}: ${listed}${more > 0 ? ` and ${more} more` : ""}. ${MIGRATION_SKIPPED_GUIDANCE_MESSAGE}`,
			"warning",
		);
	}
}
