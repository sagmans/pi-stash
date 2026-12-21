import { strict as assert } from "node:assert";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { CommittedMutationError } from "../src/lock.ts";
import { resolveStashPaths } from "../src/paths.ts";
import { readProcessGeneration } from "../src/process-owner.ts";
import { loadStashStore, STASH_SCHEMA_VERSION, writeStashFile } from "../src/store.ts";
import { poisonLockOwner, removePoisonedLock } from "./lock-test-fixture.ts";

const FRACTIONAL_ASSET_COUNT = 0.5;
const QUARANTINE_TIMESTAMP = 12_345;

let baseDir: string;
let counter = 0;

beforeEach(() => {
	baseDir = mkdtempSync(path.join(tmpdir(), "pi-stash-test-"));
	counter = 0;
});

afterEach(() => {
	rmSync(baseDir, { recursive: true, force: true });
});

function clock(): number {
	counter += 1000;
	return counter;
}

function storeFor(cwd = "/repo") {
	return loadStashStore(resolveStashPaths(cwd, baseDir), clock);
}

test("loads empty when no stash file exists", async () => {
	const store = await storeFor();
	assert.equal(store.entryCount, 0);
	assert.deepEqual([...store.entries], []);
});

test("rejects a symbolic-link storage root without touching its target", async () => {
	const target = path.join(baseDir, "target");
	const linkedRoot = path.join(baseDir, "linked-root");
	mkdirSync(target);
	symlinkSync(target, linkedRoot, "dir");
	const paths = resolveStashPaths("/linked-root", linkedRoot);

	await assert.rejects(() => loadStashStore(paths, clock), /storage directory.*symbolic link/);
	assert.deepEqual(readdirSync(target), []);
});

test("rejects a stash-file symbolic link without changing its target", async () => {
	const paths = resolveStashPaths("/linked-file", baseDir);
	const target = path.join(baseDir, "target.json");
	const targetText = JSON.stringify({
		schemaVersion: STASH_SCHEMA_VERSION,
		cwd: paths.sanitized,
		createdAt: 1,
		updatedAt: 1,
		entries: [],
		pendingAssetCleanup: [],
	});
	writeFileSync(target, targetText);
	symlinkSync(target, paths.stashFile);

	await assert.rejects(() => loadStashStore(paths, clock), /stash file.*symbolic link/);
	assert.equal(readFileSync(target, "utf8"), targetText);
});

test("rejects an unexpected stash-file type", async () => {
	const paths = resolveStashPaths("/directory-file", baseDir);
	mkdirSync(paths.stashFile);

	await assert.rejects(() => loadStashStore(paths, clock), /stash file.*regular file/);
	assert.equal(statSync(paths.stashFile).isDirectory(), true);
});

test("rejects a storage root not owned by the current user", {
	skip: !process.getuid,
}, async (t) => {
	const currentUid = process.getuid?.();
	assert.notEqual(currentUid, undefined);
	const processWithUid = process as typeof process & { getuid(): number };
	t.mock.method(processWithUid, "getuid", () => (currentUid ?? 0) + 1);

	await assert.rejects(() => storeFor("/foreign-owner"), /storage directory.*current user/);
});

test("repairs insecure storage-root and stash-file permissions", async () => {
	const paths = resolveStashPaths("/repair-permissions", baseDir);
	writeFileSync(
		paths.stashFile,
		JSON.stringify({
			schemaVersion: STASH_SCHEMA_VERSION,
			cwd: paths.sanitized,
			createdAt: 1,
			updatedAt: 1,
			entries: [],
			pendingAssetCleanup: [],
		}),
	);
	chmodSync(baseDir, 0o777);
	chmodSync(paths.stashFile, 0o666);

	await loadStashStore(paths, clock);

	assert.equal(statSync(baseDir).mode & 0o777, 0o700);
	assert.equal(statSync(paths.stashFile).mode & 0o777, 0o600);
});

test("quarantine preserves a colliding recovery file", async (t) => {
	const paths = resolveStashPaths("/quarantine-collision", baseDir);
	const collisionPath = `${paths.stashFile}.corrupt-${QUARANTINE_TIMESTAMP}`;
	writeFileSync(paths.stashFile, "{ corrupt stash");
	writeFileSync(collisionPath, "existing evidence");
	t.mock.method(Date, "now", () => QUARANTINE_TIMESTAMP);

	const store = await loadStashStore(paths, clock);

	assert.equal(store.entryCount, 0);
	assert.equal(readFileSync(collisionPath, "utf8"), "existing evidence");
	assert.equal(readFileSync(`${collisionPath}-1`, "utf8"), "{ corrupt stash");
	assert.equal(existsSync(paths.stashFile), false);
});

test("rejects a symbolic-link lock without touching its target", async () => {
	const paths = resolveStashPaths("/linked-lock", baseDir);
	const target = path.join(baseDir, "lock-target");
	const marker = path.join(target, "marker");
	mkdirSync(target);
	writeFileSync(marker, "keep");
	symlinkSync(target, `${paths.stashFile}.lock`, "dir");

	await assert.rejects(() => loadStashStore(paths, clock), /stash lock.*symbolic link/);
	assert.equal(readFileSync(marker, "utf8"), "keep");
});

test("add places uniquely identified entries newest-first", async () => {
	const store = await storeFor();
	const first = await store.add({ text: "first" });
	const second = await store.add({ text: "second" });
	assert.equal(store.entryCount, 2);
	assert.notEqual(first.id, second.id);
	assert.equal(store.entries[0]?.text, "second");
	assert.equal(store.entries[1]?.text, "first");
});

test("add rejects an id already owned by an active entry", async () => {
	const store = await storeFor();
	await store.add({ id: "fixed-id", text: "first" });

	await assert.rejects(() => store.add({ id: "fixed-id", text: "second" }), /duplicate stash id/);
	assert.equal(store.entryCount, 1);
});

test("add rejects cleanup ownership for an active entry", async () => {
	const store = await storeFor();
	await store.add({ id: "active-id", text: "first" });

	await assert.rejects(
		() => store.add({ id: "new-id", text: "second", cleanupIds: ["active-id"] }),
		/active stash id queued for cleanup/,
	);
	assert.equal(store.entryCount, 1);
});

test("add rejects an id still pending cleanup", async () => {
	const store = await storeFor();
	await store.add({ id: "pending-id", text: "first" });
	await store.drop("pending-id");

	await assert.rejects(
		() => store.add({ id: "pending-id", text: "second" }),
		/stash id pending asset cleanup/,
	);
	assert.equal(store.entryCount, 0);
});

test("add honors caller-supplied id and atomically queues transferred assets", async () => {
	const store = await storeFor();
	const entry = await store.add({
		id: "fixed-id",
		text: "x",
		label: "m",
		assetCount: 3,
		cleanupIds: ["restored-entry"],
	});
	assert.equal(entry.id, "fixed-id");
	assert.equal(entry.label, "m");
	assert.equal(entry.assetCount, 3);
	assert.deepEqual(store.pendingAssetCleanupIds, ["restored-entry"]);
});

test("add rejects path-bearing entry ids", async () => {
	const store = await storeFor();
	await assert.rejects(() => store.add({ id: "../escape", text: "x" }), /invalid stash entry id/);
	assert.equal(store.entryCount, 0);
});

test("add drops empty label and zero assetCount", async () => {
	const store = await storeFor();
	const entry = await store.add({ text: "x", label: "   ", assetCount: 0 });
	assert.equal(entry.label, undefined);
	assert.equal(entry.assetCount, undefined);
});

test("add rejects unsafe asset counts", async () => {
	const store = await storeFor();
	await assert.rejects(() => store.add({ text: "x", assetCount: -1 }), /invalid asset count/);
	await assert.rejects(
		() => store.add({ text: "x", assetCount: FRACTIONAL_ASSET_COUNT }),
		/invalid asset count/,
	);
	assert.equal(store.entryCount, 0);
});

test("add reports its committed result when lock release fails", async () => {
	const paths = resolveStashPaths("/committed-add", baseDir);
	const store = await loadStashStore(paths, clock, async (filePath, file) => {
		writeFileSync(filePath, JSON.stringify(file));
		poisonLockOwner(paths);
	});
	let resultId: string | undefined;

	await assert.rejects(
		() => store.add({ text: "committed" }),
		(error: unknown) => {
			if (!(error instanceof CommittedMutationError)) return false;
			resultId = (error.result as { id?: string }).id;
			return (
				typeof resultId === "string" &&
				error.failures.length === 1 &&
				error.failures[0]?.phase === "lock-release"
			);
		},
	);
	removePoisonedLock(paths);

	const reopened = await loadStashStore(paths, clock);
	assert.equal(reopened.entryCount, 1);
	assert.equal(reopened.entries[0]?.id, resultId);
	assert.equal(reopened.entries[0]?.text, "committed");
});

test("add cannot release a replacement lock generation", async () => {
	const paths = resolveStashPaths("/replacement-lock", baseDir);
	const lockPath = `${paths.stashFile}.lock`;
	const store = await loadStashStore(paths, clock, async (filePath, file) => {
		writeFileSync(filePath, JSON.stringify(file));
		writeFileSync(
			path.join(lockPath, "owner.json"),
			JSON.stringify({
				pid: process.pid,
				host: hostname(),
				token: "replacement-token",
				generation: await readProcessGeneration(process.pid),
				createdAt: new Date().toISOString(),
			}),
		);
	});

	await assert.rejects(
		() => store.add({ text: "committed under original lock" }),
		(error: unknown) =>
			error instanceof CommittedMutationError &&
			error.failures.some(
				({ phase, error: failure }) =>
					phase === "lock-release" && String(failure).includes("generation changed"),
			),
	);
	assert.equal(existsSync(lockPath), true);
	rmSync(lockPath, { recursive: true, force: true });
	assert.equal((await loadStashStore(paths, clock)).entryCount, 1);
});

test("add reports a committed result when directory sync fails after rename", async () => {
	const paths = resolveStashPaths("/committed-sync-failure", baseDir);
	const store = await loadStashStore(paths, clock, (filePath, file) =>
		writeStashFile(filePath, file, async () => {
			throw new Error("directory sync failed");
		}),
	);
	let resultId: string | undefined;

	await assert.rejects(
		() => store.add({ text: "durably uncertain" }),
		(error: unknown) => {
			if (!(error instanceof CommittedMutationError)) return false;
			resultId = (error.result as { id?: string }).id;
			return (
				typeof resultId === "string" &&
				error.failures.length === 1 &&
				error.failures[0]?.phase === "directory-sync"
			);
		},
	);

	assert.equal(store.entryCount, 1);
	const reopened = await loadStashStore(paths, clock);
	assert.equal(reopened.entryCount, 1);
	assert.equal(reopened.entries[0]?.id, resultId);
});

test("add keeps memory and disk unchanged when its write fails", async () => {
	const paths = resolveStashPaths("/failed-add", baseDir);
	const store = await loadStashStore(paths, clock, async () => {
		throw new Error("write failed");
	});

	await assert.rejects(() => store.add({ text: "not committed" }), /write failed/);

	assert.equal(store.entryCount, 0);
	assert.equal((await loadStashStore(paths, clock)).entryCount, 0);
});

test("add preserves mutation and unlock errors when both fail", async () => {
	const paths = resolveStashPaths("/double-failure", baseDir);
	const store = await loadStashStore(paths, clock, async () => {
		poisonLockOwner(paths);
		throw new Error("write failed");
	});

	await assert.rejects(
		() => store.add({ text: "not committed" }),
		(error: unknown) =>
			error instanceof AggregateError &&
			error.errors.some((nested) => String(nested).includes("write failed")) &&
			error.errors.some((nested) => String(nested).includes("symbolic link")),
	);
	removePoisonedLock(paths);
	assert.equal(existsSync(paths.stashFile), false);
});

test("pop durably leases restored image assets across restarts", async () => {
	const paths = resolveStashPaths("/restored-lease", baseDir);
	const store = await loadStashStore(paths, clock);
	const entry = await store.add({ text: "image", assetCount: 1 });

	await store.pop(entry.id);

	assert.deepEqual(store.restoredAssetLeaseIds, [entry.id]);
	assert.deepEqual((await loadStashStore(paths, clock)).restoredAssetLeaseIds, [entry.id]);
});

test("pop defaults to newest and removes it", async () => {
	const store = await storeFor();
	await store.add({ text: "first" });
	await store.add({ text: "second" });
	const popped = await store.pop(undefined);
	assert.equal(popped?.entry.text, "second");
	assert.equal(store.entryCount, 1);
	assert.equal(store.entries[0]?.text, "first");
});

test("pop resolves by index and by id", async () => {
	const store = await storeFor();
	await store.add({ text: "a" });
	const b = await store.add({ text: "b" }); // entries: [b, a]
	assert.equal((await store.pop(b.id))?.entry.text, "b");
	assert.equal((await store.pop("0"))?.entry.text, "a");
	assert.equal(store.entryCount, 0);
});

test("pop returns undefined for unknown selector", async () => {
	const store = await storeFor();
	await store.add({ text: "a" });
	assert.equal(await store.pop("nope"), undefined);
	assert.equal(store.entryCount, 1);
});

test("drop removes the entry and durably queues its asset cleanup", async () => {
	const paths = resolveStashPaths("/repo", baseDir);
	const store = await loadStashStore(paths, clock);
	const entry = await store.add({ text: "a" });
	const dropped = await store.drop(undefined);
	assert.equal(dropped?.entry.text, "a");
	assert.equal(store.entryCount, 0);
	assert.deepEqual(store.pendingAssetCleanupIds, [entry.id]);
	assert.deepEqual((await loadStashStore(paths, clock)).pendingAssetCleanupIds, [entry.id]);
});

test("queueRestoredAssetCleanup retains active leases and queues abandoned leases", async () => {
	const store = await storeFor("/lease-cleanup");
	const retained = await store.add({ text: "retained", assetCount: 1 });
	const abandoned = await store.add({ text: "abandoned", assetCount: 1 });
	await store.pop(retained.id);
	await store.pop(abandoned.id);

	const result = await store.queueRestoredAssetCleanup([retained.id]);

	assert.deepEqual(result, { retained: [retained.id] });
	assert.deepEqual(store.restoredAssetLeaseIds, [retained.id]);
	assert.deepEqual(store.pendingAssetCleanupIds, [abandoned.id]);
});

test("concurrent restores preserve both asset leases", async () => {
	const paths = resolveStashPaths("/concurrent-restores", baseDir);
	const seed = await loadStashStore(paths, clock);
	const first = await seed.add({ text: "first", assetCount: 1 });
	const second = await seed.add({ text: "second", assetCount: 1 });
	const left = await loadStashStore(paths, clock);
	const right = await loadStashStore(paths, clock);

	await Promise.all([left.pop(first.id), right.pop(second.id)]);

	const reopened = await loadStashStore(paths, clock);
	assert.deepEqual(new Set(reopened.restoredAssetLeaseIds), new Set([first.id, second.id]));
});

test("completeAssetCleanup acknowledges only the completed id", async () => {
	const store = await storeFor();
	const first = await store.add({ text: "a" });
	const second = await store.add({ text: "b" });
	await store.clear();

	await store.completeAssetCleanup(first.id);

	assert.deepEqual(store.pendingAssetCleanupIds, [second.id]);
});

test("clear empties the store and returns removed ids", async () => {
	const store = await storeFor();
	await store.add({ text: "a" });
	await store.add({ text: "b" });
	const ids = await store.clear();
	assert.equal(ids.length, 2);
	assert.equal(store.entryCount, 0);
	assert.deepEqual(new Set(store.pendingAssetCleanupIds), new Set(ids));
});
