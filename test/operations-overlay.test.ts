import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { doClear, doDrop, openOverlay } from "../src/operations.ts";
import { resolveStashPaths } from "../src/paths.ts";
import { removePrivateDirectory as removeAssetDir } from "../src/private-fs.ts";
import { doAssetCleanup, drainAssetCleanup, refreshWidget } from "../src/stash-cleanup.ts";
import { loadStashStore, writeStashFile } from "../src/store.ts";
import { CUSTOM_KEYBINDINGS, captureOverlay, fakeUi, useIndexTestEnv } from "./index-harness.ts";
import {
	loadReleaseFailingStore,
	poisonLockOwner,
	removePoisonedLock,
} from "./lock-test-fixture.ts";

const env = useIndexTestEnv();

async function assertReleaseFailureKeepsMutation(
	scope: string,
	action: (target: {
		ui: ReturnType<typeof fakeUi>;
		store: Awaited<ReturnType<typeof loadReleaseFailingStore>>;
		paths: ReturnType<typeof resolveStashPaths>;
	}) => Promise<void>,
	confirmResult?: boolean,
): Promise<void> {
	const paths = resolveStashPaths(scope, env.baseDir());
	const seed = await loadStashStore(paths);
	await seed.add({ text: "removed draft" });
	const store = await loadReleaseFailingStore(paths);
	const ui = fakeUi(confirmResult !== undefined ? { confirmResult } : {});

	await action({ ui, store, paths });
	removePoisonedLock(paths);

	const reopened = await loadStashStore(paths);
	assert.equal(reopened.entryCount, 0);
	assert.equal(reopened.pendingAssetCleanupIds.length, 1);
	assert.ok(
		ui.notifs.some((notification) => notification.message.includes("release storage lock")),
	);
}

test("doAssetCleanup retains editor references and retries failed lease cleanup", async () => {
	const paths = resolveStashPaths("/restored-cleanup", env.baseDir());
	const store = await loadStashStore(paths);
	const retained = await store.add({ text: "retained", assetCount: 1 });
	const abandoned = await store.add({ text: "abandoned", assetCount: 1 });
	for (const entry of [retained, abandoned]) {
		mkdirSync(paths.assetDir(entry.id), { recursive: true });
		writeFileSync(path.join(paths.assetDir(entry.id), "00-image.png"), "image");
	}
	await store.pop(retained.id);
	await store.pop(abandoned.id);
	const ui = fakeUi({ editorText: `${paths.assetDir(retained.id)}/00-image.png` });

	await doAssetCleanup({ ui, store, paths }, async (assetDir) => {
		if (assetDir === paths.assetDir(abandoned.id)) throw new Error("remove failed");
		await removeAssetDir(assetDir);
	});

	assert.deepEqual(store.restoredAssetLeaseIds, [retained.id]);
	assert.deepEqual(store.pendingAssetCleanupIds, [abandoned.id]);
	assert.equal(existsSync(paths.assetDir(retained.id)), true);
	assert.equal(existsSync(paths.assetDir(abandoned.id)), true);
	assert.ok(
		ui.notifs.some(({ message }) => message.includes("retained 1") && message.includes("failed 1")),
	);

	ui.editorText = "";
	await doAssetCleanup({ ui, store, paths });
	assert.deepEqual(store.restoredAssetLeaseIds, []);
	assert.deepEqual(store.pendingAssetCleanupIds, []);
	assert.equal(existsSync(paths.assetDir(retained.id)), false);
	assert.equal(existsSync(paths.assetDir(abandoned.id)), false);
});

test("doAssetCleanup is repeatable when no restored assets remain", async () => {
	const paths = resolveStashPaths("/empty-cleanup", env.baseDir());
	const store = await loadStashStore(paths);
	const ui = fakeUi();

	await doAssetCleanup({ ui, store, paths });
	await doAssetCleanup({ ui, store, paths });

	assert.equal(
		ui.notifs.at(-1)?.message,
		"Asset cleanup: removed 0, retained 0, removal failed 0, acknowledgement failed 0",
	);
});

test("doDrop removes the entry and its asset dir", async () => {
	const store = await loadStashStore(resolveStashPaths("/repo", env.baseDir()));
	const paths = resolveStashPaths("/repo", env.baseDir());
	const entry = await store.add({ text: "x", assetCount: 1 });
	mkdirSync(paths.assetDir(entry.id), { recursive: true });
	writeFileSync(path.join(paths.assetDir(entry.id), "00-a.png"), "x");

	await doDrop({ ui: fakeUi(), store, paths });

	assert.equal(store.entryCount, 0);
	assert.equal(existsSync(paths.assetDir(entry.id)), false);
});

test("doDrop keeps a committed removal when lock release fails", async () => {
	await assertReleaseFailureKeepsMutation("/drop-unlock-failure", (target) => doDrop(target));
});

test("doDrop continues cleanup after a committed directory-sync failure", async () => {
	const paths = resolveStashPaths("/drop-sync-failure", env.baseDir());
	const seed = await loadStashStore(paths);
	const entry = await seed.add({ text: "removed", assetCount: 1 });
	mkdirSync(paths.assetDir(entry.id), { recursive: true });
	writeFileSync(path.join(paths.assetDir(entry.id), "00-image.png"), "image");
	const store = await loadStashStore(paths, Date.now, (filePath, file) =>
		writeStashFile(filePath, file, async () => {
			throw new Error("sync failed");
		}),
	);
	const ui = fakeUi();

	await doDrop({ ui, store, paths });

	assert.equal(existsSync(paths.assetDir(entry.id)), false);
	assert.deepEqual((await loadStashStore(paths)).pendingAssetCleanupIds, []);
	assert.ok(ui.notifs.some(({ message }) => message.includes("directory sync failed")));
});

test("doDrop keeps failed asset cleanup durable and retries it", async () => {
	const paths = resolveStashPaths("/drop-cleanup", env.baseDir());
	const store = await loadStashStore(paths);
	const entry = await store.add({ text: "x", assetCount: 1 });
	mkdirSync(paths.assetDir(entry.id), { recursive: true });
	writeFileSync(path.join(paths.assetDir(entry.id), "00-a.png"), "x");
	const ui = fakeUi();
	refreshWidget(ui, store);

	await doDrop({ ui, store, paths }, undefined, async () => {
		throw new Error("remove failed");
	});

	assert.equal(store.entryCount, 0);
	assert.deepEqual(store.pendingAssetCleanupIds, [entry.id]);
	assert.equal(existsSync(paths.assetDir(entry.id)), true);
	assert.equal(ui.widgets.has("pi-stash"), false);
	assert.ok(ui.notifs.some((notification) => notification.message.includes("failed to remove")));

	await drainAssetCleanup({ ui, store, paths }, removeAssetDir);
	assert.deepEqual(store.pendingAssetCleanupIds, []);
	assert.equal(existsSync(paths.assetDir(entry.id)), false);
});

test("asset cleanup waits for stash metadata directory durability before removal", async () => {
	const paths = resolveStashPaths("/cleanup-directory-sync", env.baseDir());
	const store = await loadStashStore(paths);
	const entry = await store.add({ text: "removed", assetCount: 1 });
	await store.drop(entry.id);
	let removed = false;

	await assert.rejects(
		() =>
			drainAssetCleanup(
				{ ui: fakeUi(), store, paths },
				async () => {
					removed = true;
				},
				"cleanup failed",
				undefined,
				async () => {
					throw new Error("directory sync failed");
				},
			),
		/directory sync failed/u,
	);

	assert.equal(removed, false);
	assert.deepEqual(store.pendingAssetCleanupIds, [entry.id]);
});

test("asset cleanup retries after removal succeeds but acknowledgement fails", async () => {
	const paths = resolveStashPaths("/cleanup-acknowledgement", env.baseDir());
	const seed = await loadStashStore(paths);
	const entry = await seed.add({ text: "removed", assetCount: 1 });
	mkdirSync(paths.assetDir(entry.id), { recursive: true });
	writeFileSync(path.join(paths.assetDir(entry.id), "00-image.png"), "image");
	await seed.drop(entry.id);
	const failing = await loadStashStore(paths, Date.now, async () => {
		throw new Error("acknowledgement failed");
	});

	const report = await drainAssetCleanup({ ui: fakeUi(), store: failing, paths });

	assert.deepEqual(report, { removed: 1, removalFailed: 0, acknowledgementFailed: 1 });
	assert.equal(existsSync(paths.assetDir(entry.id)), false);
	assert.deepEqual((await loadStashStore(paths)).pendingAssetCleanupIds, [entry.id]);
	const recovered = await loadStashStore(paths);
	await drainAssetCleanup({ ui: fakeUi(), store: recovered, paths });
	assert.deepEqual((await loadStashStore(paths)).pendingAssetCleanupIds, []);
});

test("openOverlay uses the injected keybindings for actions and footer hints", async () => {
	const paths = resolveStashPaths("/custom-overlay-bindings", env.baseDir());
	const store = await loadStashStore(paths);
	await store.add({ text: "first" });
	await store.add({ text: "second" });
	const ui = fakeUi();
	const overlayOpened = captureOverlay(ui, CUSTOM_KEYBINDINGS);
	const opening = openOverlay({ cwd: "/custom-overlay-bindings", ui, store, paths });
	const overlay = await overlayOpened;
	assert.ok(overlay.render(160).some((line) => line.includes("kj move")));
	overlay.handleInput("J");
	overlay.handleInput("R");
	await opening;

	assert.equal(ui.editorText, "first");
});

test("openOverlay resolves when shutdown aborts an open custom UI", async () => {
	const paths = resolveStashPaths("/cancel-overlay", env.baseDir());
	const store = await loadStashStore(paths);
	await store.add({ text: "stashed" });
	const ui = fakeUi();
	const overlayOpened = captureOverlay(ui);
	const controller = new AbortController();

	const opening = openOverlay({ cwd: "/cancel-overlay", ui, store, paths }, controller.signal);
	await overlayOpened;
	controller.abort();
	await opening;

	assert.equal(store.entryCount, 1);
});

test("open overlay refreshes concurrent additions and reports quarantined corruption", async () => {
	const paths = resolveStashPaths("/concurrent-overlay-refresh", env.baseDir());
	const store = await loadStashStore(paths);
	await store.add({ text: "initial" });
	const writer = await loadStashStore(paths);
	const ui = fakeUi();
	const overlayOpened = captureOverlay(ui);
	const opening = openOverlay({ cwd: "/concurrent-overlay-refresh", ui, store, paths });
	const overlay = await overlayOpened;

	await writer.add({ text: "external addition" });
	overlay.handleInput("\u001b[15~");
	await overlay.settle();
	assert.ok(overlay.render(80).some((line) => line.includes("external addition")));
	assert.ok(ui.widgets.get("pi-stash")?.some((line) => line.includes("external addition")));

	writeFileSync(paths.stashFile, "{ corrupt concurrent state");
	overlay.handleInput("\u001b[15~");
	await overlay.settle();
	assert.ok(ui.notifs.some(({ message }) => message.includes("quarantined for recovery")));
	assert.ok(overlay.render(80).some((line) => line.includes("No matching drafts")));

	overlay.handleInput("\u001b");
	await opening;
});

test("overlay treats an externally removed drop as a benign authoritative refresh", async () => {
	const paths = resolveStashPaths("/concurrent-overlay-drop", env.baseDir());
	const store = await loadStashStore(paths);
	const stored = await store.add({ text: "removed elsewhere" });
	const writer = await loadStashStore(paths);
	const ui = fakeUi();
	const overlayOpened = captureOverlay(ui);
	const opening = openOverlay({ cwd: "/concurrent-overlay-drop", ui, store, paths });
	const overlay = await overlayOpened;

	await writer.drop(stored.id);
	overlay.handleInput("\t");
	overlay.handleInput("d");
	await overlay.settle();

	assert.ok(ui.notifs.some(({ message }) => message === "Entry already gone"));
	assert.equal(
		ui.notifs.some(({ message }) => message.startsWith("Failed to drop stash entry")),
		false,
	);
	assert.ok(overlay.render(80).some((line) => line.includes("No matching drafts")));
	overlay.handleInput("\u001b");
	await opening;
});

test("overlay preserves rows and reports real lock and mutation failures", async () => {
	const paths = resolveStashPaths("/concurrent-overlay-lock", env.baseDir());
	const store = await loadStashStore(paths);
	await store.add({ text: "preserved row" });
	const ui = fakeUi();
	const overlayOpened = captureOverlay(ui);
	const opening = openOverlay({ cwd: "/concurrent-overlay-lock", ui, store, paths });
	const overlay = await overlayOpened;
	mkdirSync(`${paths.stashFile}.lock`);
	writeFileSync(path.join(`${paths.stashFile}.lock`, "owner.json"), "placeholder");
	poisonLockOwner(paths);

	overlay.handleInput("\t");
	overlay.handleInput("d");
	await overlay.settle();
	assert.ok(
		ui.notifs.some(
			({ message }) =>
				message.includes("Failed to drop stash entry") && message.includes("symbolic link"),
		),
	);
	overlay.handleInput("\u001b");
	overlay.handleInput("\u001b[15~");
	await overlay.settle();
	assert.ok(
		ui.notifs.some(
			({ message }) =>
				message.includes("Failed to refresh stash") && message.includes("symbolic link"),
		),
	);
	assert.ok(overlay.render(80).some((line) => line.includes("preserved row")));
	overlay.handleInput("\u001b");
	await opening;
	removePoisonedLock(paths);
	assert.equal((await loadStashStore(paths)).entries[0]?.text, "preserved row");
});

test("doClear cancellation leaves every draft untouched", async () => {
	const paths = resolveStashPaths("/cancel-clear", env.baseDir());
	const store = await loadStashStore(paths);
	await store.add({ text: "preserved" });
	const ui = fakeUi();
	ui.confirm = async (_title, _message, options?: { signal?: AbortSignal }) => {
		await new Promise<void>((resolve) => {
			options?.signal?.addEventListener("abort", () => resolve(), { once: true });
		});
		return false;
	};
	const controller = new AbortController();

	const clearing = doClear({ ui, store, paths }, undefined, controller.signal);
	controller.abort();
	await clearing;

	assert.equal(store.entryCount, 1);
});

test("doClear removes restored-only assets after every draft was restored", async () => {
	const paths = resolveStashPaths("/restored-only-clear", env.baseDir());
	const store = await loadStashStore(paths);
	const entry = await store.add({ text: "restored", assetCount: 1 });
	mkdirSync(paths.assetDir(entry.id), { recursive: true });
	writeFileSync(path.join(paths.assetDir(entry.id), "00-image.png"), "image");
	await store.pop(entry.id);
	const ui = fakeUi({ confirmResult: true });

	await doClear({ ui, store, paths });

	assert.deepEqual(store.restoredAssetLeaseIds, []);
	assert.deepEqual(store.pendingAssetCleanupIds, []);
	assert.equal(existsSync(paths.assetDir(entry.id)), false);
	assert.ok(ui.notifs.some(({ message }) => message === "Cleared 0 drafts"));
});

test("doClear respects a confirmed dialog and wipes everything", async () => {
	const store = await loadStashStore(resolveStashPaths("/repo", env.baseDir()));
	const paths = resolveStashPaths("/repo", env.baseDir());
	await store.add({ text: "a" });
	await store.add({ text: "b" });
	const ui = fakeUi({ confirmResult: true });

	await doClear({ ui, store, paths });

	assert.equal(store.entryCount, 0);
	assert.equal(ui.widgets.has("pi-stash"), false, "widget cleared");
});

test("doClear keeps a committed clear when lock release fails", async () => {
	await assertReleaseFailureKeepsMutation(
		"/clear-unlock-failure",
		(target) => doClear(target),
		true,
	);
});

test("doClear sees drafts added by another store after startup", async () => {
	const paths = resolveStashPaths("/repo", env.baseDir());
	const stale = await loadStashStore(paths);
	const writer = await loadStashStore(paths);
	await writer.add({ text: "added later" });
	const ui = fakeUi({ confirmResult: true });

	await doClear({ ui, store: stale, paths });

	const reopened = await loadStashStore(paths);
	assert.equal(reopened.entryCount, 0);
	assert.ok(ui.notifs.some((notification) => notification.message === "Cleared 1 draft"));
});

test("doClear reports partial asset cleanup and preserves failed work", async () => {
	const paths = resolveStashPaths("/clear-cleanup", env.baseDir());
	const store = await loadStashStore(paths);
	const failed = await store.add({ text: "failed" });
	const removed = await store.add({ text: "removed" });
	for (const entry of [failed, removed]) {
		mkdirSync(paths.assetDir(entry.id), { recursive: true });
		writeFileSync(path.join(paths.assetDir(entry.id), "00-a.png"), "x");
	}
	const ui = fakeUi({ confirmResult: true });

	await doClear({ ui, store, paths }, async (assetDir) => {
		if (assetDir === paths.assetDir(failed.id)) throw new Error("remove failed");
		await removeAssetDir(assetDir);
	});

	assert.equal(store.entryCount, 0);
	assert.deepEqual(store.pendingAssetCleanupIds, [failed.id]);
	assert.equal(existsSync(paths.assetDir(failed.id)), true);
	assert.equal(existsSync(paths.assetDir(removed.id)), false);
	assert.ok(ui.notifs.some((notification) => notification.message.includes("failed to remove")));
});

test("drainAssetCleanup keeps a committed acknowledgement when lock release fails", async () => {
	const paths = resolveStashPaths("/cleanup-unlock-failure", env.baseDir());
	const seed = await loadStashStore(paths);
	const entry = await seed.add({ text: "removed draft", assetCount: 1 });
	mkdirSync(paths.assetDir(entry.id), { recursive: true });
	writeFileSync(path.join(paths.assetDir(entry.id), "00-image.png"), "image");
	await seed.drop(entry.id);
	const store = await loadReleaseFailingStore(paths);
	const ui = fakeUi();

	await drainAssetCleanup({ ui, store, paths });
	removePoisonedLock(paths);

	assert.equal(existsSync(paths.assetDir(entry.id)), false);
	assert.deepEqual((await loadStashStore(paths)).pendingAssetCleanupIds, []);
	assert.ok(
		ui.notifs.some((notification) => notification.message.includes("release storage lock")),
	);
});

test("doClear is a no-op when the user declines", async () => {
	const store = await loadStashStore(resolveStashPaths("/repo", env.baseDir()));
	const paths = resolveStashPaths("/repo", env.baseDir());
	await store.add({ text: "a" });

	await doClear({ ui: fakeUi({ confirmResult: false }), store, paths });

	assert.equal(store.entryCount, 1);
});

test("refreshWidget warns once when a committed schema upgrade cannot sync", async () => {
	const paths = resolveStashPaths("/upgrade-sync-warning", env.baseDir());
	mkdirSync(path.dirname(paths.stashFile), { recursive: true });
	writeFileSync(
		paths.stashFile,
		JSON.stringify({
			schemaVersion: 1,
			cwd: paths.sanitized,
			createdAt: 1,
			updatedAt: 2,
			entries: [{ id: "legacy-entry", text: "preserved", createdAt: 1 }],
		}),
	);
	const store = await loadStashStore(paths, Date.now, async (filePath, file) => {
		await writeStashFile(filePath, file);
		return { committed: true, phase: "directory-sync", error: new Error("sync failed") };
	});
	const ui = fakeUi();

	refreshWidget(ui, store);
	refreshWidget(ui, store);

	const warnings = ui.notifs.filter(({ message }) => message.includes("directory sync failed"));
	assert.equal(warnings.length, 1, "durability warning must surface exactly once");
	assert.match(warnings[0]?.message ?? "", /sync failed/u);
});
