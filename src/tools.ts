import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReadToolDefinition, detectSupportedImageMimeTypeFromFile, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getRepoCacheRoot, withActivity, prepareRepo } from "./store.ts";
import { AUTO_FILE_LIMIT, DEFAULT_FIND_LIMIT, DEFAULT_REPO_READ_LIMIT } from "./constants.ts";
import { getRepoCommitSha, directoryEntries, getRepoFileBytes, getRepoTree, githubJson, parseRepoInput, parseRepoLocatorInput, repoKey, resolveRepoRef } from "./github.ts";
import { grepRepoSnapshot, grepRepoViaGitHubRest, validateGrepPattern } from "./grep.ts";
import { formatCodeSearchOutput, formatDirectoryListOutput, formatPathListOutput, formatRepoSearchDescription } from "./output.ts";
import {
	assertDirectoryPath,
	compareCaseInsensitive,
	createGlobMatcher,
	formatNumber,
	isUnderPath,
	normalizeRepoPath,
	relativeToPath,
	resolveGrepTarget,
	stripUndefined,
} from "./path-utils.ts";
import {
	getOrCreateSnapshotTree,
	getRepoStateWithSnapshot,
	listRepoSnapshot,
	lookupSnapshot,
	refreshCachedRepoStateInBackground,
	resolveSnapshotPath,
	UnsafeRepoPathError,
} from "./snapshot.ts";
import type { GitHubCodeSearchResponse, GitHubRepo, GitHubRepoSearchResponse, GitHubTreeResponse } from "./types.ts";
import {
	formatCompactTextResult,
	formatRepoCodeSearchCall,
	formatRepoFindCall,
	formatRepoFindFilesCall,
	formatRepoGrepCall,
	formatRepoGrepResult,
	formatRepoListCall,
	formatRepoReadCall,
	formatRepoReadResult,
	getDetails,
	renderText,
} from "./render.ts";

type RepoPathParams = { repo: string; ref?: string; path?: string };

// An uncached branch or tag can still point to an already downloaded commit.
async function resolveForTool(repo: GitHubRepo, ref: string | undefined, signal?: AbortSignal, filesOnly = false) {
	const hit = filesOnly ? null : await lookupSnapshot(repo, ref, signal);
	if (hit) {
		await refreshCachedRepoStateInBackground(repo, hit);
		return { ref: hit.ref, commit: hit.commit, state: hit };
	}
	const requested = await resolveRepoRef(repo, ref, signal);
	const commit = await getRepoCommitSha(repo, requested, signal);
	const resolved = filesOnly || requested === commit ? null : await lookupSnapshot(repo, commit, signal);
	return { ref: requested, commit, state: resolved && { ...resolved, ref: requested, refUpdatedAt: Date.now() } };
}

function resolveRepoPathParams(params: RepoPathParams): { repo: GitHubRepo; ref?: string; path: string } {
	const locator = parseRepoLocatorInput(params.repo);
	const path = normalizeRepoPath(params.path ?? locator.path);
	if (path.split(/[\\/]/).includes("..") || path.includes("\0") || /^[A-Za-z]:/.test(path) || path.startsWith("\\")) {
		throw new UnsafeRepoPathError(path);
	}
	return { repo: locator.repo, ref: params.ref ?? locator.ref, path };
}

function buildCodeSearchQuery(params: { query: string; repo?: string; language?: string; path?: string }): string {
	const terms = [params.query.trim()];
	if (params.repo?.trim()) terms.push(`repo:${repoKey(parseRepoInput(params.repo))}`);
	if (params.language?.trim()) terms.push(formatSearchQualifier("language", params.language.trim()));
	if (params.path?.trim()) terms.push(formatSearchQualifier("path", normalizeRepoPath(params.path)));
	return terms.filter(Boolean).join(" ");
}

function formatSearchQualifier(name: string, value: string): string {
	if (/\s/.test(value)) return `${name}:"${value.replace(/"/g, "\\\"")}"`;
	return `${name}:${value}`;
}

const repoFindTool = defineTool({
	name: "repo_find",
	label: "Repo Find",
	description: "Find GitHub repositories by query.",
	promptSnippet: "Discover GitHub repositories.",
	parameters: Type.Object({
		query: Type.String({ description: "Repository search query." }),
		limit: Type.Optional(Type.Number({ minimum: 1, maximum: 20, description: "Maximum number of repositories." })),
	}),
	async execute(_toolCallId, params, signal) {
		signal?.throwIfAborted();
		const searchParams = new URLSearchParams({
			q: params.query,
			per_page: String(params.limit ?? 5),
			sort: "stars",
			order: "desc",
		});
		const response = await githubJson<GitHubRepoSearchResponse>(`/search/repositories?${searchParams.toString()}`, undefined, undefined, signal);
		const lines = response.items.map((item, index) => {
			const description = formatRepoSearchDescription(item.description);
			return `${index + 1}. ${item.full_name} (${formatNumber(item.stargazers_count)} stars)${description}\n   ${item.html_url}`;
		});
		return {
			content: [{ type: "text", text: lines.length > 0 ? lines.join("\n\n") : "No repositories found." }],
			details: { backend: "github-rest", count: response.items.length },
		};
	},
	renderCall(args, theme, context) {
		return renderText(context.lastComponent, formatRepoFindCall(args, theme));
	},
	renderResult(result, options, theme, context) {
		return renderText(context.lastComponent, formatCompactTextResult(result, options, theme, 10));
	},
});

const repoCodeSearchTool = defineTool({
	name: "repo_code_search",
	label: "Repo Code Search",
	description: "Search code across GitHub repositories and return matching files with text-match snippets.",
	promptSnippet: "Find code examples across GitHub.",
	promptGuidelines: [
		"Narrow repo_code_search with repo, language or path.",
	],
	parameters: Type.Object({
		query: Type.String({ description: "GitHub code search query terms. May include GitHub search qualifiers." }),
		repo: Type.Optional(Type.String({ description: "owner/name or GitHub URL." })),
		language: Type.Optional(Type.String({ description: "Language qualifier, e.g. Go." })),
		path: Type.Optional(Type.String({ description: "Path qualifier, e.g. src." })),
		limit: Type.Optional(Type.Number({ minimum: 1, maximum: 50, description: "Maximum number of code results." })),
	}),
	async execute(_toolCallId, params, signal) {
		signal?.throwIfAborted();
		const query = buildCodeSearchQuery(params);
		if (!query) throw new Error("query is required");
		const searchParams = new URLSearchParams({
			q: query,
			per_page: String(params.limit ?? 10),
		});
		const response = await githubJson<GitHubCodeSearchResponse>(
			`/search/code?${searchParams.toString()}`,
			"application/vnd.github.text-match+json",
			undefined,
			signal,
		);
		const output = formatCodeSearchOutput(response.items);
		return {
			content: [{ type: "text", text: output.text }],
			details: stripUndefined({
				backend: "github-rest",
				query,
				count: output.count,
				totalCount: response.total_count,
				incompleteResults: response.incomplete_results || undefined,
				truncation: output.truncation,
			}),
		};
	},
	renderCall(args, theme, context) {
		return renderText(context.lastComponent, formatRepoCodeSearchCall(args, theme));
	},
	renderResult(result, options, theme, context) {
		return renderText(context.lastComponent, formatCompactTextResult(result, options, theme, 20));
	},
});

const repoListTool = defineTool({
	name: "repo_list",
	label: "Repo List",
	description: "List one GitHub directory.",
	promptSnippet: "List a GitHub directory.",
	promptGuidelines: [
		"Prefer repo_list over GitHub HTML; omit path for root.",
	],
	parameters: Type.Object({
		repo: Type.String({ description: "Repository as owner/name or GitHub URL. Blob/tree URLs may include ref and path." }),
		ref: Type.Optional(Type.String({ description: "Branch, tag, or commit SHA." })),
		path: Type.Optional(Type.String({ description: "Directory path inside the repository. Omit for the root directory." })),
		limit: Type.Optional(Type.Number({ minimum: 1, maximum: 5000, description: "Maximum number of entries to return." })),
	}),
	async execute(_toolCallId, params, signal) {
		signal?.throwIfAborted();
		const { repo, ref, path } = resolveRepoPathParams(params);
		const { ref: resolvedRef, commit, state } = await resolveForTool(repo, ref, signal);
		if (state) return listRepoSnapshot(state, path, params.limit, signal);
		const children = await directoryEntries(repo, commit, path, signal);
		const entries = children.map(entry => ({ name: entry.path, type: entry.type === "tree" ? "dir" : "file" }));
		const output = formatDirectoryListOutput(entries, params.limit);
		return {
			content: [{ type: "text", text: output.text }],
			details: stripUndefined({
				backend: "github-rest",
				path: path || "/",
				ref: resolvedRef,
				count: output.count,
				entryLimitReached: output.entryLimitReached,
				truncation: output.truncation,
			}),
		};
	},
	renderCall(args, theme, context) {
		return renderText(context.lastComponent, formatRepoListCall(args, theme));
	},
	renderResult(result, options, theme, context) {
		return renderText(context.lastComponent, formatCompactTextResult(result, options, theme, 20, "entryLimitReached", "entries"));
	},
});

// Pi exposes its image detector only for files. Probe possible image headers in private scratch.
async function imageMime(bytes: Buffer) {
	if (![0xff, 0x89, 71, 82, 66].includes(bytes[0])) return undefined;
	const dir = await mkdtemp(join(tmpdir(), "pi-repos-mime-"));
	try {
		const file = join(dir, "header");
		await writeFile(file, bytes.subarray(0, 4100), { flag: "wx" });
		return (await detectSupportedImageMimeTypeFromFile(file)) ?? undefined;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
const repoReadTool = defineTool({
	name: "repo_read",
	label: "Repo Read",
	description: `Read a GitHub file. Page with offset/limit; text capped at ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB.`,
	promptSnippet: "Read a known GitHub file path.",
	parameters: Type.Object({
		repo: Type.String({ description: "Repository as owner/name or GitHub URL. Blob URLs may include ref and path." }),
		path: Type.Optional(Type.String({ description: "File path inside the repository. Optional when repo is a GitHub blob URL." })),
		ref: Type.Optional(Type.String({ description: "Branch, tag, or commit SHA." })),
		offset: Type.Optional(Type.Number({ minimum: 1, description: "Line number to start reading from (1-indexed)." })),
		limit: Type.Optional(Type.Number({ minimum: 1, maximum: 2000, description: `Maximum number of lines to read (default: ${DEFAULT_REPO_READ_LIMIT}).` })),
	}),
	async execute(toolCallId, params, signal, onUpdate, ctx) {
		signal?.throwIfAborted();
		const { repo, ref, path } = resolveRepoPathParams(params);
		if (!path) throw new Error("path is required");
		const effectiveLimit = params.limit ?? DEFAULT_REPO_READ_LIMIT;
		const { ref: resolvedRef, commit, state } = await resolveForTool(repo, ref, signal);
		let fallbackReason: string | undefined;
		if (state) try {
			const absolutePath = await resolveSnapshotPath(state.snapshot.path, path);
			const readTool = createReadToolDefinition(state.snapshot.path);
			const result = await readTool.execute(
				toolCallId,
				{ path: absolutePath, offset: params.offset, limit: effectiveLimit },
				signal,
				onUpdate,
				ctx,
			);
			return {
				...result,
				details: stripUndefined({
					...getDetails(result),
					backend: "github-archive-cache",
					path,
					ref: state.ref,
					commit: state.commit,
				}),
			};
		} catch (error) {
			if (signal?.aborted || error instanceof UnsafeRepoPathError) throw error;
			fallbackReason = error instanceof Error ? error.message : String(error);
		}
		const parts = path.split("/");
		const name = parts.pop();
		const entries = await directoryEntries(repo, commit, parts.join("/"), signal);
		const file = entries.find(entry => entry.path === name);
		if (!file) throw new Error(`Path not found: ${path}`);
		if (file.type !== "blob" || !["100644", "100755"].includes(file.mode ?? "")) throw new UnsafeRepoPathError(path);
		const bytes = await getRepoFileBytes(repo, commit, path, signal);
		const reader = createReadToolDefinition(ctx.cwd, { operations: {
			access: async () => {}, readFile: async () => bytes, detectImageMimeType: () => imageMime(bytes),
		} });
		const result = await reader.execute(toolCallId, { path: "remote", offset: params.offset, limit: effectiveLimit }, signal, onUpdate, ctx);
		return { ...result, details: stripUndefined({ ...getDetails(result), backend: "github-rest", path, ref: resolvedRef, commit, fallbackReason }) };
	},
	renderCall(args, theme, context) {
		return renderText(context.lastComponent, formatRepoReadCall(args, theme));
	},
	renderResult(result, options, theme, context) {
		return renderText(context.lastComponent, formatRepoReadResult(context.args, result, options, theme));
	},
});

const repoFindFilesTool = defineTool({
	name: "repo_find_files",
	label: "Repo Find Files",
	description: "Find GitHub files recursively by glob.",
	promptSnippet: "Glob GitHub files recursively.",
	promptGuidelines: [
		"Use repo_list for one directory, repo_find_files for recursive discovery.",
	],
	parameters: Type.Object({
		repo: Type.String({ description: "Repository as owner/name or GitHub URL. Tree URLs may include ref and path." }),
		pattern: Type.String({ description: "Glob pattern to match files, for example *.ts or **/*.test.ts." }),
		ref: Type.Optional(Type.String({ description: "Branch, tag, or commit SHA." })),
		path: Type.Optional(Type.String({ description: "Directory to search in (default: repo root)." })),
		limit: Type.Optional(Type.Number({ minimum: 1, maximum: 5000, description: "Maximum number of results to return." })),
	}),
	async execute(_toolCallId, params, signal) {
		signal?.throwIfAborted();
		const { repo, ref: requestedRef, path: searchPath } = resolveRepoPathParams(params);
		const { ref, commit, state: cachedState } = await resolveForTool(repo, requestedRef, signal);
		const tree = cachedState ? await getOrCreateSnapshotTree(repo, commit, cachedState.snapshot.path, signal) : (await getRepoTree(repo, commit, signal)).tree;
		assertDirectoryPath(tree, searchPath);
		const matcher = createGlobMatcher(params.pattern);
		const effectiveLimit = params.limit ?? DEFAULT_FIND_LIMIT;
		const matches = tree.tree
			.filter(entry => entry.type === "blob")
			.filter(entry => isUnderPath(entry.path, searchPath))
			.map(entry => relativeToPath(entry.path, searchPath))
			.filter(candidate => matcher(candidate))
			.sort(compareCaseInsensitive);
		if (matches.length === 0) {
			return {
				content: [{ type: "text", text: "No files found matching pattern" }],
				details: { backend: cachedState ? "github-archive-cache" : "github-rest", path: searchPath || "/", ref, ...(cachedState ? { commit: cachedState.commit } : {}) },
			};
		}
		const output = formatPathListOutput(matches, effectiveLimit);
		return {
			content: [{ type: "text", text: output.text }],
			details: stripUndefined({
				backend: cachedState ? "github-archive-cache" : "github-rest",
				path: searchPath || "/",
				ref,
				count: output.count,
				commit: cachedState?.commit,
				resultLimitReached: output.resultLimitReached,
				truncation: output.truncation,
			}),
		};
	},
	renderCall(args, theme, context) {
		return renderText(context.lastComponent, formatRepoFindFilesCall(args, theme));
	},
	renderResult(result, options, theme, context) {
		return renderText(context.lastComponent, formatCompactTextResult(result, options, theme, 20, "resultLimitReached", "results"));
	},
});

const repoGrepTool = defineTool({
	name: "repo_grep",
	label: "Repo Grep",
	description: "Search file contents in one GitHub repository.",
	promptSnippet: "Grep a GitHub repository.",
	promptGuidelines: [
		"Prefer repo_grep over web search for repository contents; scope with path or glob.",
	],
	parameters: Type.Object({
		repo: Type.String({ description: "Repository as owner/name or GitHub URL. Blob/tree URLs may include ref and path." }),
		pattern: Type.String({ description: "Search pattern (regex or literal string)." }),
		strategy: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("files"), Type.Literal("archive")], { description: "Auto (default), bounded file requests, or full archive." })),
		ref: Type.Optional(Type.String({ description: "Branch, tag, or commit SHA." })),
		path: Type.Optional(Type.String({ description: "Directory or file to search (default: repo root)." })),
		glob: Type.Optional(Type.String({ description: "Filter files by glob pattern, for example *.ts or **/*.spec.ts." })),
		ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (default: false)." })),
		literal: Type.Optional(Type.Boolean({ description: "Treat pattern as literal string instead of regex (default: false)." })),
		context: Type.Optional(Type.Number({ minimum: 0, maximum: 20, description: "Number of lines to show before and after each match (default: 0)." })),
		limit: Type.Optional(Type.Number({ minimum: 1, maximum: 1000, description: "Maximum number of matches to return." })),
	}),
	async execute(_toolCallId, params, signal, onUpdate) {
		signal?.throwIfAborted();
		const { repo, ref, path } = resolveRepoPathParams(params);
		validateGrepPattern(params.pattern, Boolean(params.literal), Boolean(params.ignoreCase));
		const strategy = params.strategy ?? "auto";
		const { ref: requestedRef, commit, state: hit } = await resolveForTool(repo, ref, signal, strategy === "files");
		const cached = hit && { ...hit, tree: await getOrCreateSnapshotTree(repo, commit, hit.snapshot.path, signal) };
		const matcher = params.glob ? createGlobMatcher(params.glob) : null;
		function select(tree: GitHubTreeResponse) {
			const grepTarget = resolveGrepTarget(tree, path);
			const filesToScan = grepTarget.files.filter(file => !matcher || matcher(relativeToPath(file, grepTarget.filterBase))).sort(compareCaseInsensitive);
			return { grepTarget, filesToScan };
		}
		let remote: GitHubTreeResponse | undefined;
		const scan = async (reason?: string) => {
			remote ??= (await getRepoTree(repo, commit, signal)).tree;
			const { grepTarget, filesToScan } = select(remote);
			const links = new Set(remote.tree.filter(entry => entry.mode === "120000").map(entry => entry.path));
			for (const file of filesToScan) {
				if (links.has(file) || file.split(/[\\/]/).includes("..")) throw new UnsafeRepoPathError(file);
			}
			return grepRepoViaGitHubRest(repo, commit, path, grepTarget, filesToScan, params, reason, signal);
		};
		if (strategy === "files") return scan();
		if (!cached && strategy === "auto" && (path || params.glob)) {
			remote = (await getRepoTree(repo, commit, signal)).tree;
			if (select(remote).filesToScan.length <= AUTO_FILE_LIMIT) return scan();
		}
		try {
			if (!cached) onUpdate?.({ content: [{ type: "text", text: "Preparing cached GitHub archive..." }], details: {} });
			const state = cached ?? await getRepoStateWithSnapshot(repo, commit, signal);
			await resolveSnapshotPath(state.snapshot.path, path);
			const { grepTarget, filesToScan } = select(state.tree);
			const result = await grepRepoSnapshot(state.snapshot, params, grepTarget, filesToScan, signal);
			return {
				content: [{ type: "text", text: result.output }],
				details: stripUndefined({
					backend: result.backend,
					path: path || "/",
					ref: requestedRef,
					commit: state.commit,
					matches: result.matchCount,
					cachePath: result.cachePath,
					matchLimitReached: result.matchLimitReached,
					truncation: result.truncation,
					linesTruncated: result.linesTruncated,
					fallbackReason: result.fallbackReason,
				}),
			};
		} catch (error) {
			if (strategy === "archive" || signal?.aborted || error instanceof UnsafeRepoPathError) throw error;
			return scan(error instanceof Error ? error.message : String(error));
		}
	},
	renderCall(args, theme, context) {
		return renderText(context.lastComponent, formatRepoGrepCall(args, theme));
	},
	renderResult(result, options, theme, context) {
		return renderText(context.lastComponent, formatRepoGrepResult(result, options, theme));
	},
});

export function registerRepoTools(pi: ExtensionAPI) {
	pi.registerTool(repoFindTool);
	pi.registerTool(repoCodeSearchTool);
	for (const tool of [repoListTool, repoReadTool, repoFindFilesTool, repoGrepTool]) {
		pi.registerTool({ ...tool, async execute(id, params, signal, update, ctx) {
			signal?.throwIfAborted();
			return withActivity(getRepoCacheRoot(), async () => {
				await prepareRepo(parseRepoLocatorInput((params as RepoPathParams).repo).repo);
				return tool.execute(id, params, signal, update, ctx);
			});
		} });
	}
}
