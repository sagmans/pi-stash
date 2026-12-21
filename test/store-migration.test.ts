import { strict as assert } from "node:assert";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { resolveStashPaths } from "../src/paths.ts";
import {
	loadStashStore,
	STASH_SCHEMA_VERSION,
	UnsupportedStashSchemaError,
	writeStashFile,
} from "../src/store.ts";
import {
	LEGACY_ENTRY_ID,
	LEGACY_SCHEMA_VERSION,
	seedUnsupportedFutureStash,
	writeLegacyStash,
} from "./lock-test-fixture.ts";

const FUTURE_SCHEMA_VERSION = STASH_SCHEMA_VERSION + 1;

let baseDir: string;
let counter = 0;

beforeEach(() => {
	baseDir = mkdtempSync(path.join(tmpdir(), "pi-stash-migration-test-"));
	counter = 0;
});

afterEach(() => {
	rmSync(baseDir, { recursive: true, force: true });
});

function clock(): number {
	counter += 1000;
	return counter;
}

test("clear keeps memory and disk unchanged when its write fails", async () => {
	const paths = resolveStashPaths("/failed-clear", baseDir);
	const seed = await loadStashStore(paths, clock);
	await seed.add({ text: "preserved" });
	const store = await loadStashStore(paths, clock, async () => {
		throw new Error("write failed");
	});

	await assert.rejects(() => store.clear(), /write failed/);

	assert.equal(store.entries[0]?.text, "preserved");
	assert.equal((await loadStashStore(paths, clock)).entries[0]?.text, "preserved");
});

test("clear reloads entries added by another store before returning asset ids", async () => {
	const paths = resolveStashPaths("/repo", baseDir);
	const first = await loadStashStore(paths, clock);
	const older = await first.add({ text: "older" });
	const stale = await loadStashStore(paths, clock);
	const newer = await first.add({ text: "newer" });

	const ids = await stale.clear();

	assert.deepEqual(new Set(ids), new Set([older.id, newer.id]));
	assert.equal(stale.entryCount, 0);
});

test("writes persist across store instances", async () => {
	const paths = resolveStashPaths("/repo", baseDir);
	const store = await loadStashStore(paths, clock);
	await store.add({ text: "persisted" });
	const reopened = await loadStashStore(paths, clock);
	assert.equal(reopened.entryCount, 1);
	assert.equal(reopened.entries[0]?.text, "persisted");
});

test("migrates populated schema v1 state without losing owned assets", async () => {
	const paths = resolveStashPaths("/legacy-populated", baseDir);
	mkdirSync(paths.assetDir(LEGACY_ENTRY_ID), { recursive: true });
	const assetPath = path.join(paths.assetDir(LEGACY_ENTRY_ID), "00-image.png");
	writeFileSync(assetPath, "synthetic-image");
	writeLegacyStash(paths, {
		entries: [
			{
				id: LEGACY_ENTRY_ID,
				text: `draft ${assetPath}`,
				createdAt: 1,
				message: "legacy note",
				assetCount: 1,
			},
		],
		pendingAssetCleanup: [LEGACY_ENTRY_ID, "stale-assets", "stale-assets"],
	});

	const store = await loadStashStore(paths, clock);
	const migrated = JSON.parse(readFileSync(paths.stashFile, "utf8"));

	assert.equal(migrated.schemaVersion, STASH_SCHEMA_VERSION);
	assert.equal(store.entries[0]?.id, LEGACY_ENTRY_ID);
	assert.equal(store.entries[0]?.label, "legacy note");
	assert.equal(store.entries[0]?.assetCount, 1);
	assert.deepEqual(store.pendingAssetCleanupIds, ["stale-assets"]);
	assert.equal(readFileSync(assetPath, "utf8"), "synthetic-image");
});

test("migrates empty schema v1 state with missing cleanup metadata", async () => {
	const paths = resolveStashPaths("/legacy-empty", baseDir);
	writeLegacyStash(paths);

	const store = await loadStashStore(paths, clock);
	const migrated = JSON.parse(readFileSync(paths.stashFile, "utf8"));

	assert.equal(store.entryCount, 0);
	assert.deepEqual(store.pendingAssetCleanupIds, []);
	assert.equal(migrated.schemaVersion, STASH_SCHEMA_VERSION);
	assert.deepEqual(migrated.pendingAssetCleanup, []);
});

test("retries schema v1 migration after an interrupted write", async () => {
	const paths = resolveStashPaths("/legacy-interrupted", baseDir);
	writeLegacyStash(paths, {
		entries: [{ id: LEGACY_ENTRY_ID, text: "preserved", createdAt: 1 }],
	});

	await assert.rejects(
		() =>
			loadStashStore(paths, clock, async () => {
				throw new Error("migration interrupted");
			}),
		/migration interrupted/,
	);
	assert.equal(
		JSON.parse(readFileSync(paths.stashFile, "utf8")).schemaVersion,
		LEGACY_SCHEMA_VERSION,
	);

	const recovered = await loadStashStore(paths, clock);
	assert.equal(recovered.entries[0]?.text, "preserved");
	assert.equal(
		JSON.parse(readFileSync(paths.stashFile, "utf8")).schemaVersion,
		STASH_SCHEMA_VERSION,
	);
});

test("schema v1 migration is idempotent after commit", async () => {
	const paths = resolveStashPaths("/legacy-idempotent", baseDir);
	writeLegacyStash(paths, {
		entries: [{ id: LEGACY_ENTRY_ID, text: "preserved", createdAt: 1 }],
	});

	await loadStashStore(paths, clock);
	const firstMigration = readFileSync(paths.stashFile, "utf8");
	await loadStashStore(paths, clock);

	assert.equal(readFileSync(paths.stashFile, "utf8"), firstMigration);
});

test("loads a committed schema v1 upgrade when the directory sync fails", async () => {
	const paths = resolveStashPaths("/legacy-sync-failure", baseDir);
	writeLegacyStash(paths, {
		entries: [{ id: LEGACY_ENTRY_ID, text: "preserved", createdAt: 1 }],
	});

	const loaded = await loadStashStore(paths, clock, async (filePath, file) => {
		await writeStashFile(filePath, file);
		return { committed: true, phase: "directory-sync", error: new Error("sync failed") };
	});

	assert.equal(loaded.entries[0]?.text, "preserved");
	assert.equal(
		JSON.parse(readFileSync(paths.stashFile, "utf8")).schemaVersion,
		STASH_SCHEMA_VERSION,
	);
	assert.match(loaded.takeDurabilityWarning() ?? "", /sync failed/u);
	assert.equal(loaded.takeDurabilityWarning(), undefined, "warning must be one-shot");
});

test("rejects schema v1 state with duplicate entry identifiers", async () => {
	const paths = resolveStashPaths("/legacy-duplicates", baseDir);
	writeLegacyStash(paths, {
		entries: [
			{ id: LEGACY_ENTRY_ID, text: "first", createdAt: 1 },
			{ id: LEGACY_ENTRY_ID, text: "second", createdAt: 2 },
		],
	});

	const store = await loadStashStore(paths, clock);

	assert.equal(store.entryCount, 0);
	assert.ok(readdirSync(baseDir).some((name) => name.includes(".corrupt-")));
});

test("stash file for another cwd key is quarantined", async () => {
	const paths = resolveStashPaths("/repo", baseDir);
	writeFileSync(
		paths.stashFile,
		JSON.stringify({
			schemaVersion: 1,
			cwd: "--other",
			createdAt: 1,
			updatedAt: 1,
			entries: [],
		}),
	);

	const store = await loadStashStore(paths, clock);

	assert.equal(store.entryCount, 0);
	assert.ok(readdirSync(baseDir).some((name) => name.includes(".corrupt-")));
});

test("unsupported future schema remains untouched and reports recovery guidance", async () => {
	const paths = resolveStashPaths("/repo", baseDir);
	const original = seedUnsupportedFutureStash(paths, FUTURE_SCHEMA_VERSION);

	for (let attempt = 0; attempt < 2; attempt += 1) {
		await assert.rejects(
			() => loadStashStore(paths, clock),
			(error: unknown) =>
				error instanceof UnsupportedStashSchemaError &&
				error.detectedVersion === FUTURE_SCHEMA_VERSION &&
				error.supportedVersion === STASH_SCHEMA_VERSION &&
				error.message.toLowerCase().includes("upgrade") &&
				error.message.includes("export"),
		);
	}

	assert.equal(readFileSync(paths.stashFile, "utf8"), original);
	assert.equal(
		readdirSync(baseDir).some((name) => name.includes(".corrupt-")),
		false,
	);
});

test("missing and malformed schema metadata is quarantined as corrupt", async () => {
	for (const [cwd, raw] of [
		["/missing-version", { cwd: "--missing-version", entries: [] }],
		["/string-version", { schemaVersion: String(FUTURE_SCHEMA_VERSION), entries: [] }],
	] as const) {
		const paths = resolveStashPaths(cwd, baseDir);
		writeFileSync(paths.stashFile, JSON.stringify(raw));

		const store = await loadStashStore(paths, clock);

		assert.equal(store.entryCount, 0);
		assert.equal(existsSync(paths.stashFile), false);
	}
	assert.equal(readdirSync(baseDir).filter((name) => name.includes(".corrupt-")).length, 2);
});

test("a loaded store rejects a future schema introduced by another process", async () => {
	const paths = resolveStashPaths("/future-refresh", baseDir);
	const store = await loadStashStore(paths, clock);
	const original = seedUnsupportedFutureStash(paths, FUTURE_SCHEMA_VERSION);

	await assert.rejects(() => store.refresh(), UnsupportedStashSchemaError);
	await assert.rejects(() => store.add({ text: "blocked" }), UnsupportedStashSchemaError);
	assert.equal(readFileSync(paths.stashFile, "utf8"), original);
});

test("corrupt stash file is quarantined and treated as empty", async () => {
	const paths = resolveStashPaths("/repo", baseDir);
	writeFileSync(paths.stashFile, "{ not valid json ");
	const store = await loadStashStore(paths, clock);
	assert.equal(store.entryCount, 0);
	// The bad file was moved aside, not destroyed, and callers can surface it.
	const recoveryPath = store.takeCorruptRecoveryPath();
	assert.ok(recoveryPath);
	assert.ok(recoveryPath.includes(".corrupt-"));
	assert.equal(store.takeCorruptRecoveryPath(), undefined);
	assert.equal(readFileSync(recoveryPath, "utf8"), "{ not valid json ");
});

test("refresh reports concurrent corruption once and does not resurrect cached drafts", async () => {
	const paths = resolveStashPaths("/refresh-corruption", baseDir);
	const store = await loadStashStore(paths, clock);
	await store.add({ text: "must stay quarantined" });
	writeFileSync(paths.stashFile, "{ broken json");

	await store.refresh();
	const recoveryPath = store.takeCorruptRecoveryPath();

	assert.ok(recoveryPath);
	assert.ok(recoveryPath.includes(".corrupt-"));
	assert.equal(readFileSync(recoveryPath, "utf8"), "{ broken json");
	assert.equal(store.entryCount, 0);
	assert.equal(store.takeCorruptRecoveryPath(), undefined);
});

test("mutation after corruption does not resurrect cached drafts", async () => {
	const paths = resolveStashPaths("/repo", baseDir);
	const store = await loadStashStore(paths, clock);
	await store.add({ text: "must stay quarantined" });
	writeFileSync(paths.stashFile, "{ broken json");

	await store.add({ text: "fresh" });

	const reopened = await loadStashStore(paths, clock);
	assert.deepEqual(
		reopened.entries.map((entry) => entry.text),
		["fresh"],
	);
});
