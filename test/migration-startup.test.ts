import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { installPiStash } from "../src/index.ts";
import { beginAddIntent, beginRestoreIntent } from "../src/intents.ts";
import { resolveLegacyStashPaths, resolveStashPaths } from "../src/paths.ts";
import { loadStashStore, STASH_SCHEMA_VERSION } from "../src/store.ts";
import {
	DEAD_PROCESS_ID,
	extensionHarness,
	fakeUi,
	STASH_COMMAND_NAMES,
	useIndexTestEnv,
} from "./index-harness.ts";
import { seedEmptyScopeStash, seedUnsupportedFutureStash } from "./lock-test-fixture.ts";

const env = useIndexTestEnv();

test("unsupported schema stays unavailable across startup and every command", async () => {
	const { pi, handlers, commands } = extensionHarness();
	const cwd = "/future-schema";
	const legacyBaseDir = path.join(env.baseDir(), "legacy");
	const legacyPaths = resolveStashPaths(cwd, legacyBaseDir);
	await (await loadStashStore(legacyPaths)).add({ text: "legacy stays put" });
	const paths = resolveStashPaths(cwd, path.join(env.baseDir(), "pi-stash"));
	mkdirSync(path.dirname(paths.stashFile), { recursive: true });
	const futureVersion = STASH_SCHEMA_VERSION + 1;
	const original = seedUnsupportedFutureStash(paths, futureVersion);
	installPiStash(pi, { legacyBaseDir });
	const ui = fakeUi();
	const ctx = { cwd, mode: "tui", hasUI: true, ui };

	await handlers.get("session_start")?.({ type: "session_start" }, ctx);
	await handlers.get("session_start")?.({ type: "session_start" }, ctx);

	const unavailableReason = ui.notifs.at(-1)?.message ?? "";
	assert.ok(unavailableReason.includes(`schema version ${futureVersion}`));
	assert.ok(unavailableReason.includes(`supports schema versions through ${STASH_SCHEMA_VERSION}`));
	assert.ok(unavailableReason.toLowerCase().includes("upgrade"));
	assert.ok(unavailableReason.includes("export"));
	assert.ok(ui.widgets.get("pi-stash")?.some((line) => line.includes("unavailable")));
	for (const name of STASH_COMMAND_NAMES) {
		if (name === "stash-migrate") continue;
		await commands.get(name)?.handler("0", ctx);
		assert.equal(ui.notifs.at(-1)?.message, unavailableReason, name);
	}
	assert.equal(readFileSync(paths.stashFile, "utf8"), original);
	assert.equal((await loadStashStore(legacyPaths)).entries[0]?.text, "legacy stays put");
	assert.equal(readdirSync(path.dirname(paths.stashFile)).length, 1);
});

test("startup surfaces a migration conflict with file paths and removal guidance", async () => {
	const { pi, handlers } = extensionHarness();
	installPiStash(pi, { legacyBaseDir: path.join(env.baseDir(), "pi-stash") });
	const ui = fakeUi();
	const ctx = { cwd: "/conflict-scope", mode: "tui", hasUI: true, ui };
	const base = path.join(env.baseDir(), "pi-stash");
	const destination = resolveStashPaths(ctx.cwd, base);
	const legacy = resolveLegacyStashPaths(ctx.cwd, base);
	mkdirSync(base, { recursive: true });
	const currentFile = {
		schemaVersion: STASH_SCHEMA_VERSION,
		cwd: destination.sanitized,
		createdAt: 1,
		updatedAt: 1,
		entries: [{ id: "current-entry", text: "current draft", createdAt: 1 }],
		restoredAssetLeases: [],
		pendingAssetCleanup: [],
	};
	writeFileSync(destination.stashFile, JSON.stringify(currentFile), { mode: 0o600 });
	writeFileSync(
		legacy.stashFile,
		JSON.stringify({
			schemaVersion: STASH_SCHEMA_VERSION,
			cwd: legacy.sanitized,
			createdAt: 1,
			updatedAt: 1,
			entries: [{ id: "legacy-entry", text: "legacy draft", createdAt: 1 }],
			restoredAssetLeases: [],
			pendingAssetCleanup: [],
		}),
		{ mode: 0o600 },
	);

	await handlers.get("session_start")?.({ type: "session_start" }, ctx);

	const reason = ui.notifs.at(-1)?.message ?? "";
	assert.ok(reason.includes("pi-stash unavailable"), reason);
	assert.ok(reason.includes(legacy.stashFile), reason);
	assert.ok(reason.includes(destination.stashFile), reason);
	assert.match(reason, /remove/i);
	assert.match(reason, /reload/i);
	assert.equal(readFileSync(destination.stashFile, "utf8"), JSON.stringify(currentFile));
	assert.equal(existsSync(legacy.stashFile), true);
});

test("startup hints /stash-migrate when any legacy scope conflicts", async () => {
	const { pi, handlers } = extensionHarness();
	const legacyBaseDir = path.join(env.baseDir(), "legacy");
	installPiStash(pi, { legacyBaseDir });
	const conflicted = resolveStashPaths("/conflicted/scope", legacyBaseDir);
	mkdirSync(legacyBaseDir, { recursive: true });
	seedEmptyScopeStash(conflicted);
	const destination = resolveStashPaths("/conflicted/scope", path.join(env.baseDir(), "pi-stash"));
	mkdirSync(path.dirname(destination.stashFile), { recursive: true });
	seedEmptyScopeStash(destination);

	const ui = fakeUi();
	const ctx = { cwd: "/clean/scope", mode: "tui", hasUI: true, ui };
	await handlers.get("session_start")?.({ type: "session_start" }, ctx);

	const hint = ui.notifs.find(({ message }) => message.includes("/stash-migrate"));
	assert.ok(hint, JSON.stringify(ui.notifs));
	assert.match(hint?.message ?? "", /1 legacy stash conflict/);
});

test("an unavailable session runs /stash-migrate without moving conflicting state", async () => {
	const { pi, handlers, commands } = extensionHarness();
	const legacyBaseDir = path.join(env.baseDir(), "legacy");
	installPiStash(pi, { legacyBaseDir });
	const ui = fakeUi();
	const ctx = { cwd: "/conflict-scope", mode: "tui", hasUI: true, ui };
	const legacy = resolveLegacyStashPaths(ctx.cwd, legacyBaseDir);
	mkdirSync(legacyBaseDir, { recursive: true });
	seedEmptyScopeStash(legacy);
	const destination = resolveStashPaths(ctx.cwd, path.join(env.baseDir(), "pi-stash"));
	mkdirSync(path.dirname(destination.stashFile), { recursive: true });
	seedEmptyScopeStash(destination);

	await handlers.get("session_start")?.({ type: "session_start" }, ctx);
	assert.ok(
		ui.notifs.at(-1)?.message?.includes("destination conflicts") ?? false,
		ui.notifs.at(-1)?.message ?? "",
	);

	await commands.get("stash-migrate")?.handler("", ctx);

	assert.equal(existsSync(legacy.stashFile), true);
	assert.equal(existsSync(`${legacy.stashFile}.migrate-conflict`), false);
	assert.equal(existsSync(destination.stashFile), true);
	assert.ok(ui.notifs.some(({ message }) => message.includes("skipped 1 for manual review")));
	assert.ok(
		ui.notifs.at(-1)?.message?.includes("/reload") ?? false,
		ui.notifs.at(-1)?.message ?? "",
	);
	await commands.get("stash")?.handler("blocked", ctx);
	assert.ok(ui.notifs.at(-1)?.message?.includes("destination conflicts") ?? false);
});

test("an unsupported session cannot leak the previous scope's unavailable reason", async () => {
	const { pi, handlers, commands } = extensionHarness();
	const unavailableCwd = "/future-then-unsupported";
	const paths = resolveStashPaths(unavailableCwd, path.join(env.baseDir(), "pi-stash"));
	mkdirSync(path.dirname(paths.stashFile), { recursive: true });
	seedUnsupportedFutureStash(paths);
	installPiStash(pi, { legacyBaseDir: path.join(env.baseDir(), "legacy") });
	const unavailableUi = fakeUi();
	await handlers.get("session_start")?.(
		{},
		{
			cwd: unavailableCwd,
			mode: "tui",
			hasUI: true,
			ui: unavailableUi,
		},
	);
	assert.ok(unavailableUi.notifs.at(-1)?.message.includes("schema version"));

	const unsupportedUi = fakeUi({ editorText: "untouched" });
	const unsupportedContext = {
		cwd: "/rpc-session",
		mode: "rpc",
		hasUI: true,
		ui: unsupportedUi,
	};
	await handlers.get("session_start")?.({}, unsupportedContext);
	await commands.get("stash")?.handler("", unsupportedContext);

	assert.equal(unsupportedUi.editorText, "untouched");
	assert.equal(unsupportedUi.notifs.at(-1)?.message, "pi-stash is not ready yet");
});

test("session startup retries durable asset cleanup", async () => {
	const { pi, handlers } = extensionHarness();
	const cwd = "/cleanup-retry";
	const paths = resolveStashPaths(cwd, path.join(env.baseDir(), "pi-stash"));
	const seed = await loadStashStore(paths);
	const entry = await seed.add({ text: "removed", assetCount: 1 });
	mkdirSync(paths.assetDir(entry.id), { recursive: true });
	writeFileSync(path.join(paths.assetDir(entry.id), "00-a.png"), "x");
	await seed.drop(entry.id);

	installPiStash(pi, { legacyBaseDir: path.join(env.baseDir(), "legacy") });
	const ui = fakeUi();
	const ctx = { cwd, mode: "tui", hasUI: true, ui };
	await handlers.get("session_start")?.({ type: "session_start" }, ctx);

	assert.equal(existsSync(paths.assetDir(entry.id)), false);
	assert.deepEqual((await loadStashStore(paths)).pendingAssetCleanupIds, []);
	await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
});

test("session startup migrates the exact legacy worktree scope", async () => {
	const { pi, handlers } = extensionHarness();
	const agentDir = path.join(env.baseDir(), "configured-agent");
	const legacyBaseDir = path.join(env.baseDir(), "legacy", "pi-stash");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const cwd = "/legacy-migration";
	const legacyPaths = resolveStashPaths(cwd, legacyBaseDir);
	const legacy = await loadStashStore(legacyPaths);
	await legacy.add({ text: "legacy draft" });

	installPiStash(pi, { legacyBaseDir });
	const ui = fakeUi();
	const ctx = { cwd, mode: "tui", hasUI: true, ui };
	await handlers.get("session_start")?.({ type: "session_start" }, ctx);

	const configuredPaths = resolveStashPaths(cwd, path.join(agentDir, "pi-stash"));
	assert.equal((await loadStashStore(configuredPaths)).entries[0]?.text, "legacy draft");
	assert.equal(existsSync(legacyPaths.stashFile), false);
	assert.ok(ui.notifs.some((notification) => notification.message.includes("Migrated")));
	await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
});

test("session startup reports a legacy migration conflict and stays inactive", async () => {
	const { pi, handlers } = extensionHarness();
	const agentDir = path.join(env.baseDir(), "configured-agent");
	const legacyBaseDir = path.join(env.baseDir(), "legacy", "pi-stash");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const cwd = "/legacy-conflict";
	await (await loadStashStore(resolveStashPaths(cwd, legacyBaseDir))).add({ text: "legacy" });
	await (await loadStashStore(resolveStashPaths(cwd, path.join(agentDir, "pi-stash")))).add({
		text: "configured",
	});

	installPiStash(pi, { legacyBaseDir });
	const ui = fakeUi();
	const ctx = { cwd, mode: "tui", hasUI: true, ui };
	await handlers.get("session_start")?.({ type: "session_start" }, ctx);

	assert.ok(
		ui.notifs.some(
			(notification) =>
				notification.type === "error" && notification.message.includes("destination conflicts"),
		),
	);
	assert.equal(ui.widgets.has("pi-stash"), false);
});

test("session startup reconciles interrupted add and restore mutations", async () => {
	const { pi, handlers } = extensionHarness();
	const agentDir = path.join(env.baseDir(), "configured-agent");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const cwd = "/intent-recovery";
	const paths = resolveStashPaths(cwd, path.join(agentDir, "pi-stash"));
	const store = await loadStashStore(paths);
	const restored = await store.add({ text: "restore me" });
	const deadOwner = {
		pid: DEAD_PROCESS_ID,
		host: hostname(),
		startedAt: Date.now(),
		token: "dead-session",
		generation: "dead-generation",
	};
	await beginRestoreIntent(paths, restored, deadOwner);
	await store.pop(restored.id);
	const abandonedId = "abandoned-add";
	await beginAddIntent(paths, abandonedId, deadOwner);
	mkdirSync(paths.assetDir(abandonedId), { recursive: true });
	writeFileSync(path.join(paths.assetDir(abandonedId), "00-image.png"), "image");

	installPiStash(pi, { legacyBaseDir: path.join(env.baseDir(), "legacy") });
	const ui = fakeUi();
	const ctx = { cwd, mode: "tui", hasUI: true, ui };
	await handlers.get("session_start")?.({ type: "session_start" }, ctx);

	assert.equal((await loadStashStore(paths)).entries[0]?.text, "restore me");
	assert.equal(existsSync(paths.assetDir(abandonedId)), false);
	assert.ok(ui.notifs.some((notification) => notification.message.includes("Recovered")));
	await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
});
