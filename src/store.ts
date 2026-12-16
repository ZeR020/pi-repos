import { createHash, randomUUID } from "node:crypto";
import { access, lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	DEFAULT_REF_REFRESH_MS,
	REPO_METADATA_FILE,
	REPO_REFS_DIR,
	REPO_TREES_DIR,
} from "./constants.ts";
import type { GitHubRepo, GitHubTreeResponse, RepoMetadataCache, RepoRefCache, RepoTreeCache } from "./types.ts";

export async function readRepoMetadataCache(repo: GitHubRepo): Promise<RepoMetadataCache | null> {
	return await readJsonFile<RepoMetadataCache>(getRepoMetadataPath(repo));
}

export async function writeRepoMetadataCache(repo: GitHubRepo, defaultBranch: string): Promise<void> {
	await writeJsonFile(getRepoMetadataPath(repo), { defaultBranch, updatedAt: Date.now() });
}

export async function readRepoRefCache(repo: GitHubRepo, ref: string): Promise<RepoRefCache | null> {
	const cached = await readJsonFile<RepoRefCache>(getRepoRefCachePath(repo, ref));
	if (cached?.ref !== ref || !cached.commit) return null;
	return cached;
}

export async function writeRepoRefCache(repo: GitHubRepo, ref: string, commit: string): Promise<void> {
	await writeJsonFile(getRepoRefCachePath(repo, ref), { ref, commit, updatedAt: Date.now() });
}

export async function readRepoTreeCache(repo: GitHubRepo, commit: string, archive = false): Promise<GitHubTreeResponse | null> {
	if (!looksLikeCommitSha(commit)) return null;
	const cached = await readJsonFile<RepoTreeCache>(getRepoTreeCachePath(repo, commit, archive));
	if (cached?.commit !== commit || !Array.isArray(cached.tree?.tree)) return null;
	return cached.tree;
}

export async function writeRepoTreeCache(repo: GitHubRepo, commit: string, tree: GitHubTreeResponse, archive = false): Promise<void> {
	if (!looksLikeCommitSha(commit)) return;
	await writeJsonFile(getRepoTreeCachePath(repo, commit, archive), { commit, tree, updatedAt: Date.now() });
}

export async function readJsonFile<T>(path: string): Promise<T | null> {
	try {
		return JSON.parse(await readFile(path, "utf8")) as T;
	} catch {
		return null;
	}
}

export async function writeJsonFile(path: string, value: unknown): Promise<void> {
	const directory = dirname(path);
	await mkdir(directory, { recursive: true });
	const tempPath = join(directory, `${basename(path)}.${randomUUID()}.tmp`);
	try {
		await writeFile(tempPath, `${JSON.stringify(value)}\n`, { encoding: "utf8", flag: "wx" });
		await rename(tempPath, path);
	} finally {
		await rm(tempPath, { force: true });
	}
}

export function getRepoSnapshotPath(repo: GitHubRepo, commitSha: string): string {
	return join(getRepoCacheBase(repo), commitSha);
}

export function getRepoMetadataPath(repo: GitHubRepo): string {
	return join(getRepoCacheBase(repo), REPO_METADATA_FILE);
}

export function getRepoRefCachePath(repo: GitHubRepo, ref: string): string {
	return join(getRepoCacheBase(repo), REPO_REFS_DIR, `${Buffer.from(ref).toString("base64url")}.json`);
}

export function getRepoTreeCachePath(repo: GitHubRepo, commit: string, archive = false): string {
	return join(getRepoCacheBase(repo), REPO_TREES_DIR, `${commit}${archive ? ".archive" : ""}.json`);
}

export function getRepoCacheBase(repo: GitHubRepo): string {
	return join(getRepoCacheRoot(), DATA_DIR, "github", safeCacheSegment(repo.owner).toLowerCase(), safeCacheSegment(repo.name).toLowerCase());
}

export function getRepoCacheRoot(): string {
	const configured = process.env.PI_REPOS_CACHE_DIR?.trim();
	if (!configured) return join(homedir(), ".cache", "pi-repos");
	if (configured === "~") return homedir();
	if (configured.startsWith("~/")) return join(homedir(), configured.slice(2));
	return configured;
}

export function getRefRefreshMs(): number {
	const value = Number(process.env.PI_REPOS_REF_REFRESH_MS);
	return Number.isFinite(value) && value >= 0 ? value : DEFAULT_REF_REFRESH_MS;
}

export function looksLikeCommitSha(value: string): boolean {
	return /^[0-9a-f]{40}$/i.test(value);
}

export function safeCacheSegment(value: string): string {
	return value.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export async function pathExists(path: string): Promise<boolean> {
	return access(path).then(() => true).catch(() => false);
}

export const DATA_DIR = ".pi-repos-v1";
export const OWNER_FILE = ".pi-repos-owner";
export const OWNER = "pi-repos:1";
const CONTROL = ".pi-repos-control";

export async function statIfPresent(path: string) {
	try { return await lstat(path); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return undefined;
	}
}

// No symlinked ancestors, relative paths, home or filesystem roots. Check before mkdir too.
export async function validateRoot(root: string) {
	if (!isAbsolute(root) || resolve(root) !== root || dirname(root) === root || root === homedir()) throw new Error(`Unsafe cache root: ${root}`);
	let current = root;
	while (true) {
		const info = await statIfPresent(current);
		if (info) {
			if (!info.isDirectory() || await realpath(current) !== current) throw new Error(`Unsafe cache path: ${current}`);
			return current === root ? info : undefined;
		}
		current = dirname(current);
	}
}

async function ensureDirectory(path: string) {
	const info = await statIfPresent(path);
	if (!info) await mkdir(path, { mode: 0o700, recursive: true });
	if (!(info ?? await lstat(path)).isDirectory()) throw new Error(`Unsafe cache directory: ${path}`);
}

export async function prepareRepo(repo: GitHubRepo) {
	const root = getRepoCacheRoot();
	const data = join(root, DATA_DIR);
	const owner = join(data, OWNER_FILE);
	try {
		await mkdir(data, { mode: 0o700 });
		await writeFile(owner, OWNER, { flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		if (!(await lstat(data)).isDirectory()) throw new Error("Unsafe cache namespace");
		// Another process may still be initializing the namespace.
		for (let n = 0; ; n++) {
			const info = await statIfPresent(owner);
			if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("Unsafe cache ownership marker");
			if (info?.size === OWNER.length && await readFile(owner, "utf8") === OWNER) break;
			if (n >= 10 || info?.size) throw new Error("Unverified cache ownership");
			await delay(10);
		}
	}
	const base = getRepoCacheBase(repo);
	for (const dir of [join(data, "github"), dirname(base), base]) await ensureDirectory(dir);
	for (const name of [REPO_REFS_DIR, REPO_TREES_DIR]) {
		const info = await statIfPresent(join(base, name));
		if (info && !info.isDirectory()) throw new Error("Unsafe cache metadata directory");
	}
}

async function controlDir(root: string) {
	await validateRoot(root);
	await ensureDirectory(root);
	const dir = join(root, CONTROL);
	await ensureDirectory(dir);
	return dir;
}

export async function acquireActivity(root: string) {
	const dir = await controlDir(root);
	const gate = join(dir, "clear");
	if (await statIfPresent(gate)) throw new Error("Cache busy: clear in progress");
	const marker = join(dir, `activity-${randomUUID()}`);
	await mkdir(marker);
	try {
		if (await statIfPresent(gate)) throw new Error("Cache busy: clear in progress");
		return () => rmdir(marker);
	} catch (error) { await rmdir(marker); throw error; }
}

export async function withActivity<T>(root: string, work: () => Promise<T>): Promise<T> {
	const release = await acquireActivity(root);
	try { return await work(); } finally { await release(); }
}

export async function withClearGate<T>(root: string, work: () => Promise<T>): Promise<T> {
	const dir = await controlDir(root);
	const gate = join(dir, "clear");
	try { await mkdir(gate); } catch { throw new Error("Cache busy or clear gate unavailable"); }
	try {
		if ((await readdir(dir)).some(name => name !== "clear")) throw new Error("Cache busy: active or abandoned operation");
		return await work();
	} finally { await rmdir(gate); }
}

export async function withCreationLock<T>(repo: GitHubRepo, commit: string, signal: AbortSignal | undefined, work: () => Promise<T>) {
	if (!looksLikeCommitSha(commit)) throw new Error("Invalid snapshot commit");
	const root = getRepoCacheRoot();
	const key = createHash("sha256").update(getRepoSnapshotPath(repo, commit)).digest("hex");
	const lock = join(root, CONTROL, `create-${key}`);
	const started = Date.now();
	for (;;) {
		signal?.throwIfAborted();
		try { await mkdir(lock); break; }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (Date.now() - started > 120_000) throw new Error("Snapshot busy or abandoned; retry after checking cache activity");
			await delay(50, undefined, { signal });
		}
	}
	try { return await work(); } finally { await rmdir(lock); }
}
