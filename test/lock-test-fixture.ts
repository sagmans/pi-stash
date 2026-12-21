import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { resolveStashPaths } from "../src/paths.ts";
import { loadStashStore, STASH_SCHEMA_VERSION } from "../src/store.ts";

export const LEGACY_ENTRY_ID = "legacy-entry";
export const LEGACY_SCHEMA_VERSION = 1;

export function writeLegacyStash(
	paths: ReturnType<typeof resolveStashPaths>,
	overrides: Record<string, unknown> = {},
): void {
	writeFileSync(
		paths.stashFile,
		JSON.stringify({
			schemaVersion: LEGACY_SCHEMA_VERSION,
			cwd: paths.sanitized,
			createdAt: 1,
			updatedAt: 2,
			entries: [],
			...overrides,
		}),
	);
}

export function poisonLockOwner(paths: ReturnType<typeof resolveStashPaths>): void {
	const lockPath = `${paths.stashFile}.lock`;
	const ownerPath = path.join(lockPath, "owner.json");
	const targetPath = `${lockPath}.poison`;
	rmSync(ownerPath, { force: true });
	writeFileSync(targetPath, "not a lock owner");
	symlinkSync(targetPath, ownerPath);
}

export function removePoisonedLock(paths: ReturnType<typeof resolveStashPaths>): void {
	rmSync(`${paths.stashFile}.lock`, { recursive: true, force: true });
	rmSync(`${paths.stashFile}.lock.poison`, { force: true });
}

export function seedUnsupportedFutureStash(
	paths: ReturnType<typeof resolveStashPaths>,
	version = STASH_SCHEMA_VERSION + 1,
): string {
	const original = JSON.stringify({
		schemaVersion: version,
		cwd: paths.sanitized,
		createdAt: 1,
		updatedAt: 1,
		entries: [],
	});
	writeFileSync(paths.stashFile, original);
	return original;
}

export function seedEmptyScopeStash(
	paths: ReturnType<typeof resolveStashPaths>,
	mode = 0o600,
): void {
	writeFileSync(
		paths.stashFile,
		JSON.stringify({
			schemaVersion: STASH_SCHEMA_VERSION,
			cwd: paths.sanitized,
			createdAt: 1,
			updatedAt: 1,
			entries: [],
			restoredAssetLeases: [],
			pendingAssetCleanup: [],
		}),
		{ mode },
	);
}

export function loadReleaseFailingStore(
	paths: ReturnType<typeof resolveStashPaths>,
	clock: () => number = Date.now,
) {
	return loadStashStore(paths, clock, async (filePath, file) => {
		writeFileSync(filePath, JSON.stringify(file));
		poisonLockOwner(paths);
	});
}
