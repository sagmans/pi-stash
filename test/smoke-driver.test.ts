import { strict as assert } from "node:assert";
import test from "node:test";

import installSmokeDriver from "../scripts/smoke/driver.ts";

const EXPECTED_EXTENSION = "/tmp/pi-stash-package/index.ts";
const IMAGE_PATH = "/tmp/pi-clipboard-00000000-0000-4000-8000-000000000001.png";
const CANARY = "PI_STASH_SMOKE_DRAFT_7E4A9C2D";
const STASH_READY_MARKER = "PI_STASH_SMOKE_STASH_READY";
const CLEANUP_READY_MARKER = "PI_STASH_SMOKE_CLEANUP_READY";
const RETIRED_COMMAND_NAME = "stash-restore";
const EXPECTED_COMMAND_NAMES = [
	"stash",
	"stash-pop",
	"stash-list",
	"stash-drop",
	"stash-apply",
	"stash-clear",
	"stash-migrate",
	"stash-cleanup-images",
] as const;

type Listener = (payload?: unknown) => void;
type SessionHandler = (event: unknown, context: unknown) => void | Promise<void>;

class FakeEvents {
	readonly listeners = new Map<string, Set<Listener>>();

	on(name: string, listener: Listener): () => void {
		const listeners = this.listeners.get(name) ?? new Set<Listener>();
		listeners.add(listener);
		this.listeners.set(name, listeners);
		return () => listeners.delete(listener);
	}

	emit(name: string, payload?: unknown): void {
		for (const listener of this.listeners.get(name) ?? []) listener(payload);
	}
}

function withSmokeEnvironment(phase: "stash" | "pop", run: () => Promise<void>): Promise<void> {
	const original = { ...process.env };
	Object.assign(process.env, {
		PI_STASH_SMOKE_PHASE: phase,
		PI_STASH_SMOKE_EXTENSION: EXPECTED_EXTENSION,
		PI_STASH_SMOKE_IMAGE: IMAGE_PATH,
		PI_STASH_SMOKE_CANARY: CANARY,
	});
	return run().finally(() => {
		for (const name of Object.keys(process.env)) {
			if (!(name in original)) delete process.env[name];
		}
		Object.assign(process.env, original);
	});
}

function createPi(
	commandPath = EXPECTED_EXTENSION,
	commandNames: readonly string[] = EXPECTED_COMMAND_NAMES,
) {
	const events = new FakeEvents();
	const handlers = new Map<string, SessionHandler>();
	const pi = {
		events,
		getCommands: () =>
			commandNames.map((name) => ({
				name,
				source: "extension",
				sourceInfo: { path: commandPath },
			})),
		on: (name: string, handler: SessionHandler) => {
			handlers.set(name, handler);
		},
	};
	installSmokeDriver(pi as never);
	return { events, handlers };
}

async function runSmokeSession(
	mode: "stash" | "pop",
	options: {
		commandPath?: string;
		commandNames?: readonly string[];
		initialEditor?: string;
		beforeWait?: (setEditor: (text: string) => void) => void;
	} = {},
): Promise<{
	editor: string;
	notifications: string[];
	widgets: Array<[string, string[] | undefined]>;
	shutdown: () => Promise<void>;
}> {
	let editor = options.initialEditor ?? "";
	const notifications: string[] = [];
	const widgets: Array<[string, string[] | undefined]> = [];
	let shutdown: () => Promise<void> = async () => {};
	await withSmokeEnvironment(mode, async () => {
		const { handlers } = createPi(options.commandPath, options.commandNames);
		shutdown = async () => {
			await handlers.get("session_shutdown")?.({}, {});
		};
		await handlers.get("session_start")?.(
			{},
			{
				mode: "tui",
				hasUI: true,
				ui: {
					getEditorText: () => editor,
					setEditorText: (text: string) => {
						editor = text;
					},
					notify: (message: string) => notifications.push(message),
					setWidget: (key: string, content: string[] | undefined) => {
						widgets.push([key, content]);
					},
				},
			},
		);
		options.beforeWait?.((text) => {
			editor = text;
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
	});
	return { editor, notifications, widgets, shutdown };
}

test("smoke driver seeds a synthetic draft for native shortcut dispatch", async () => {
	const result = await runSmokeSession("stash", {
		beforeWait: (setEditor) => setEditor(""),
	});

	assert.deepEqual(result.notifications, [STASH_READY_MARKER, "PI_STASH_SMOKE_STASHED"]);
	assert.deepEqual(result.widgets, [
		["pi-stash-smoke", [STASH_READY_MARKER]],
		["pi-stash-smoke", ["PI_STASH_SMOKE_STASHED"]],
	]);
	await result.shutdown();
	assert.deepEqual(result.widgets.at(-1), ["pi-stash-smoke", undefined]);
});

test("smoke driver clears the popped editor before packaged image cleanup", async () => {
	const result = await runSmokeSession("pop", {
		beforeWait: (setEditor) => setEditor(`Synthetic smoke draft\n${CANARY}\n${IMAGE_PATH}`),
	});

	assert.equal(result.editor, "");
	assert.ok(result.notifications.includes(CLEANUP_READY_MARKER));
	assert.deepEqual(result.widgets.at(-1), ["pi-stash-smoke", [CLEANUP_READY_MARKER]]);
	await result.shutdown();
	assert.deepEqual(result.widgets.at(-1), ["pi-stash-smoke", undefined]);
});

test("smoke driver fails closed when commands do not come from the packaged entry point", async () => {
	const result = await runSmokeSession("pop", { commandPath: "/tmp/checkout/index.ts" });

	assert.deepEqual(result.notifications, ["PI_STASH_SMOKE_FAILED"]);
});

test("smoke driver rejects retired packaged commands outside the exact surface", async () => {
	const result = await runSmokeSession("pop", {
		commandPath: EXPECTED_EXTENSION,
		commandNames: [...EXPECTED_COMMAND_NAMES, RETIRED_COMMAND_NAME],
	});

	assert.deepEqual(result.notifications, ["PI_STASH_SMOKE_FAILED"]);
});
