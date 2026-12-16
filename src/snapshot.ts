import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
	REPO_CACHE_COMPLETE_MARKER,
} from "./constants.ts";
import { fetchRepoCommitSha, getRepoCommitSha, githubFetch, resolveRepoRef } from "./github.ts";
import { formatDirectoryListOutput } from "./output.ts";
import { compareCaseInsensitive, stripUndefined } from "./path-utils.ts";
import {
	getRefRefreshMs,
	getRepoCacheRoot, acquireActivity, prepareRepo, withActivity, withCreationLock,
	getRepoSnapshotPath,
	looksLikeCommitSha,
	pathExists,
	readJsonFile,
	readRepoMetadataCache,
	readRepoRefCache,
	readRepoTreeCache,
	writeJsonFile,
	writeRepoTreeCache,
} from "./store.ts";
import type { CachedRepoState, GitHubRepo, GitHubTreeEntry, GitHubTreeResponse, RepoSnapshot } from "./types.ts";

const execFileAsync = promisify(execFile);
const SNAPSHOT_POINTER_SUFFIX = ".snapshot.json";
const SNAPSHOT_GENERATION_INFIX = ".snapshot-";
const SNAPSHOT_GENERATION_SUFFIX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SnapshotHit = Omit<CachedRepoState, "tree">;

export async function getCachedRepoState(repo: GitHubRepo, ref?: string, signal?: AbortSignal): Promise<CachedRepoState | null> {
	const state = await lookupSnapshot(repo, ref, signal);
	return state && { ...state, tree: await getOrCreateSnapshotTree(repo, state.commit, state.snapshot.path, signal) };
}

export async function lookupSnapshot(repo: GitHubRepo, ref?: string, signal?: AbortSignal): Promise<SnapshotHit | null> {
	signal?.throwIfAborted();
	const requestedRef = ref?.trim() || (await readRepoMetadataCache(repo))?.defaultBranch;
	if (!requestedRef) return null;
	const refCache = looksLikeCommitSha(requestedRef) ? null : await readRepoRefCache(repo, requestedRef);
	const commit = looksLikeCommitSha(requestedRef) ? requestedRef : refCache?.commit;
	if (!commit || !looksLikeCommitSha(commit)) return null;
	const cachePath = getRepoSnapshotPath(repo, commit);
	const snapshotPath = await findCompleteSnapshotPath(commit, cachePath);
	if (!snapshotPath) return null;
	return {
		ref: requestedRef,
		commit,
		snapshot: { path: snapshotPath, commit },
		refUpdatedAt: refCache?.updatedAt ?? 0,
	};
}

export async function getRepoStateWithSnapshot(repo: GitHubRepo, ref?: string, signal?: AbortSignal): Promise<CachedRepoState> {
	const cachedState = await getCachedRepoState(repo, ref, signal);
	if (cachedState) return cachedState;
	const requestedRef = await resolveRepoRef(repo, ref, signal);
	const commit = await getRepoCommitSha(repo, requestedRef, signal);
	const snapshot = await getRepoSnapshot(repo, commit, signal);
	const tree = await getOrCreateSnapshotTree(repo, commit, snapshot.path, signal);
	return { ref: requestedRef, commit, tree, snapshot, refUpdatedAt: Date.now() };
}

export async function refreshCachedRepoStateInBackground(repo: GitHubRepo, state: SnapshotHit): Promise<void> {
	if (looksLikeCommitSha(state.ref)) return;
	if (Date.now() - state.refUpdatedAt < getRefRefreshMs()) return;
	const release = await acquireActivity(getRepoCacheRoot());
	void fetchRepoCommitSha(repo, state.ref).finally(release).catch(() => undefined);
}

export async function listRepoSnapshot(
	state: SnapshotHit,
	path: string,
	limit?: number,
	signal?: AbortSignal,
): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }> {
	signal?.throwIfAborted();
	const target = await resolveSnapshotPath(state.snapshot.path, path);
	const stats = await lstat(target);
	if (stats.isFile()) throw new Error(`${path || "/"} is a file. Use repo_read instead.`);
	if (!stats.isDirectory()) throw new Error(`Not a directory: ${path || "/"}`);
	const entries = (await readdir(target, { withFileTypes: true }))
		.filter(entry => !(path === "" && entry.name === REPO_CACHE_COMPLETE_MARKER))
		.map(entry => ({ name: entry.name, type: entry.isDirectory() ? "dir" : "file" }));
	signal?.throwIfAborted();
	const output = formatDirectoryListOutput(entries, limit);
	return {
		content: [{ type: "text", text: output.text }],
		details: stripUndefined({
			backend: "github-archive-cache",
			path: path || "/",
			ref: state.ref,
			commit: state.commit,
			count: output.count,
			entryLimitReached: output.entryLimitReached,
			truncation: output.truncation,
		}),
	};
}

export async function getRepoSnapshot(repo: GitHubRepo, commitSha: string, signal?: AbortSignal): Promise<RepoSnapshot> {
	signal?.throwIfAborted();
	const commit = commitSha.toLowerCase();
	return withActivity(getRepoCacheRoot(), async () => {
		await prepareRepo(repo);
		// The low-level creator checks the on-disk pointer again after admission.
		return withCreationLock(repo, commit, signal, () => createRepoSnapshot(repo, commit, signal));
	});
}

export async function getOrCreateSnapshotTree(repo: GitHubRepo, commitSha: string, snapshotPath: string, signal?: AbortSignal): Promise<GitHubTreeResponse> {
	signal?.throwIfAborted();
	const cachedTree = await readRepoTreeCache(repo, commitSha, true);
	signal?.throwIfAborted();
	if (cachedTree && !cachedTree.truncated) return cachedTree;
	// An index reconstructed from a public directory is not proof of ownership.
	return generateSnapshotTree(snapshotPath, signal);
}

export async function generateSnapshotTree(snapshotPath: string, signal?: AbortSignal): Promise<GitHubTreeResponse> {
	const tree: GitHubTreeEntry[] = [];
	async function walk(directory: string, relativeDirectory: string): Promise<void> {
		signal?.throwIfAborted();
		const entries = await readdir(directory, { withFileTypes: true });
		for (const entry of entries) {
			signal?.throwIfAborted();
			if (!relativeDirectory && entry.name === REPO_CACHE_COMPLETE_MARKER) continue;
			const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				tree.push({ path: relativePath, type: "tree" });
				await walk(join(directory, entry.name), relativePath);
			} else {
				tree.push({ path: relativePath, type: "blob" });
			}
		}
	}
	await walk(snapshotPath, "");
	tree.sort((left, right) => compareCaseInsensitive(left.path, right.path));
	return { truncated: false, tree };
}

export async function createRepoSnapshot(repo: GitHubRepo, commitSha: string, signal?: AbortSignal): Promise<RepoSnapshot> {
	signal?.throwIfAborted();
	const cachePath = getRepoSnapshotPath(repo, commitSha);
	const publishedPath = await findCompleteSnapshotPath(commitSha, cachePath);
	if (publishedPath) return { path: publishedPath, commit: commitSha };
	await mkdir(dirname(cachePath), { recursive: true });
	const tempDir = await mkdtemp(join(dirname(cachePath), `.tmp-${commitSha}-`));
	const archivePath = join(tempDir, "repo.tar.gz");
	const extractPath = join(tempDir, "snapshot");
	try {
		await mkdir(extractPath, { recursive: true });
		await downloadRepoArchive(repo, commitSha, archivePath, signal);
		await execFileAsync("tar", ["-xzf", archivePath, "-C", extractPath, "--strip-components=1"], { signal });
		signal?.throwIfAborted();
		await writeCompleteMarker(extractPath, commitSha);
		const tree = await generateSnapshotTree(extractPath, signal);
		signal?.throwIfAborted();
		await writeRepoTreeCache(repo, commitSha, tree, true);
		signal?.throwIfAborted();
		return await publishSnapshot(commitSha, extractPath, cachePath);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

async function isCompleteSnapshot(cachePath: string, commitSha: string): Promise<boolean> {
	const marker = join(cachePath, REPO_CACHE_COMPLETE_MARKER);
	if (!await pathExists(marker)) return false;
	return (await lstat(cachePath)).isDirectory() && (await lstat(marker)).isFile() && (await readFile(marker, "utf8")) === commitSha;
}

// The marker name is reserved by the cache: an archive entry, directory, or symlink must not
// receive or redirect it, and O_EXCL never follows a symlink.
async function writeCompleteMarker(extractPath: string, commitSha: string): Promise<void> {
	const markerPath = join(extractPath, REPO_CACHE_COMPLETE_MARKER);
	await rm(markerPath, { recursive: true, force: true });
	await writeFile(markerPath, commitSha, { encoding: "utf8", flag: "wx" });
}

// Publication only renames a completed extraction into a fresh sibling generation; the shared
// cachePath is never moved or removed, so every returned snapshot stays readable.
async function publishSnapshot(commitSha: string, extractPath: string, cachePath: string): Promise<RepoSnapshot> {
	const generation = `${commitSha}${SNAPSHOT_GENERATION_INFIX}${randomUUID()}`;
	await rename(extractPath, join(dirname(cachePath), generation));
	await writeJsonFile(getSnapshotPointerPath(cachePath), { generation });
	const publishedPath = await findCompleteSnapshotPath(commitSha, cachePath);
	if (!publishedPath) throw new Error(`Snapshot publication left no readable generation: ${cachePath}`);
	return { path: publishedPath, commit: commitSha };
}

// The pointer names one sibling generation directory. Accept only a complete generation whose
// name belongs to this commit and cache parent, then fall back to the pre-pointer cachePath.
async function findCompleteSnapshotPath(commitSha: string, cachePath: string): Promise<string | null> {
	const pointer = await readJsonFile<{ generation?: unknown }>(getSnapshotPointerPath(cachePath));
	const generation = pointer?.generation;
	if (isSnapshotGenerationFor(commitSha, generation)) {
		const generationPath = join(dirname(cachePath), generation);
		if (await isCompleteSnapshot(generationPath, commitSha)) return generationPath;
	}
	return (await isCompleteSnapshot(cachePath, commitSha)) ? cachePath : null;
}

function getSnapshotPointerPath(cachePath: string): string {
	return `${cachePath}${SNAPSHOT_POINTER_SUFFIX}`;
}

function isSnapshotGenerationFor(commitSha: string, generation: unknown): generation is string {
	if (typeof generation !== "string" || /[\\/]/.test(generation)) return false;
	const prefix = `${commitSha}${SNAPSHOT_GENERATION_INFIX}`;
	return generation.startsWith(prefix) && SNAPSHOT_GENERATION_SUFFIX.test(generation.slice(prefix.length));
}

export async function downloadRepoArchive(repo: GitHubRepo, ref: string, archivePath: string, signal?: AbortSignal): Promise<void> {
	const response = await githubFetch(
		`/repos/${repo.owner}/${repo.name}/tarball/${encodeURIComponent(ref)}`,
		"application/vnd.github+json",
		undefined,
		signal,
	);
	if (!response.body) throw new Error("GitHub archive response had no body.");
	await pipeline(Readable.fromWeb(response.body as never), createWriteStream(archivePath), { signal });
}

export async function readSnapshotTextFile(snapshotPath: string, repoPath: string): Promise<string | null> {
	const absolutePath = await resolveSnapshotPath(snapshotPath, repoPath);
	const stats = await lstat(absolutePath);
	if (!stats.isFile()) return null;
	return await readFile(absolutePath, "utf8");
}

export class UnsafeRepoPathError extends Error {
	constructor(repoPath: string) {
		super(`Unsafe repository path: ${repoPath}`);
		this.name = "UnsafeRepoPathError";
	}
}

// Rejects tool paths that must never reach filesystem resolution: NUL bytes, Windows
// drive/UNC forms, and parent traversal. Lexical and canonical containment then pin the
// result inside the snapshot even through intermediate symlinks.
export async function resolveSnapshotPath(snapshotPath: string, repoPath: string): Promise<string> {
	if (hasForbiddenRepoPathForm(repoPath)) throw new UnsafeRepoPathError(repoPath);
	const absoluteRoot = await realpath(resolve(snapshotPath));
	const absolutePath = resolve(absoluteRoot, ...repoPath.split("/"));
	if (!isInsideSnapshot(absoluteRoot, absolutePath)) throw new UnsafeRepoPathError(repoPath);
	const canonicalPath = await realpath(absolutePath);
	if (!isInsideSnapshot(absoluteRoot, canonicalPath)) throw new UnsafeRepoPathError(repoPath);
	return canonicalPath;
}

function hasForbiddenRepoPathForm(repoPath: string): boolean {
	return repoPath.includes("\0") || /^([A-Za-z]:[\\/]|\\\\)/.test(repoPath) || repoPath.split("/").includes("..");
}

function isInsideSnapshot(absoluteRoot: string, candidatePath: string): boolean {
	return candidatePath === absoluteRoot || candidatePath.startsWith(`${absoluteRoot}${sep}`);
}
