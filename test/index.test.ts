import { strict as assert } from "node:assert";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { isSupportedSession } from "../src/index.ts";
import { reconcileMutationIntents } from "../src/intents.ts";
import { doDrop, doPop as doRestore, doStash } from "../src/operations.ts";
import { resolveStashPaths } from "../src/paths.ts";
import { removePrivateDirectory as removeAssetDir } from "../src/private-fs.ts";
import { loadStashStore, writeStashFile } from "../src/store.ts";
import { fakeUi, useIndexTestEnv } from "./index-harness.ts";
import {
	loadReleaseFailingStore,
	removePoisonedLock,
	seedUnsupportedFutureStash,
} from "./lock-test-fixture.ts";

const env = useIndexTestEnv();

test("isSupportedSession activates only interactive TUI sessions", () => {
	assert.equal(isSupportedSession({ mode: "tui", hasUI: true }), true);
	assert.equal(isSupportedSession({ mode: "rpc", hasUI: true }), false);
	assert.equal(isSupportedSession({ mode: "json", hasUI: false }), false);
	assert.equal(isSupportedSession({ mode: "tui", hasUI: false }), false);
	assert.equal(isSupportedSession({ hasUI: true }, true), true, "omp omits the mode field");
	assert.equal(isSupportedSession({ hasUI: false }, true), false);
	assert.equal(
		isSupportedSession({ hasUI: true }, false),
		false,
		"ACP reports hasUI without a real terminal",
	);
});

test("doStash persists the draft, clears the editor, and shows the widget", async () => {
	const store = await loadStashStore(resolveStashPaths("/repo", env.baseDir()));
	const paths = resolveStashPaths("/repo", env.baseDir());
	const ui = fakeUi({ editorText: "finish the report" });

	await doStash({ ui, store, paths });

	assert.equal(store.entryCount, 1);
	assert.equal(store.entries[0]?.text, "finish the report");
	assert.equal(ui.editorText, "", "editor cleared after stash");
	assert.ok(ui.widgets.has("pi-stash"), "widget populated");
	assert.ok(ui.notifs.some((n) => n.message.startsWith("Stashed")));
});

test("doStash completes committed work when lock release fails", async () => {
	const paths = resolveStashPaths("/stash-unlock-failure", env.baseDir());
	const store = await loadReleaseFailingStore(paths);
	const ui = fakeUi({ editorText: "committed draft" });

	await doStash({ ui, store, paths });
	removePoisonedLock(paths);

	const reopened = await loadStashStore(paths);
	assert.equal(reopened.entryCount, 1);
	assert.equal(reopened.entries[0]?.text, "committed draft");
	assert.equal(ui.editorText, "");
	assert.ok(
		ui.notifs.some((notification) => notification.message.includes("release storage lock")),
	);
});

test("doStash preserves text typed while persistence is in progress", async () => {
	const store = await loadStashStore(resolveStashPaths("/repo", env.baseDir()));
	const paths = resolveStashPaths("/repo", env.baseDir());
	const ui = fakeUi({ editorText: "original draft" });

	const stashing = doStash({ ui, store, paths });
	ui.editorText = "new typing";
	await stashing;

	assert.equal(store.entries[0]?.text, "original draft");
	assert.equal(ui.editorText, "new typing");
});

test("doStash with nothing typed notifies and writes nothing", async () => {
	const store = await loadStashStore(resolveStashPaths("/repo", env.baseDir()));
	const paths = resolveStashPaths("/repo", env.baseDir());
	const ui = fakeUi({ editorText: "   " });

	await doStash({ ui, store, paths });

	assert.equal(store.entryCount, 0);
	assert.ok(ui.notifs.some((n) => n.message === "Nothing to stash"));
});

test("doStash persists a tmp image and records the assetCount", async () => {
	const store = await loadStashStore(resolveStashPaths("/repo", env.baseDir()));
	const paths = resolveStashPaths("/repo", env.baseDir());
	const image = env.clipboardImage();
	const ui = fakeUi({ editorText: `see ${image}` });

	await doStash({ ui, store, paths });

	const entry = store.entries[0];
	assert.ok(entry);
	assert.equal(entry.assetCount, 1, "assetCount recorded");
	assert.notEqual(entry.text, `see ${image}`, "path rewritten to persisted copy");
	const assetFile = path.join(paths.assetDir(entry.id), `00-${path.basename(image)}`);
	assert.ok(entry.text.includes(assetFile), "text points at asset copy");
	assert.ok(existsSync(assetFile), "asset file copied");
});

test("doStash removes staged assets when the store rejects the entry", async () => {
	const paths = resolveStashPaths("/repo", env.baseDir());
	const store = await loadStashStore(paths);
	seedUnsupportedFutureStash(paths);
	const image = env.clipboardImage();
	const ui = fakeUi({ editorText: `see ${image}` });

	await assert.rejects(() => doStash({ ui, store, paths }), /stash data uses schema version/);

	assert.deepEqual(existsSync(paths.assetsRoot) ? readdirSync(paths.assetsRoot) : [], []);
	assert.equal(ui.editorText, `see ${image}`);
});

test("doStash aggregates persistence and staged-asset rollback failures", async () => {
	const paths = resolveStashPaths("/stash-rollback-failure", env.baseDir());
	const store = await loadStashStore(paths);
	seedUnsupportedFutureStash(paths);
	const image = env.clipboardImage();
	const ui = fakeUi({ editorText: `see ${image}` });

	await assert.rejects(
		() =>
			doStash({ ui, store, paths }, undefined, async () => {
				throw new Error("rollback failed");
			}),
		(error: unknown) =>
			error instanceof AggregateError &&
			error.errors.some((nested) => String(nested).includes("stash data uses schema version")) &&
			error.errors.some((nested) => String(nested).includes("rollback failed")),
	);
	assert.equal(ui.editorText, `see ${image}`);
});

test("restashing a restored image transfers ownership for later drop", async () => {
	const paths = resolveStashPaths("/repo", env.baseDir());
	const store = await loadStashStore(paths);
	const image = env.clipboardImage();
	const ui = fakeUi({ editorText: `see ${image}` });
	await doStash({ ui, store, paths });
	const original = store.entries[0];
	assert.ok(original);
	const originalAssetDir = paths.assetDir(original.id);

	await doRestore({ ui, store, paths });
	assert.deepEqual(store.restoredAssetLeaseIds, [original.id]);
	let queuedAtRemoval: readonly string[] = [];
	await doStash({ ui, store, paths }, undefined, async (assetDir) => {
		queuedAtRemoval = [...store.pendingAssetCleanupIds];
		await removeAssetDir(assetDir);
	});
	const transferred = store.entries[0];
	assert.ok(transferred);

	assert.deepEqual(queuedAtRemoval, [original.id]);
	assert.deepEqual(store.restoredAssetLeaseIds, []);
	assert.deepEqual(store.pendingAssetCleanupIds, []);
	assert.equal(existsSync(originalAssetDir), false);
	assert.equal(existsSync(paths.assetDir(transferred.id)), true);
	await doDrop({ ui, store, paths });
	assert.equal(existsSync(paths.assetDir(transferred.id)), false);
});

test("doRestore restores the newest draft into the editor and removes it", async () => {
	const store = await loadStashStore(resolveStashPaths("/repo", env.baseDir()));
	const paths = resolveStashPaths("/repo", env.baseDir());
	await store.add({ text: "first" });
	await store.add({ text: "second" });
	const ui = fakeUi();

	await doRestore({ ui, store, paths });

	assert.equal(ui.editorText, "second");
	assert.equal(store.entryCount, 1);
	assert.equal(store.entries[0]?.text, "first");
	assert.ok(ui.notifs.some((n) => n.message.startsWith("Popped")));
});

test("doRestore keeps a committed restore when lock release fails", async () => {
	const paths = resolveStashPaths("/pop-unlock-failure", env.baseDir());
	const seed = await loadStashStore(paths);
	await seed.add({ text: "restored draft" });
	const store = await loadReleaseFailingStore(paths);
	const ui = fakeUi();

	await doRestore({ ui, store, paths });
	removePoisonedLock(paths);

	assert.equal(ui.editorText, "restored draft");
	assert.equal((await loadStashStore(paths)).entryCount, 0);
	assert.ok(
		ui.notifs.some((notification) => notification.message.includes("release storage lock")),
	);
});

test("doRestore defaults to the newest draft added by another store", async () => {
	const paths = resolveStashPaths("/repo", env.baseDir());
	const writer = await loadStashStore(paths);
	await writer.add({ text: "older" });
	const stale = await loadStashStore(paths);
	await writer.add({ text: "newer" });
	const ui = fakeUi();

	await doRestore({ ui, store: stale, paths });

	assert.equal(ui.editorText, "newer");
	assert.equal(stale.entries[0]?.text, "older");
});

test("doRestore blocks restore when typing begins while stash removal is waiting", async () => {
	const store = await loadStashStore(resolveStashPaths("/repo", env.baseDir()));
	const paths = resolveStashPaths("/repo", env.baseDir());
	await store.add({ text: "stashed" });
	const ui = fakeUi();

	const popping = doRestore({ ui, store, paths });
	ui.editorText = `${ui.editorText} plus typing`;
	await popping;

	assert.equal(ui.editorText, " plus typing");
	assert.equal(store.entryCount, 1);
	assert.ok(ui.notifs.some((notification) => notification.type === "warning"));
});

test("doRestore preserves a nonempty editor and leaves the stash untouched", async () => {
	const store = await loadStashStore(resolveStashPaths("/repo", env.baseDir()));
	const paths = resolveStashPaths("/repo", env.baseDir());
	await store.add({ text: "stashed" });
	const ui = fakeUi({ editorText: "current draft" });

	await doRestore({ ui, store, paths });

	assert.equal(ui.editorText, "current draft");
	assert.equal(store.entryCount, 1);
	assert.ok(ui.notifs.some((notification) => notification.type === "warning"));
});

test("doRestore restores the prior editor when durable removal fails", async () => {
	const paths = resolveStashPaths("/restore-failure", env.baseDir());
	const writer = await loadStashStore(paths);
	await writer.add({ text: "stashed" });
	const store = await loadStashStore(paths, Date.now, async () => {
		throw new Error("write failed");
	});
	const ui = fakeUi();

	await assert.rejects(() => doRestore({ ui, store, paths }), /write failed/);

	assert.equal(ui.editorText, "");
	assert.equal(store.entryCount, 1);
	assert.equal((await loadStashStore(paths)).entryCount, 1);
});

test("doRestore does not overwrite typing entered while a failed removal is pending", async () => {
	const paths = resolveStashPaths("/restore-race", env.baseDir());
	const writer = await loadStashStore(paths);
	await writer.add({ text: "stashed" });
	let rejectWrite: ((error: Error) => void) | undefined;
	let signalWriteStarted: (() => void) | undefined;
	const writeStarted = new Promise<void>((resolve) => {
		signalWriteStarted = resolve;
	});
	const store = await loadStashStore(
		paths,
		Date.now,
		() =>
			new Promise<void>((_resolve, reject) => {
				rejectWrite = reject;
				signalWriteStarted?.();
			}),
	);
	const ui = fakeUi();

	const popping = doRestore({ ui, store, paths });
	await writeStarted;
	ui.editorText = "new typing";
	rejectWrite?.(new Error("write failed"));
	await assert.rejects(() => popping, /write failed/);

	assert.equal(ui.editorText, "new typing");
	assert.equal(store.entryCount, 1);
});

test("notifications sanitize untrusted selectors before terminal display", async () => {
	const store = await loadStashStore(resolveStashPaths("/safe-notification", env.baseDir()));
	const paths = resolveStashPaths("/safe-notification", env.baseDir());
	const ui = fakeUi();

	await doRestore({ ui, store, paths }, "missing\u001b[2J\u202e");

	const notification = ui.notifs.at(-1)?.message ?? "";
	assert.equal(notification.includes("\u001b"), false);
	assert.equal(notification.includes("\u202e"), false);
	assert.ok(notification.includes("missing"));
});

test("doRestore warns when selector matches nothing", async () => {
	const store = await loadStashStore(resolveStashPaths("/repo", env.baseDir()));
	const paths = resolveStashPaths("/repo", env.baseDir());
	const ui = fakeUi();

	await doRestore({ ui, store, paths }, "999");

	assert.ok(ui.notifs.some((n) => n.type === "warning"));
});

test("doRestore finalizes the restore intent when an abort fires after the durable removal", async () => {
	const paths = resolveStashPaths("/restore-abort", env.baseDir());
	const seed = await loadStashStore(paths);
	await seed.add({ text: "restore me" });
	const controller = new AbortController();
	const store = await loadStashStore(paths, Date.now, async (filePath, file) => {
		const outcome = await writeStashFile(filePath, file);
		if (file.entries.length === 0) controller.abort();
		return outcome;
	});
	const ui = fakeUi();

	await doRestore({ ui, store, paths }, undefined, controller.signal);

	assert.equal(ui.editorText, "restore me");
	assert.equal((await loadStashStore(paths)).entryCount, 0);
	assert.equal(existsSync(`${paths.stashFile}.intents`), false, "restore intent finalized");
	const reconciled = await loadStashStore(paths);
	await reconcileMutationIntents(paths, reconciled);
	assert.equal(reconciled.entryCount, 0, "reconciliation did not resurrect the restored draft");
});
