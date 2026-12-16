import { createHash } from "node:crypto";
import { lstat, open, readFile, readdir, rename, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { constants } from "node:fs";
import { formatSize, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { REPO_CACHE_COMPLETE_MARKER, REPO_METADATA_FILE, REPO_REFS_DIR, REPO_TREES_DIR } from "./constants.ts";
import { DATA_DIR, OWNER, OWNER_FILE, getRepoCacheRoot, looksLikeCommitSha, readJsonFile, statIfPresent, validateRoot, withClearGate } from "./store.ts";

const snapshotName = /^([a-f0-9]{40})(?:\.snapshot-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})?$/i;
const segment = /^(?!\.{1,2}$)[a-zA-Z0-9_.-]+$/;
const usage = "Usage: /pi-repos cache | /pi-repos clear";
type Entry = { path: string; identity: string; size: number; directory: boolean };
const CLEARING = ".pi-repos-clearing";
type Artifact = { repo: string; legacy: boolean; kind: "snapshot" | "tree" | "metadata"; entries: Entry[]; commit?: string };

function identity(info: Awaited<ReturnType<typeof lstat>>) {
	return `${info.dev}:${info.ino}:${info.mode}:${info.size}:${info.ctimeMs}`;
}

// Build a deletion allowlist from disk, never from paths supplied by JSON. Unknown entries
// are counted but never traversed. Do not use recursive rm even for a marked snapshot.
async function inventory(root: string) {
	const rootInfo = await validateRoot(root);
	const hash = createHash("sha256").update(`${root}:${rootInfo?.dev}:${rootInfo?.ino}`);
	const artifacts: Artifact[] = [];
	let skipped = 0;
	const parents = new Map<string, string>();
	async function inspect(path: string) {
		const info = await statIfPresent(path);
		if (!info) return;
		const id = identity(info);
		hash.update(JSON.stringify([path, id]));
		if (info.dev !== rootInfo?.dev || (!info.isDirectory() && !info.isFile()) || (info.isFile() && info.nlink !== 1)) {
			skipped++;
			return;
		}
		if (info.isDirectory()) parents.set(path, `${info.dev}:${info.ino}`);
		return { path, identity: id, size: info.isFile() ? Number(info.size) : 0, directory: info.isDirectory() };
	}
	async function names(path: string) { return (await readdir(path)).sort(); }
	async function directories(path: string, visit: (name: string) => Promise<void>) {
		for (const name of await names(path)) {
			if (!segment.test(name) || !(await inspect(join(path, name)))?.directory) { skipped++; continue; }
			await visit(name);
		}
	}
	async function scanRepo(base: string, repo: string, legacy: boolean) {
		const manifests = new Map<string, Map<string, string>>();
		const snapshots: { entry: Entry; commit: string }[] = [];
		for (const name of await names(base)) {
			const entry = await inspect(join(base, name));
			if (!entry) continue;
			const match = snapshotName.exec(name);
			if (entry.directory && match) { snapshots.push({ entry, commit: match[1] }); continue; }
			if (entry.directory && (name === REPO_REFS_DIR || name === REPO_TREES_DIR)) {
				for (const file of await names(entry.path)) {
					const item = await inspect(join(entry.path, file));
					if (!item || item.directory || !file.endsWith(".json")) { skipped++; continue; }
					const data = await readJsonFile<Record<string, unknown>>(item.path);
					if (!data || !Number.isFinite(data.updatedAt) || typeof data.commit !== "string" || !looksLikeCommitSha(data.commit)) { skipped++; continue; }
					if (name === REPO_REFS_DIR) {
						if (typeof data.ref !== "string" || file !== `${Buffer.from(data.ref).toString("base64url")}.json`) { skipped++; continue; }
					} else {
						const archive = !legacy && file === `${data.commit}.archive.json`;
						const tree = data.tree as { tree?: unknown; truncated?: boolean } | undefined;
						if ((!archive && file !== `${data.commit}.json`) || !Array.isArray(tree?.tree) || typeof tree.truncated !== "boolean" ||
							tree.tree.some(row => typeof row?.path !== "string" || row.path.split(/[\\/]/).some((s: string) => !s || s === ".." || s === ".") || !["tree", "blob", "commit"].includes(row.type))) { skipped++; continue; }
						if ((legacy || archive) && !tree.truncated) manifests.set(data.commit, new Map(tree.tree.map(row => [row.path, row.type])));
					}
					artifacts.push({ repo, legacy, kind: name === REPO_REFS_DIR ? "metadata" : "tree", entries: [item] });
				}
				continue;
			}
			if (!entry.directory && (name === REPO_METADATA_FILE || /^[a-f0-9]{40}\.snapshot\.json$/i.test(name))) {
				const data = await readJsonFile<Record<string, unknown>>(entry.path);
				const valid = name === REPO_METADATA_FILE ? typeof data?.defaultBranch === "string" && Number.isFinite(data.updatedAt)
					: typeof data?.generation === "string" && data.generation.length > 40 && snapshotName.exec(data.generation)?.[1] === name.slice(0, 40);
				if (valid) { artifacts.push({ repo, legacy, kind: "metadata", entries: [entry] }); continue; }
			}
			skipped++;
		}
		for (const { entry, commit } of snapshots) {
			const complete = await inspect(join(entry.path, REPO_CACHE_COMPLETE_MARKER));
			const clearing = await inspect(join(entry.path, CLEARING));
			if (complete && await statIfPresent(join(entry.path, CLEARING))) { skipped++; continue; }
			const marker = complete ?? clearing;
			const manifest = manifests.get(commit);
			if (!marker || marker.directory || marker.size !== 40 || await readFile(marker.path, "utf8") !== commit || !manifest) { skipped++; continue; }
			const entries: Entry[] = [];
			async function walk(dir: string, prefix: string) {
				for (const name of await names(dir)) {
					if (!prefix && name === REPO_CACHE_COMPLETE_MARKER) continue;
					const relative = prefix + name;
					const item = await inspect(join(dir, name));
					if (!item || manifest?.get(relative) !== (item.directory ? "tree" : "blob")) { skipped++; continue; }
					if (item.directory) await walk(item.path, `${relative}/`);
					entries.push(item);
				}
			}
			await walk(entry.path, "");
			entries.push(marker, entry);
			artifacts.push({ repo, legacy, kind: "snapshot", entries, commit });
		}
	}
	async function scanGitHub(parent: string, legacy: boolean) {
		const github = join(parent, "github");
		if (!(await inspect(github))?.directory) return;
		await directories(github, async owner => directories(join(github, owner), async name => {
			await scanRepo(join(github, owner, name), `${owner}/${name}`, legacy);
		}));
	}
	if (rootInfo) {
		for (const name of await names(root)) {
			if (name === ".pi-repos-control") continue;
			if (name === "github") { await scanGitHub(root, true); continue; }
			if (name !== DATA_DIR) { skipped++; continue; }
			const data = join(root, name);
			if (!(await inspect(data))?.directory) throw new Error("Unsafe cache namespace");
			const owner = await inspect(join(data, OWNER_FILE));
			if (!owner || owner.directory || await readFile(owner.path, "utf8") !== OWNER) throw new Error("Unsafe or unverified ownership");
			skipped += (await names(data)).filter(n => n !== OWNER_FILE && n !== "github").length;
			await scanGitHub(data, false);
		}
	}
	return { artifacts, skipped, parents, fingerprint: hash.digest("hex") };
}

function summary(root: string, scan: Awaited<ReturnType<typeof inventory>>) {
	const sizes = { snapshot: 0, metadata: 0, tree: 0 };
	const repos = new Map<string, number>();
	const commits = new Set<string>();
	let total = 0, legacy = 0, snapshots = 0;
	for (const item of scan.artifacts) {
		const bytes = item.entries.reduce((sum, entry) => sum + entry.size, 0);
		total += bytes;
		sizes[item.kind] += bytes;
		if (item.legacy) legacy += bytes;
		if (item.commit) { snapshots++; commits.add(`${item.repo.toLowerCase()}@${item.commit}`); }
		repos.set(item.repo, (repos.get(item.repo) ?? 0) + bytes);
	}
	return [`${root}\nVerified: ${formatSize(total)} (legacy: ${formatSize(legacy)})`,
		`${repos.size} repositories, ${snapshots} snapshots, ${snapshots - commits.size} duplicates`,
		`Snapshots ${formatSize(sizes.snapshot)}, trees ${formatSize(sizes.tree)}, metadata ${formatSize(sizes.metadata)}; skipped ${scan.skipped}`,
		...[...repos].sort((a,b) => b[1] - a[1]).slice(0, 5).map(([repo, size]) => `${repo}: ${formatSize(size)}`)].join("\n");
}

// Anchor mutations to the enumerated parent, not a later symlink target. Linux can
// keep that binding through the syscall via procfs. Elsewhere require a canonical
// private path and recheck its identity immediately before each operation.
async function mutate(item: Entry, parents: Map<string, string>, work: (path: string) => Promise<void>) {
	const parent = dirname(item.path);
	const handle = process.platform === "linux" ? await open(parent, constants.O_DIRECTORY | constants.O_NOFOLLOW) : undefined;
	try {
		const info = handle ? await handle.stat() : await validateRoot(parent);
		if (!info || parents.get(parent) !== `${info.dev}:${info.ino}`) throw new Error("Changed cache parent");
		const path = handle ? join(`/proc/self/fd/${handle.fd}`, basename(item.path)) : item.path;
		const now = await lstat(path);
		const same = item.directory ? now.isDirectory() && parents.get(item.path) === `${now.dev}:${now.ino}` : identity(now) === item.identity;
		if (!same) throw new Error("Changed cache entry");
		await work(path);
	} finally { await handle?.close(); }
}
export function registerCacheCommand(pi: ExtensionAPI) {
	const actions = [
		{ value: "cache", label: "cache", description: "Show cache usage and largest repositories" },
		{ value: "clear", label: "clear", description: "Clear verified cache data after confirmation" },
	];
	pi.registerCommand("pi-repos", {
		description: "Inspect or clear pi-repos caches",
		getArgumentCompletions(prefix) {
			const query = prefix.trimStart().toLowerCase();
			const matches = actions.filter(action => action.value.startsWith(query));
			return matches.length ? matches : null;
		},
		async handler(args, ctx) {
			if (!ctx.hasUI) return;
			const action = args.trim();
			if (action !== "cache" && action !== "clear") return ctx.ui.notify(usage, "info");
			try {
				const root = getRepoCacheRoot();
				const before = await inventory(root);
				const report = summary(root, before);
				if (action === "cache") return ctx.ui.notify(report, "info");
				if (!before.artifacts.length) return ctx.ui.notify(`Nothing verified to clear.\n${report}`, "info");
				if (!await ctx.ui.confirm("Clear verified pi-repos data?", report)) return ctx.ui.notify("Clear cancelled", "info");
				const legacy = before.artifacts.some(a => a.legacy) && await ctx.ui.confirm("Also clear legacy snapshots?", `Confirm all older clients are stopped. Only verified legacy data under ${root} will be removed.`);
				if (root !== getRepoCacheRoot()) throw new Error("Cache location changed");
				await withClearGate(root, async () => {
					const current = await inventory(root);
					if (current.fingerprint !== before.fingerprint) throw new Error("Cache changed during confirmation. Retry clear.");
					let removed = 0, bytes = 0, failed = 0, skipped = current.skipped;
					// Invalidate completion before touching payload. Keep the manifest on failure for retry.
					const ordered = current.artifacts.sort((a, b) => Number(b.kind === "snapshot") - Number(a.kind === "snapshot"));
					for (const artifact of ordered) {
						if (artifact.legacy && !legacy || failed && artifact.kind === "tree") { skipped++; continue; }
						const failuresBefore = failed;
						const marker = artifact.kind === "snapshot" ? artifact.entries.at(-2) : undefined;
						if (marker && marker.path.endsWith(REPO_CACHE_COMPLETE_MARKER)) {
							const target = join(artifact.entries.at(-1)!.path, CLEARING);
							try {
								await mutate(marker, current.parents, async path => {
									const next = join(dirname(path), CLEARING);
									if (await statIfPresent(next)) throw new Error("Changed marker");
									await rename(path, next);
									marker.identity = identity(await lstat(next));
								});
								marker.path = target;
							} catch { failed++; continue; }
						}
						for (const item of artifact.entries) {
							if (item === marker && failed > failuresBefore) break;
							try {
								if (item.directory) await mutate(item, current.parents, rmdir);
								else {
									await mutate(item, current.parents, unlink);
									bytes += item.size;
									removed++;
								}
							} catch (error) {
								if ((error as NodeJS.ErrnoException).code === "ENOTEMPTY") skipped++; else failed++;
							}
						}
					}
					ctx.ui.notify(`Removed ${removed} files (${formatSize(bytes)}); skipped ${skipped}; failed ${failed}.`, failed ? "warning" : "info");
				});
			} catch (error) { ctx.ui.notify(`Clear/cache refused: ${error instanceof Error ? error.message : String(error)}`, "error"); }
		},
	});
}
