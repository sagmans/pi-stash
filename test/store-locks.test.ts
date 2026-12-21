import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { pathToFileURL } from "node:url";

import { resolveStashPaths } from "../src/paths.ts";
import { readProcessGeneration } from "../src/process-owner.ts";
import { loadStashStore } from "../src/store.ts";

const DEAD_PROCESS_ID = 2_147_483_647;
const STALE_LOCK_AGE_MS = 31_000;
const TEST_LOCK_TOKEN = "test-lock-owner";

let baseDir: string;
let counter = 0;

beforeEach(() => {
	baseDir = mkdtempSync(path.join(tmpdir(), "pi-stash-lock-test-"));
	counter = 0;
});

afterEach(() => {
	rmSync(baseDir, { recursive: true, force: true });
});

function clock(): number {
	counter += 1000;
	return counter;
}

test("reclaims a fresh lock owned by a provably dead local process", async () => {
	const paths = resolveStashPaths("/fresh-dead-lock", baseDir);
	const store = await loadStashStore(paths, clock);
	const lockPath = `${paths.stashFile}.lock`;
	mkdirSync(lockPath);
	writeFileSync(
		path.join(lockPath, "owner.json"),
		JSON.stringify({
			pid: DEAD_PROCESS_ID,
			host: hostname(),
			token: TEST_LOCK_TOKEN,
			generation: "dead-generation",
			createdAt: new Date().toISOString(),
		}),
	);

	await store.add({ text: "recovered immediately" });

	assert.equal(store.entries[0]?.text, "recovered immediately");
});

test("reclaims a reused live pid whose process generation differs", async () => {
	const paths = resolveStashPaths("/reused-pid-lock", baseDir);
	const store = await loadStashStore(paths, clock);
	const lockPath = `${paths.stashFile}.lock`;
	mkdirSync(lockPath);
	writeFileSync(
		path.join(lockPath, "owner.json"),
		JSON.stringify({
			pid: process.pid,
			host: hostname(),
			token: TEST_LOCK_TOKEN,
			generation: `${await readProcessGeneration(process.pid)}-previous`,
			createdAt: new Date().toISOString(),
		}),
	);

	await store.add({ text: "pid safely reused" });

	assert.equal(store.entries[0]?.text, "pid safely reused");
});

test("diagnoses malformed fresh lock metadata without reclaiming it", async () => {
	const paths = resolveStashPaths("/malformed-lock", baseDir);
	const store = await loadStashStore(paths, clock);
	const lockPath = `${paths.stashFile}.lock`;
	mkdirSync(lockPath);
	writeFileSync(path.join(lockPath, "owner.json"), "not-json");

	await assert.rejects(() => store.add({ text: "blocked" }), /malformed lock owner metadata/);
	assert.equal(existsSync(lockPath), true);
});

test("does not reclaim a lock owned by a foreign host", async () => {
	const paths = resolveStashPaths("/foreign-host-lock", baseDir);
	const store = await loadStashStore(paths, clock);
	const lockPath = `${paths.stashFile}.lock`;
	mkdirSync(lockPath);
	writeFileSync(
		path.join(lockPath, "owner.json"),
		JSON.stringify({
			pid: DEAD_PROCESS_ID,
			host: "foreign-host",
			token: TEST_LOCK_TOKEN,
			generation: "foreign-generation",
			createdAt: new Date().toISOString(),
		}),
	);

	await assert.rejects(() => store.add({ text: "blocked" }), /uncertain lock owner/u);
	assert.equal(existsSync(lockPath), true);
});

test("does not reclaim a stale-looking lock owned by a live process", async () => {
	const paths = resolveStashPaths("/live-lock", baseDir);
	const store = await loadStashStore(paths, clock);
	const lockPath = `${paths.stashFile}.lock`;
	mkdirSync(lockPath);
	writeFileSync(
		path.join(lockPath, "owner.json"),
		JSON.stringify({
			pid: process.pid,
			host: hostname(),
			token: TEST_LOCK_TOKEN,
			generation: await readProcessGeneration(process.pid),
			createdAt: new Date().toISOString(),
		}),
	);
	const staleTime = new Date(Date.now() - STALE_LOCK_AGE_MS);
	utimesSync(lockPath, staleTime, staleTime);

	await assert.rejects(() => store.add({ text: "blocked" }), /timed out waiting/);
});

test("a live cross-process owner blocks access and its crash is recovered immediately", async (t) => {
	const paths = resolveStashPaths("/cross-process-lock", baseDir);
	const store = await loadStashStore(paths, clock);
	const lockModule = pathToFileURL(path.resolve("src/lock.ts")).href;
	const child = spawn(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			`import { withStashFileLock } from ${JSON.stringify(lockModule)};
await withStashFileLock(${JSON.stringify(paths.stashFile)}, async () => {
  process.stdout.write("locked\\n");
  await new Promise((resolve) => setTimeout(resolve, 10_000));
});`,
		],
		{ cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
	);
	t.after(() => child.kill("SIGKILL"));
	await new Promise<void>((resolve, reject) => {
		child.stdout?.once("data", () => resolve());
		child.once("error", reject);
		child.once("exit", (code) => reject(new Error(`lock child exited early: ${code}`)));
	});

	await assert.rejects(() => store.add({ text: "blocked" }), /live lock owner/);
	child.kill("SIGKILL");
	await once(child, "exit");
	await store.add({ text: "recovered after crash" });

	assert.equal(store.entries[0]?.text, "recovered after crash");
});

test("reclaims stale malformed lock metadata after refusing it while fresh", async () => {
	const paths = resolveStashPaths("/stale-malformed-lock", baseDir);
	const store = await loadStashStore(paths, clock);
	const lockPath = `${paths.stashFile}.lock`;
	mkdirSync(lockPath);
	writeFileSync(path.join(lockPath, "owner.json"), "not-json");
	const staleTime = new Date(Date.now() - STALE_LOCK_AGE_MS);
	utimesSync(lockPath, staleTime, staleTime);

	await store.add({ text: "recovered" });

	assert.equal(store.entries[0]?.text, "recovered");
});

test("reclaims an abandoned stale lock-reclamation guard", async () => {
	const paths = resolveStashPaths("/abandoned-reclaim", baseDir);
	const store = await loadStashStore(paths, clock);
	const lockPath = `${paths.stashFile}.lock`;
	const reclaimPath = `${lockPath}.reclaim`;
	for (const directory of [lockPath, reclaimPath]) {
		mkdirSync(directory);
		writeFileSync(
			path.join(directory, "owner.json"),
			JSON.stringify({
				pid: DEAD_PROCESS_ID,
				host: hostname(),
				token: TEST_LOCK_TOKEN,
				generation: "dead-generation",
				createdAt: new Date().toISOString(),
			}),
		);
		const staleTime = new Date(Date.now() - STALE_LOCK_AGE_MS);
		utimesSync(directory, staleTime, staleTime);
	}

	await store.add({ text: "recovered" });

	assert.equal(store.entries[0]?.text, "recovered");
});

test("reclaims a stale orphaned reclamation guard when the lock dir is gone", async () => {
	const paths = resolveStashPaths("/orphaned-reclaim", baseDir);
	const store = await loadStashStore(paths, clock);
	const reclaimPath = `${paths.stashFile}.lock.reclaim`;
	mkdirSync(reclaimPath);
	const staleTime = new Date(Date.now() - STALE_LOCK_AGE_MS);
	utimesSync(reclaimPath, staleTime, staleTime);

	await store.add({ text: "recovered" });

	assert.equal(store.entries[0]?.text, "recovered");
	assert.equal(existsSync(reclaimPath), false);
});

test("reclaims an orphaned reclamation guard whose dead owner left no lock", async () => {
	const paths = resolveStashPaths("/orphaned-reclaim-dead", baseDir);
	const store = await loadStashStore(paths, clock);
	const reclaimPath = `${paths.stashFile}.lock.reclaim`;
	mkdirSync(reclaimPath);
	writeFileSync(
		path.join(reclaimPath, "owner.json"),
		JSON.stringify({
			pid: DEAD_PROCESS_ID,
			host: hostname(),
			token: TEST_LOCK_TOKEN,
			generation: "dead-generation",
			createdAt: new Date().toISOString(),
		}),
	);

	await store.add({ text: "recovered" });

	assert.equal(store.entries[0]?.text, "recovered");
	assert.equal(existsSync(reclaimPath), false);
});

test("refuses a fresh malformed orphaned reclamation guard instead of hanging", async () => {
	const paths = resolveStashPaths("/orphaned-reclaim-fresh", baseDir);
	const store = await loadStashStore(paths, clock);
	mkdirSync(`${paths.stashFile}.lock.reclaim`);

	await assert.rejects(() => store.add({ text: "x" }), /timed out/u);
});

test("stash file is written with tight 0o600 permissions", async () => {
	const paths = resolveStashPaths("/perm", baseDir);
	const store = await loadStashStore(paths, clock);
	await store.add({ text: "x" });
	const raw = readFileSync(paths.stashFile, "utf8");
	assert.ok(raw.includes('"entries"'));
	assert.equal(JSON.parse(raw).entries.length, 1);
	assert.equal(statSync(paths.stashFile).mode & 0o777, 0o600);
	assert.equal(statSync(path.dirname(paths.stashFile)).mode & 0o777, 0o700);
});
