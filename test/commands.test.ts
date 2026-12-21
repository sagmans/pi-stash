import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";
import install from "../index.ts";
import { SHIPPED_STASH_CONFIG } from "../src/config.ts";
import { formatKeyText } from "../src/host.ts";
import { installPiStash } from "../src/index.ts";
import { resolveStashPaths } from "../src/paths.ts";
import { refreshWidget } from "../src/stash-cleanup.ts";
import { loadStashStore } from "../src/store.ts";
import { extensionHarness, fakeUi, STASH_COMMAND_NAMES, useIndexTestEnv } from "./index-harness.ts";

const env = useIndexTestEnv();

test("default native shortcuts dispatch stash and list actions", async () => {
	const { pi, handlers, shortcuts } = extensionHarness();
	installPiStash(pi, { legacyBaseDir: path.join(env.baseDir(), "legacy") });
	assert.deepEqual(
		[...shortcuts.keys()],
		[SHIPPED_STASH_CONFIG.keybindings.stash, SHIPPED_STASH_CONFIG.keybindings.list],
	);

	const cwd = "/default-native-shortcuts";
	const ui = fakeUi({ editorText: "draft from editor" });
	let listOpened = 0;
	ui.custom = async () => {
		listOpened += 1;
		return undefined;
	};
	const ctx = { cwd, mode: "tui", hasUI: true, ui };
	await handlers.get("session_start")?.({}, ctx);
	await shortcuts.get(SHIPPED_STASH_CONFIG.keybindings.stash)?.handler(ctx);

	const paths = resolveStashPaths(cwd, path.join(env.baseDir(), "pi-stash"));
	assert.equal((await loadStashStore(paths)).entries[0]?.text, "draft from editor");
	assert.equal(ui.editorText, "");
	await shortcuts.get(SHIPPED_STASH_CONFIG.keybindings.list)?.handler(ctx);
	assert.equal(listOpened, 1);
	await handlers.get("session_shutdown")?.({}, ctx);
});

test("custom native shortcuts dispatch stash and list actions", async () => {
	const configDir = path.join(env.baseDir(), "pi-stash");
	mkdirSync(configDir);
	writeFileSync(
		path.join(configDir, "config.json"),
		JSON.stringify({ keybindings: { stash: "alt+s", list: "alt+l" } }),
	);
	const { pi, handlers, shortcuts } = extensionHarness();
	await install(pi);
	assert.deepEqual([...shortcuts.keys()], ["alt+s", "alt+l"]);

	const cwd = "/custom-native-shortcuts";
	const ui = fakeUi({ editorText: "custom shortcut draft" });
	let listOpened = 0;
	ui.custom = async () => {
		listOpened += 1;
		return undefined;
	};
	const ctx = { cwd, mode: "tui", hasUI: true, ui };
	await handlers.get("session_start")?.({}, ctx);
	await shortcuts.get("alt+s")?.handler(ctx);
	await shortcuts.get("alt+l")?.handler(ctx);

	const paths = resolveStashPaths(cwd, configDir);
	assert.equal((await loadStashStore(paths)).entries[0]?.text, "custom shortcut draft");
	assert.equal(ui.editorText, "");
	assert.equal(listOpened, 1);
	await handlers.get("session_shutdown")?.({}, ctx);
});

test("extension reload reapplies changed shortcut config", async () => {
	const configDir = path.join(env.baseDir(), "pi-stash");
	mkdirSync(configDir);
	const configPath = path.join(configDir, "config.json");
	writeFileSync(configPath, JSON.stringify({ keybindings: { stash: "alt+s", list: "alt+l" } }));
	const first = extensionHarness();
	await install(first.pi);

	writeFileSync(configPath, JSON.stringify({ keybindings: { stash: "ctrl+a", list: "ctrl+b" } }));
	const reloaded = extensionHarness();
	await install(reloaded.pi);

	assert.deepEqual([...first.shortcuts.keys()], ["alt+s", "alt+l"]);
	assert.deepEqual([...reloaded.shortcuts.keys()], ["ctrl+a", "ctrl+b"]);
});

test("invalid config fails before partial extension registration", async () => {
	const configDir = path.join(env.baseDir(), "pi-stash");
	mkdirSync(configDir);
	writeFileSync(path.join(configDir, "config.json"), "{ malformed");
	const { pi, handlers, commands, shortcuts } = extensionHarness();

	await assert.rejects(() => install(pi), /invalid pi-stash config/iu);
	assert.equal(handlers.size, 0);
	assert.equal(commands.size, 0);
	assert.equal(shortcuts.size, 0);
});

test("slash stash persists its argument without reading or clearing the editor", async () => {
	const { pi, handlers, commands } = extensionHarness();
	installPiStash(pi, { legacyBaseDir: path.join(env.baseDir(), "legacy") });
	const cwd = "/slash-draft";
	const ui = fakeUi({ editorText: "unrelated editor text" });
	const ctx = { cwd, mode: "tui", hasUI: true, ui };
	await handlers.get("session_start")?.({}, ctx);

	await commands.get("stash")?.handler("draft from argument", ctx);
	const paths = resolveStashPaths(cwd, path.join(env.baseDir(), "pi-stash"));
	assert.equal((await loadStashStore(paths)).entries[0]?.text, "draft from argument");
	assert.equal(ui.editorText, "unrelated editor text");

	await commands.get("stash")?.handler("  spaced draft  ", ctx);
	assert.equal((await loadStashStore(paths)).entries[0]?.text, "  spaced draft  ");
	assert.equal(ui.editorText, "unrelated editor text");

	await commands.get("stash")?.handler(undefined, ctx);
	await commands.get("stash")?.handler(" \t ", ctx);
	assert.equal((await loadStashStore(paths)).entryCount, 2);
	assert.equal(ui.editorText, "unrelated editor text");
	assert.deepEqual(ui.notifs.at(-1), {
		message: "Usage: /stash <draft>",
		type: "warning",
	});
	await handlers.get("session_shutdown")?.({}, ctx);
});

test("registers the exact stash command surface", async () => {
	const { pi, commands } = extensionHarness();
	await install(pi);

	assert.deepEqual([...commands.keys()], [...STASH_COMMAND_NAMES]);
});

test("slash stash apply uses the selected draft without removing it", async () => {
	const { pi, handlers, commands } = extensionHarness();
	await install(pi);
	const ui = fakeUi();
	const ctx = { cwd: "/apply-command", mode: "tui", hasUI: true, ui };
	const paths = resolveStashPaths(ctx.cwd, path.join(env.baseDir(), "pi-stash"));
	const store = await loadStashStore(paths);
	await store.add({ text: "older draft" });
	await store.add({ text: "newer draft" });
	await handlers.get("session_start")?.({ type: "session_start" }, ctx);

	await commands.get("stash-apply")?.handler("1", ctx);

	assert.equal(ui.editorText, "older draft");
	assert.equal((await loadStashStore(paths)).entryCount, 2);
	assert.ok(ui.notifs.some(({ message }) => message === "Applied [1]"));
	await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
});

test("slash stash pop removes the selected draft", async () => {
	const { pi, handlers, commands } = extensionHarness();
	await install(pi);
	const ui = fakeUi();
	const ctx = { cwd: "/pop-command", mode: "tui", hasUI: true, ui };
	const paths = resolveStashPaths(ctx.cwd, path.join(env.baseDir(), "pi-stash"));
	const store = await loadStashStore(paths);
	await store.add({ text: "older draft" });
	await store.add({ text: "newer draft" });
	await handlers.get("session_start")?.({ type: "session_start" }, ctx);

	await commands.get("stash-pop")?.handler("1", ctx);

	assert.equal(ui.editorText, "older draft");
	const reopened = await loadStashStore(paths);
	assert.equal(reopened.entryCount, 1);
	assert.equal(reopened.entries[0]?.text, "newer draft");
	await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
});

test("registered commands execute the documented stash workflows", async () => {
	const { pi, handlers, commands } = extensionHarness();
	await install(pi);
	assert.deepEqual([...commands.keys()], [...STASH_COMMAND_NAMES]);
	const ui = fakeUi({ editorText: "unrelated editor draft" });
	let listOpened = 0;
	ui.custom = async () => {
		listOpened += 1;
		return undefined;
	};
	const ctx = { cwd: "/command-contract", mode: "tui", hasUI: true, ui };
	const paths = resolveStashPaths(ctx.cwd, path.join(env.baseDir(), "pi-stash"));
	await handlers.get("session_start")?.({ type: "session_start" }, ctx);

	await commands.get("stash")?.handler("saved through command", ctx);
	assert.equal(ui.editorText, "unrelated editor draft");
	assert.equal((await loadStashStore(paths)).entries[0]?.text, "saved through command");
	await commands.get("stash-list")?.handler("", ctx);
	assert.equal(listOpened, 1);

	await commands.get("stash-apply")?.handler("0", ctx);
	assert.equal(ui.editorText, "unrelated editor draft");
	assert.ok(ui.notifs.some(({ message }) => message.includes("Clear or stash")));
	ui.editorText = "";
	await commands.get("stash-apply")?.handler("0", ctx);
	assert.equal(ui.editorText, "saved through command");
	assert.equal((await loadStashStore(paths)).entryCount, 1);
	ui.editorText = "";
	await commands.get("stash-pop")?.handler("0", ctx);
	assert.equal(ui.editorText, "saved through command");
	assert.equal((await loadStashStore(paths)).entryCount, 0);

	ui.editorText = "";
	await commands.get("stash")?.handler("pop through command", ctx);
	await commands.get("stash-pop")?.handler("", ctx);
	assert.equal(ui.editorText, "pop through command");
	assert.equal((await loadStashStore(paths)).entryCount, 0);
	await commands.get("stash-pop")?.handler("", ctx);
	assert.ok(ui.notifs.at(-1)?.message.includes("No stashed drafts"));

	ui.editorText = "";
	await commands.get("stash")?.handler("drop through command", ctx);
	await commands.get("stash-drop")?.handler("missing", ctx);
	assert.ok(ui.notifs.at(-1)?.message.includes('No stash entry matching "missing"'));
	await commands.get("stash-drop")?.handler("0", ctx);
	assert.equal((await loadStashStore(paths)).entryCount, 0);
	await commands.get("stash-cleanup-images")?.handler("", ctx);
	assert.equal(
		ui.notifs.at(-1)?.message,
		"Asset cleanup: removed 0, retained 0, removal failed 0, acknowledgement failed 0",
	);

	await commands.get("stash")?.handler("clear through command", ctx);
	await commands.get("stash-clear")?.handler("", ctx);
	assert.equal((await loadStashStore(paths)).entryCount, 0);

	await commands.get("stash")?.handler("migrate through command", ctx);
	await commands.get("stash-migrate")?.handler("", ctx);
	assert.ok(ui.notifs.at(-1)?.message.startsWith("Stash migration: migrated"));
	await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
});

test("command help states selectors, editor prerequisites, and destructive effects", () => {
	const { pi, commands } = extensionHarness();
	installPiStash(pi);

	assert.match(commands.get("stash")?.description ?? "", /draft supplied.*without changing/iu);
	assert.match(commands.get("stash-pop")?.description ?? "", /index-or-id.*empty editor.*remove/iu);
	assert.match(commands.get("stash-list")?.description ?? "", /search.*empty editor/iu);
	assert.match(commands.get("stash-drop")?.description ?? "", /permanently.*index-or-id/iu);
	assert.match(
		commands.get("stash-apply")?.description ?? "",
		/index-or-id.*empty editor.*without removing/iu,
	);
	assert.match(commands.get("stash-clear")?.description ?? "", /confirm.*every/iu);
	assert.match(commands.get("stash-migrate")?.description ?? "", /legacy.*manual review/iu);
	assert.match(
		commands.get("stash-cleanup-images")?.description ?? "",
		/unreferenced.*images.*editor/iu,
	);
});

test("omp-shaped sessions without a mode field execute stash commands", async () => {
	const { pi, handlers, commands } = extensionHarness();
	installPiStash(pi, { isTerminal: true, legacyBaseDir: path.join(env.baseDir(), "legacy") });
	const ui = fakeUi({ editorText: "unrelated omp editor draft" });
	const ctx = { cwd: "/omp-contract", hasUI: true, ui };
	const paths = resolveStashPaths(ctx.cwd, path.join(env.baseDir(), "pi-stash"));
	await handlers.get("session_start")?.({ type: "session_start" }, ctx);

	await commands.get("stash")?.handler("omp draft", ctx);
	assert.equal(ui.editorText, "unrelated omp editor draft");
	assert.equal((await loadStashStore(paths)).entries[0]?.text, "omp draft");

	ui.editorText = "";
	await commands.get("stash-pop")?.handler("", ctx);
	assert.equal(ui.editorText, "omp draft");
	assert.equal((await loadStashStore(paths)).entryCount, 0);
	await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
});

test("mode-less sessions without a terminal reject destructive commands", async () => {
	const { pi, handlers, commands } = extensionHarness();
	installPiStash(pi, { isTerminal: false });
	const ui = fakeUi({ editorText: "acp draft" });
	const ctx = { cwd: "/acp-contract", hasUI: true, ui };
	const paths = resolveStashPaths(ctx.cwd, path.join(env.baseDir(), "pi-stash"));
	await handlers.get("session_start")?.({ type: "session_start" }, ctx);

	await commands.get("stash")?.handler("", ctx);

	assert.equal(ui.editorText, "acp draft", "no command may touch the editor");
	assert.ok(ui.notifs.some(({ message }) => message.includes("not ready")));
	assert.equal(existsSync(paths.stashFile), false, "no storage may be created");
});

test("refreshWidget populates with entries and clears when empty", async () => {
	const store = await loadStashStore(resolveStashPaths("/repo", env.baseDir()));
	const ui = fakeUi();
	refreshWidget(ui, store);
	assert.equal(ui.widgets.has("pi-stash"), false);

	await store.add({ text: "x" });
	refreshWidget(ui, store);
	assert.ok(ui.widgets.has("pi-stash"));
});

test("refreshWidget renders every row within the current terminal width", async () => {
	const store = await loadStashStore(resolveStashPaths("/narrow-widget", env.baseDir()));
	await store.add({ text: `${"界".repeat(30)} 🧑🏽‍💻` });
	const width = 12;
	const ui = fakeUi({ widgetWidth: width });

	refreshWidget(ui, store);

	assert.equal(
		ui.widgets.get("pi-stash")?.some((line) => visibleWidth(line) > width),
		false,
	);
});

test("session startup shows the configured list shortcut in the stash widget", async () => {
	const { pi, handlers } = extensionHarness();
	const cwd = "/binding-hint";
	const paths = resolveStashPaths(cwd, path.join(env.baseDir(), "pi-stash"));
	await (await loadStashStore(paths)).add({ text: "saved draft" });
	installPiStash(pi, { legacyBaseDir: path.join(env.baseDir(), "legacy") });
	const ui = fakeUi();
	const ctx = { cwd, mode: "tui", hasUI: true, ui };

	await handlers.get("session_start")?.({ type: "session_start" }, ctx);

	assert.ok(
		ui.widgets
			.get("pi-stash")?.[0]
			?.includes(`${formatKeyText(SHIPPED_STASH_CONFIG.keybindings.list)} to open`),
	);
	await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
});

test("duplicate extension instances expose one native handler per shortcut", async () => {
	const { pi, handlers, shortcuts } = extensionHarness();
	installPiStash(pi, { legacyBaseDir: path.join(env.baseDir(), "legacy-one") });
	const firstStart = handlers.get("session_start");
	const firstShutdown = handlers.get("session_shutdown");
	installPiStash(pi, { legacyBaseDir: path.join(env.baseDir(), "legacy-two") });
	const secondStart = handlers.get("session_start");
	const secondShutdown = handlers.get("session_shutdown");
	const ui = fakeUi({ editorText: "stash once" });
	const ctx = { cwd: "/duplicate-extension", mode: "tui", hasUI: true, ui };
	await firstStart?.({ type: "session_start" }, ctx);
	await secondStart?.({ type: "session_start" }, ctx);

	assert.equal(shortcuts.size, 2);
	await shortcuts.get(SHIPPED_STASH_CONFIG.keybindings.stash)?.handler(ctx);
	await firstShutdown?.({ type: "session_shutdown" }, ctx);
	await secondShutdown?.({ type: "session_shutdown" }, ctx);

	const paths = resolveStashPaths(ctx.cwd, path.join(env.baseDir(), "pi-stash"));
	assert.equal((await loadStashStore(paths)).entryCount, 1);
});

test("session replacement isolates queued work and widgets across worktrees", async () => {
	const { pi, handlers, shortcuts } = extensionHarness();
	installPiStash(pi, { legacyBaseDir: path.join(env.baseDir(), "legacy") });
	const firstUi = fakeUi({ editorText: "first worktree draft" });
	const firstContext = { cwd: "/first-worktree", mode: "tui", hasUI: true, ui: firstUi };
	await handlers.get("session_start")?.({}, firstContext);

	const firstStash = shortcuts.get(SHIPPED_STASH_CONFIG.keybindings.stash)?.handler(firstContext);
	const secondUi = fakeUi({ editorText: "second worktree draft" });
	const secondContext = { cwd: "/second-worktree", mode: "tui", hasUI: true, ui: secondUi };
	await handlers.get("session_start")?.({}, secondContext);
	await firstStash;

	assert.equal(firstUi.widgets.has("pi-stash"), false);
	await shortcuts.get(SHIPPED_STASH_CONFIG.keybindings.stash)?.handler(secondContext);
	const stashRoot = path.join(env.baseDir(), "pi-stash");
	assert.equal(
		(await loadStashStore(resolveStashPaths(firstContext.cwd, stashRoot))).entryCount,
		0,
	);
	assert.equal(
		(await loadStashStore(resolveStashPaths(secondContext.cwd, stashRoot))).entries[0]?.text,
		"second worktree draft",
	);
	await handlers.get("session_shutdown")?.({}, secondContext);
});

test("session shutdown cancels native shortcut operations that have not started", async () => {
	const { pi, handlers, shortcuts } = extensionHarness();
	installPiStash(pi, { legacyBaseDir: path.join(env.baseDir(), "legacy") });
	const ui = fakeUi({ editorText: "one draft" });
	const ctx = { cwd: "/queued-repo", mode: "tui", hasUI: true, ui };
	await handlers.get("session_start")?.({ type: "session_start" }, ctx);

	void shortcuts.get(SHIPPED_STASH_CONFIG.keybindings.stash)?.handler(ctx);
	void shortcuts.get(SHIPPED_STASH_CONFIG.keybindings.stash)?.handler(ctx);
	await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);

	const paths = resolveStashPaths(ctx.cwd, path.join(env.baseDir(), "pi-stash"));
	const store = await loadStashStore(paths);
	assert.equal(store.entryCount, 0);
	assert.equal(ui.widgets.has("pi-stash"), false);
});
