import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "node:test";

import { getKeybindings } from "@earendil-works/pi-tui";
import type { ExtensionAPI, StashKeybindings, PiUi as StashUi } from "../src/host.ts";
import type { StashOverlayComponent } from "../src/overlay.ts";

export const PNG_BYTES = Buffer.from("89504e470d0a1a0a", "hex");
export const DEAD_PROCESS_ID = 2_147_483_647;
export const CUSTOM_KEY_GLYPHS: Readonly<Record<string, string>> = {
	"tui.select.down": "J",
	"tui.select.confirm": "R",
	"tui.select.cancel": "Q",
};
export const CUSTOM_KEY_LABELS: Readonly<Record<string, string>> = {
	"tui.select.up": "k",
	"tui.select.down": "j",
	"tui.select.confirm": "r",
	"tui.select.cancel": "q",
	"tui.input.tab": "p",
	"tui.select.pageUp": "u",
	"tui.select.pageDown": "n",
};
export const CUSTOM_KEYBINDINGS = {
	matches: (data: string, action: string) => CUSTOM_KEY_GLYPHS[action] === data,
	getKeys: (action: string) => [CUSTOM_KEY_LABELS[action] ?? action],
} as StashKeybindings;
export const STASH_COMMAND_NAMES = [
	"stash",
	"stash-pop",
	"stash-list",
	"stash-drop",
	"stash-apply",
	"stash-clear",
	"stash-migrate",
	"stash-cleanup-images",
] as const;

export type FakeUiOptions = {
	editorText?: string;
	confirmResult?: boolean;
	widgetWidth?: number;
};

export type FakeUi = StashUi & {
	widgets: Map<string, string[] | undefined>;
	notifs: Array<{ message: string; type?: string }>;
	editorText: string;
};

export function fakeUi(options: FakeUiOptions = {}): FakeUi {
	const widgets = new Map<string, string[] | undefined>();
	const notifs: Array<{ message: string; type?: string }> = [];
	const confirmResult = options.confirmResult ?? true;
	const widgetWidth = options.widgetWidth ?? 80;
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
	const state: FakeUi = {
		editorText: options.editorText ?? "",
		widgets,
		notifs,
		notify: (message, type) => notifs.push({ message, type }),
		confirm: async () => confirmResult,
		getEditorText: () => state.editorText,
		setEditorText: (text) => {
			state.editorText = text;
		},
		setWidget: (key, content) => {
			if (content === undefined) {
				widgets.delete(key);
				return;
			}
			const widgetContent = content as unknown;
			if (typeof widgetContent === "function") {
				const component = widgetContent(undefined, theme) as {
					render(width: number): string[];
				};
				widgets.set(key, component.render(widgetWidth));
				return;
			}
			widgets.set(key, content as string[]);
		},
		theme,
		custom: async () => undefined,
	};
	return state;
}

export type RegisteredCommand = {
	description: string;
	handler(args: unknown, ctx: unknown): unknown;
};

export type RegisteredShortcut = {
	description: string;
	handler(ctx: unknown): unknown;
};

export type ExtensionHandler = (event: unknown, ctx: unknown) => unknown;

export function extensionHarness(): {
	pi: ExtensionAPI;
	handlers: Map<string, ExtensionHandler>;
	commands: Map<string, RegisteredCommand>;
	shortcuts: Map<string, RegisteredShortcut>;
} {
	const handlers = new Map<string, ExtensionHandler>();
	const commands = new Map<string, RegisteredCommand>();
	const shortcuts = new Map<string, RegisteredShortcut>();
	const pi = {
		on(event: string, handler: ExtensionHandler): void {
			handlers.set(event, handler);
		},
		registerCommand(name: string, command: RegisteredCommand): void {
			commands.set(name, command);
		},
		registerShortcut(shortcut: string, definition: RegisteredShortcut): void {
			shortcuts.set(shortcut, definition);
		},
	} as unknown as ExtensionAPI;
	return { pi, handlers, commands, shortcuts };
}

export function captureOverlay(
	ui: StashUi,
	keybindings: StashKeybindings = getKeybindings(),
): Promise<StashOverlayComponent> {
	return new Promise((opened) => {
		ui.custom = (factory) =>
			new Promise((done) => {
				const overlay = factory({ requestRender: () => {} }, undefined, keybindings, done);
				opened(overlay as StashOverlayComponent);
			});
	});
}

export function useIndexTestEnv(): {
	baseDir: () => string;
	clipboardImage: () => string;
} {
	let currentBaseDir = "";
	let previousAgentDir: string | undefined;
	let previousHome: string | undefined;
	const directTempImages: string[] = [];

	beforeEach(() => {
		currentBaseDir = mkdtempSync(path.join(tmpdir(), "pi-stash-index-"));
		directTempImages.length = 0;
		previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		previousHome = process.env.HOME;
		process.env.PI_CODING_AGENT_DIR = currentBaseDir;
		process.env.HOME = currentBaseDir;
	});

	afterEach(() => {
		rmSync(currentBaseDir, { recursive: true, force: true });
		for (const image of directTempImages) rmSync(image, { force: true });
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
	});

	return {
		baseDir: () => currentBaseDir,
		clipboardImage: () => {
			const image = path.join(tmpdir(), `pi-clipboard-${randomUUID()}.png`);
			writeFileSync(image, PNG_BYTES);
			directTempImages.push(image);
			return image;
		},
	};
}
