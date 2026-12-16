import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import piReposExtension from "../src/index.ts";
import { getRepoSnapshotPath } from "../src/store.ts";
import { prepareRepo, withActivity } from "../src/store.ts";

type Result = { content: Array<{ type: string; text?: string }>; details?: Record<string, unknown> };
type TestTool = { name: string; execute(id: string, params: Record<string, unknown>, signal?: AbortSignal, update?: undefined, ctx?: { cwd: string }): Promise<Result> };
const registered: TestTool[] = [];
piReposExtension({ registerCommand() {}, registerTool: (tool: TestTool) => registered.push(tool) } as never);
const tools = new Map(registered.map(tool => [tool.name, tool]));
const commit = "a".repeat(40);
let sequence = 0;
const text = (result: Result) => result.content.map(block => block.text ?? "").join("\n");

async function fixture(t: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "pi-repos-tools-"));
	const previous = { cache: process.env.PI_REPOS_CACHE_DIR, token: process.env.GH_TOKEN, fetch: globalThis.fetch };
	process.env.PI_REPOS_CACHE_DIR = join(root, "cache");
	process.env.GH_TOKEN = "synthetic-offline-test";
	const repo = { owner: "fixture", name: `tools-${++sequence}` };
	await withActivity(process.env.PI_REPOS_CACHE_DIR, () => prepareRepo(repo));
	const snapshot = getRepoSnapshotPath(repo, commit);
	const local = join(root, "local");
	await mkdir(snapshot, { recursive: true });
	await mkdir(local);
	await writeFile(join(snapshot, ".pi-repos-complete"), commit);
	await writeFile(join(snapshot, "remote file.txt"), "REMOTE FIXTURE\nsecond line\n");
	await writeFile(join(local, "remote file.txt"), "LOCAL FIXTURE\n");
	let requests = 0;
	globalThis.fetch = async input => {
		requests++;
		const url = String(input);
		if (url.includes("/search/repositories")) return Response.json({ items: [{ full_name: "fixture/result", description: "fixture", stargazers_count: 7, html_url: "https://github.com/fixture/result" }] });
		if (url.includes("/search/code")) return Response.json({ total_count: 1, incomplete_results: false, items: [{ name: "remote file.txt", path: "remote file.txt", html_url: "https://github.com/fixture/result/blob/main/remote%20file.txt", repository: { full_name: "fixture/result", html_url: "https://github.com/fixture/result" }, text_matches: [{ property: "content", fragment: "REMOTE FIXTURE" }] }] });
		if (url.includes("/git/trees/")) return Response.json({ truncated: false, tree: [{ path: "missing.txt", type: "blob", mode: "100644" }] });
		if (url.includes("/contents/")) return Response.json({ type: "file", path: "escape/secret.txt", name: "secret.txt", size: 8, encoding: "base64", content: Buffer.from("FALLBACK").toString("base64"), download_url: null });
		throw new Error(`Unexpected offline request: ${url}`);
	};
	t.after(async () => {
		globalThis.fetch = previous.fetch;
		if (previous.cache === undefined) delete process.env.PI_REPOS_CACHE_DIR; else process.env.PI_REPOS_CACHE_DIR = previous.cache;
		if (previous.token === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = previous.token;
		await rm(root, { recursive: true, force: true });
	});
	const params = { repo: `${repo.owner}/${repo.name}`, ref: commit };
	const execute = (name: string, extra: Record<string, unknown> = {}, signal?: AbortSignal) => tools.get(name)!.execute("test", { ...params, ...extra }, signal, undefined, { cwd: local });
	return { root, snapshot, local, params, execute, requests: () => requests };
}

async function cold(t: TestContext, count = 1) {
	const f = await fixture(t);
	await rm(f.snapshot, { recursive: true });
	const urls: string[] = [];
	const entries = Array.from({ length: count }, (_, i) => ({ path: `${i}.txt`, type: "blob", mode: "100644" }));
	const data = { bytes: Buffer.from("Hello\nworld\n"), truncated: false, head: commit };
	globalThis.fetch = async input => {
		const url = String(input);
		urls.push(url);
		if (url.includes("/commits/")) return Response.json({ sha: data.head });
		if (url.includes("/git/trees/")) return Response.json({ tree: entries, truncated: data.truncated });
		if (url.includes("/contents/")) return Response.json({ type: "file", size: data.bytes.length, encoding: "base64", content: data.bytes.toString("base64") });
		throw new Error(`Unexpected offline request: ${url}`);
	};
	return { ...f, urls, data, entries, archives: () => urls.filter(u => u.includes("/tarball/")).length };
}

test("cold metadata and native file reads never prefetch, even after stale ref refresh", async t => {
	const f = await cold(t);
	assert.match(text(await f.execute("repo_list")), /0.txt/);
	assert.match(text(await f.execute("repo_find_files", { pattern: "*.txt" })), /0.txt/);
	const { createReadToolDefinition } = await import("@earendil-works/pi-coding-agent");
	for (const bytes of [Buffer.from("a\nb\nc"), Buffer.alloc(0), Buffer.alloc(60000, 65), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64")]) {
		f.data.bytes = bytes;
		const path = "remote";
		await writeFile(join(f.local, path), bytes);
		const range = { offset: bytes.length === 5 ? 2 : 1, limit: 1 };
		const expected = await createReadToolDefinition(f.local).execute("test", { path, ...range }, undefined, undefined, {} as never);
		const result = await f.execute("repo_read", { path: "0.txt", ref: "main", ...range }, new AbortController().signal);
		assert.deepEqual(result.content, expected.content);
	}
	assert.ok(f.urls.filter(u => u.includes("/contents/")).every(u => u.endsWith(commit)));
	await mkdir(f.snapshot, { recursive: true });
	await writeFile(join(f.snapshot, ".pi-repos-complete"), commit);
	await writeFile(join(f.snapshot, "0.txt"), "old");
	f.data.head = "b".repeat(40);
	const old = process.env.PI_REPOS_REF_REFRESH_MS;
	process.env.PI_REPOS_REF_REFRESH_MS = "0";
	try {
		assert.equal(text(await f.execute("repo_read", { ref: "main", path: "0.txt" })), "old");
		const store = await import("../src/store.ts");
		const repo = { owner: "fixture", name: f.params.repo.split("/")[1] };
		await t.waitFor(async () => assert.equal((await store.readRepoRefCache(repo, "main"))?.commit, f.data.head));
		assert.equal(f.archives(), 0);
	} finally {
		if (old === undefined) delete process.env.PI_REPOS_REF_REFRESH_MS; else process.env.PI_REPOS_REF_REFRESH_MS = old;
	}
});

test("truncated metadata and remote links cannot masquerade as complete safe results", async t => {
	const f = await cold(t);
	f.data.truncated = true;
	await assert.rejects(f.execute("repo_find_files", { pattern: "*.ts" }), /incomplete|truncated/i);
	await assert.rejects(f.execute("repo_list"), /incomplete|truncated/i);
	f.data.truncated = false;
	f.entries[0].mode = "120000";
	await assert.rejects(f.execute("repo_read", { path: "0.txt" }), /unsafe/i);
	assert.equal(f.archives(), 0);
});

test("files grep preserves exact tree paths including leading and trailing whitespace", async t => {
	const f = await cold(t, 3);
	const names = [" x.txt", "x.txt", "x.txt "];
	f.entries.forEach((entry, i) => { entry.path = names[i]; });
	const original = globalThis.fetch;
	const paths: string[] = [];
	globalThis.fetch = async input => {
		if (!String(input).includes("/contents/")) return original(input);
		const path = decodeURIComponent(new URL(String(input)).pathname.split("/contents/")[1]);
		paths.push(path);
		return Response.json({ type: "file", encoding: "base64", content: Buffer.from(path === names[0] ? "unique" : "other").toString("base64") });
	};
	const params = { strategy: "files", pattern: "unique" };
	const result = await f.execute("repo_grep", params);
	assert.deepEqual(paths.sort(), names);
	assert.equal(result.details?.matches, 1);
	assert.equal((await f.execute("repo_grep", { ...params, path: names[0] })).details?.matches, 1);
	assert.equal(text(await f.execute("repo_read", { path: names[0] })), "unique");
});

for (const tool of ["repo_list", "repo_read", "repo_find_files", "repo_grep"]) test(`${tool} rechecks warm SHA on first branch alias lookup`, async t => {
	const f = await fixture(t);
	const urls: string[] = [];
	globalThis.fetch = async input => {
		urls.push(String(input));
		if (String(input).endsWith("/commits/alias")) return Response.json({ sha: commit });
		throw Error(`unexpected REST request: ${input}`);
	};
	const result = await f.execute(tool, { ref: "alias", path: ["repo_read", "repo_grep"].includes(tool) ? "remote file.txt" : "", pattern: tool === "repo_find_files" ? "*.txt" : "REMOTE" });
	assert.equal(result.details?.ref, "alias");
	assert.equal(result.details?.commit, commit);
	assert.match(text(result), /REMOTE|remote file.txt/);
	assert.equal(urls.length, 1);
});
test("branch advance during archive failure keeps REST fallback on the original commit", async t => {
	const f = await cold(t);
	const original = globalThis.fetch;
	globalThis.fetch = async input => {
		if (String(input).includes("/tarball/")) f.data.head = "b".repeat(40);
		return original(input);
	};
	const result = await f.execute("repo_grep", { ref: "main", pattern: "^Hello" });
	assert.equal(result.details?.matches, 1);
	assert.equal(f.archives(), 1);
	assert.equal(f.urls.filter(u => u.includes("/commits/")).length, 1);
	for (const url of f.urls.slice(1)) assert.ok(url.includes(commit), url);
});
test("a delayed background ref write holds the cache until it settles", async t => {
	const f = await fixture(t);
	const store = await import("../src/store.ts");
	const repo = { owner: "fixture", name: f.params.repo.split("/")[1] };
	await store.writeJsonFile(store.getRepoRefCachePath(repo, "main"), { ref: "main", commit, updatedAt: 0 });
	let release!: () => void;
	const pause = new Promise<void>(resolve => { release = resolve; });
	globalThis.fetch = async () => { await pause; return Response.json({ sha: "b".repeat(40) }); };
	await f.execute("repo_read", { path: "remote file.txt", ref: "main" });
	try { await assert.rejects(store.withClearGate(store.getRepoCacheRoot(), async () => {}), /busy/i); }
	finally { release(); }
	await t.waitFor(async () => assert.equal((await store.readRepoRefCache(repo, "main"))?.commit, "b".repeat(40)));
});

test("forced files never treats an archive-derived tree as Git metadata", async t => {
	const f = await fixture(t);
	await f.execute("repo_find_files", { pattern: "*" });
	const result = await f.execute("repo_grep", { strategy: "files", pattern: "FALLBACK", path: "missing.txt" });
	assert.equal(result.details?.matches, 1);
});
test("grep routes by filtered candidates and honors explicit strategies", async t => {
	const f = await cold(t, 21);
	const grep = (extra: Record<string, unknown>) => f.execute("repo_grep", { pattern: "^Hell.", ...extra });
	for (const [glob, count] of [["*.ts", 0], ["0.txt", 1], ["?.txt", 10]] as const) {
		const result = await grep({ glob });
		assert.equal(result.details?.matches, count);
		assert.equal(f.archives(), count > 5 ? 1 : 0);
	}
	await assert.rejects(grep({ strategy: "files" }), /budget|narrow/i);
	assert.equal(f.archives(), 1);
	await assert.rejects(grep({ strategy: "archive", path: "0.txt" }), /tarball/);
	assert.equal(f.archives(), 2);
});

for (const count of [5, 6]) test(`auto grep threshold ${count}`, async t => {
	const f = await cold(t, count);
	const result = await f.execute("repo_grep", { pattern: "Hello", literal: true, glob: "*.txt" });
	assert.equal(result.details?.matches, count);
	assert.equal(f.archives(), count === 5 ? 0 : 1);
});

test("files accounts for raw retries, refuses truncated results and respects cancellation", async t => {
	const f = await cold(t, 11);
	const scan = (signal?: AbortSignal) => f.execute("repo_grep", { pattern: "absent", strategy: "files" }, signal);
	f.data.truncated = true;
	await assert.rejects(scan(), /truncated/i);
	f.data.truncated = false;
	const original = globalThis.fetch;
	let requests = 0;
	globalThis.fetch = async input => String(input).includes("/contents/") ? (++requests % 2 ? Response.json({ type: "file", size: 123 }) : new Response("Hello")) : original(input);
	await assert.rejects(scan(), /budget|narrow/i);
	assert.equal(requests, 20);
	const controller = new AbortController();
	globalThis.fetch = async () => { controller.abort(); return new Response("Hello"); };
	await assert.rejects(scan(controller.signal), { name: "AbortError" });
	assert.equal(f.archives(), 0);
});
test("repo_read reads the remote snapshot instead of a same-named local project file", async t => {
	const f = await fixture(t);
	const result = await f.execute("repo_read", { path: "remote file.txt", offset: 1, limit: 1 });
	assert.match(text(result), /REMOTE FIXTURE/);
	assert.doesNotMatch(text(result), /LOCAL FIXTURE/);
	assert.equal(result.details?.backend, "github-archive-cache");
	assert.equal(f.requests(), 0);
});

test("repository path tools reject parent traversal before REST fallback", async t => {
	for (const name of ["repo_read", "repo_list", "repo_find_files", "repo_grep"]) {
		await t.test(name, async child => {
			const f = await fixture(child);
			await assert.rejects(f.execute(name, { path: "../outside.txt", pattern: "REMOTE" }), /Unsafe repository path/);
			assert.equal(f.requests(), 0);
		});
	}
});

test("repo_read rejects an escaping symlink instead of hiding it with REST fallback", async t => {
	const f = await fixture(t);
	const outside = join(f.root, "outside");
	await mkdir(outside);
	await writeFile(join(outside, "secret.txt"), "OUTSIDE FIXTURE");
	await symlink(outside, join(f.snapshot, "escape"));
	await assert.rejects(f.execute("repo_read", { path: "escape/secret.txt" }), /Unsafe repository path/);
	assert.equal(f.requests(), 0);
});

test("repo_list and repo_grep reject escaping symlinks without REST fallback", async t => {
	for (const name of ["repo_list", "repo_grep"]) {
		await t.test(name, async child => {
			const f = await fixture(child);
			const outside = join(f.root, "outside");
			await mkdir(join(outside, "subdir"), { recursive: true });
			await writeFile(join(outside, "subdir", "secret.txt"), "REMOTE OUTSIDE FIXTURE");
			await symlink(outside, join(f.snapshot, "escape"));
			const path = name === "repo_list" ? "escape/subdir" : "escape/subdir/secret.txt";
			await assert.rejects(f.execute(name, { path, pattern: "REMOTE", literal: true }), /Unsafe repository path/);
			assert.equal(f.requests(), 0);
		});
	}
});

test("repo_read still uses REST for a safe file absent from the archive", async t => {
	const f = await fixture(t);
	const result = await f.execute("repo_read", { path: "missing.txt" });
	assert.equal(text(result), "FALLBACK");
	assert.equal(result.details?.backend, "github-rest");
});

test("all six tools retain useful successful results", async t => {
	const f = await fixture(t);
	assert.match(text(await f.execute("repo_find", { query: "fixture" })), /fixture\/result/);
	assert.match(text(await f.execute("repo_code_search", { query: "REMOTE" })), /REMOTE FIXTURE/);
	assert.match(text(await f.execute("repo_list")), /remote file\.txt/);
	assert.match(text(await f.execute("repo_read", { path: "remote file.txt" })), /REMOTE FIXTURE/);
	assert.match(text(await f.execute("repo_find_files", { pattern: "*.txt" })), /remote file\.txt/);
	assert.match(text(await f.execute("repo_grep", { pattern: "REMOTE", literal: true })), /REMOTE FIXTURE/);
	assert.equal(f.requests(), 2);
});

test("all six tools reject pre-cancelled calls without issuing requests", async t => {
	const f = await fixture(t);
	const controller = new AbortController();
	controller.abort();
	for (const name of tools.keys()) {
		await t.test(name, async () => {
			await assert.rejects(f.execute(name, { query: "fixture", path: name === "repo_read" ? "remote file.txt" : undefined, pattern: "REMOTE" }, controller.signal), /abort|cancel/i);
		});
	}
	assert.equal(f.requests(), 0);
});

test("repository and code searches reject cancellation while their request is pending", async t => {
	await fixture(t);
	for (const name of ["repo_find", "repo_code_search"]) {
		await t.test(name, async () => {
			let start!: () => void;
			let finish!: () => void;
			const started = new Promise<void>(resolve => { start = resolve; });
			const responseReady = new Promise<void>(resolve => { finish = resolve; });
			globalThis.fetch = async (_input, init) => {
				start();
				await responseReady;
				init?.signal?.throwIfAborted();
				return Response.json({ items: [], total_count: 0, incomplete_results: false });
			};
			const controller = new AbortController();
			const result = tools.get(name)!.execute("test", { query: "fixture" }, controller.signal);
			const assertion = assert.rejects(result, /abort|cancel/i);
			await started;
			controller.abort();
			finish();
			await assertion;
		});
	}
});
