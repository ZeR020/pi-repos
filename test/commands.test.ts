import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { CombinedAutocompleteProvider, type SlashCommand } from "@earendil-works/pi-tui";
import init from "../src/index.ts";
import { getRepoCacheBase, prepareRepo, withActivity, writeJsonFile, writeRepoTreeCache } from "../src/store.ts";
import { lookupSnapshot } from "../src/snapshot.ts";

const repo = { owner: "fixture", name: "project" };
const sha = "a".repeat(40);
async function fixture(t: TestContext) {
	const parent = await mkdtemp(join(tmpdir(), "pi-repos-cmd-"));
	const root = join(parent, "cache");
	const previous = process.env.PI_REPOS_CACHE_DIR;
	const fetch = globalThis.fetch;
	let network = 0;
	globalThis.fetch = async () => { network++; throw Error("offline"); };
	process.env.PI_REPOS_CACHE_DIR = root;
	t.after(async () => {
		globalThis.fetch = fetch;
		if (previous === undefined) delete process.env.PI_REPOS_CACHE_DIR; else process.env.PI_REPOS_CACHE_DIR = previous;
		await rm(parent, { recursive: true, force: true });
		assert.equal(network, 0);
	});
	let handler!: (args: string, ctx: unknown) => Promise<void>;
	const commands: SlashCommand[] = [];
	init({ registerTool() {}, registerCommand(name: string, spec: Omit<SlashCommand, "name"> & { handler: typeof handler }) {
		commands.push({ name, getArgumentCompletions: spec.getArgumentCompletions });
		handler = spec.handler;
	} } as never);
	assert.deepEqual(commands.map(command => command.name), ["pi-repos"]);
	const prompts: string[] = [];
	async function run(args: string, answers: boolean[] = [], change?: () => Promise<void>) {
		const messages: string[] = [];
		await handler(args, { hasUI: true, ui: {
			notify(message: string) { messages.push(message); },
			async confirm(title: string, detail: string) { prompts.push(`${title} ${detail}`); await change?.(); return answers.shift() ?? false; },
		} });
		return messages.join("\n");
	}
	return { root, parent, run, prompts, commands };
}

async function seed(root: string) {
	await withActivity(root, () => prepareRepo(repo));
	const base = getRepoCacheBase(repo);
	const legacy = join(root, "github", repo.owner, repo.name);
	const snapshots = [join(base, `${sha}.snapshot-${randomUUID()}`), join(legacy, sha), join(legacy, `${sha}.snapshot-${randomUUID()}`)];
	for (const dir of snapshots) {
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, ".pi-repos-complete"), sha);
		await writeFile(join(dir, "tracked"), "managed");
	}
	const tree = { truncated: false, tree: [{ path: "tracked", type: "blob" as const }] };
	await writeRepoTreeCache(repo, sha, tree, true);
	await writeJsonFile(join(legacy, ".pi-repos-trees", `${sha}.json`), { commit: sha, tree, updatedAt: Date.now() });
	await writeJsonFile(join(base, `${sha}.snapshot.json`), { generation: snapshots[0].split(/[\\/]/).at(-1) });
	const second = join(root, "..", "other-cache");
	await mkdir(second);
	const sentinels = [join(root, "..", "outside"), join(root, "unrelated"), join(base, "notes"), join(legacy, "keep"), join(second, "sentinel"), join(base, ".pi-repos-trees", "custom.json")];
	for (const file of sentinels) await writeFile(file, "untouched");
	return { base, legacy, snapshots, sentinels, async intact() {
		assert.ok((await stat(root)).isDirectory());
		for (const file of sentinels) assert.equal(await readFile(file, "utf8"), "untouched");
	} };
}

test("/pi-repos offers and filters cache actions without running them", async t => {
	const { commands, parent, root, prompts } = await fixture(t);
	const provider = new CombinedAutocompleteProvider(commands, parent);
	const suggest = (line: string) => provider.getSuggestions([line], 0, line.length, { signal: t.signal });
	const menu = await suggest("/pi-repos ");
	assert.ok(menu);
	assert.deepEqual(menu.items.map(item => item.label), ["cache", "clear"]);
	assert.match(menu.items[0].description ?? "", /usage/i);
	assert.match(menu.items[1].description ?? "", /confirm/i);
	for (const [prefix, action] of [["ca", "cache"], ["cl", "clear"], [" CL", "clear"]]) {
		const line = `/pi-repos ${prefix}`;
		const result = await suggest(line);
		assert.ok(result);
		assert.deepEqual(result.items.map(item => item.value), [action]);
		const applied = provider.applyCompletion([line], 0, line.length, result.items[0], result.prefix);
		assert.equal(applied.lines[0].trimEnd(), `/pi-repos ${action}`);
	}
	assert.equal(await suggest("/pi-repos other"), null);
	assert.equal(await suggest("/pi-repos clear "), null);
	assert.deepEqual(prompts, []);
	await assert.rejects(stat(root), { code: "ENOENT" });
});

test("UI-only usage and empty cache", async t => {
	const f = await fixture(t);
	for (const args of ["", "other"]) assert.match(await f.run(args), /cache.*clear/s);
	assert.match(await f.run("cache"), /0\s?B/);
	assert.match(await f.run("clear"), /empty|nothing/i);
	assert.equal(f.prompts.length, 0);
});

test("clear only confirmed artifacts; cancel, busy, legacy opt-in, and cold lookup", async t => {
	const f = await fixture(t);
	const s = await seed(f.root);
	assert.match(await f.run("cache"), /duplicates.*fixture\/project/is);
	assert.match(await f.run("clear", [false]), /cancel/i);
	await s.intact();
	await withActivity(f.root, async () => assert.match(await f.run("clear", [true, true]), /busy/i));
	await s.intact();
	assert.ok(await lookupSnapshot(repo, sha));
	assert.match(await f.run("clear", [true, false]), /removed.*skipped/is);
	assert.equal(await lookupSnapshot(repo, sha), null);
	await assert.rejects(stat(s.snapshots[0]), { code: "ENOENT" });
	await stat(s.snapshots[1]);
	await s.intact();
	assert.match(await f.run("clear", [true, true]), /removed/i);
	assert.match(f.prompts.at(-1)!, /older.*stopped/i);
	for (const dir of s.snapshots) await assert.rejects(stat(dir), { code: "ENOENT" });
	await s.intact();
});

test("reconstructed search trees never grant ownership of unrelated content", async t => {
	const f = await fixture(t);
	const s = await seed(f.root);
	await rm(join(s.base, ".pi-repos-trees", `${sha}.archive.json`));
	const sentinel = join(s.snapshots[0], "foreign");
	await writeFile(sentinel, "untouched");
	const { getCachedRepoState } = await import("../src/snapshot.ts");
	await getCachedRepoState(repo, sha);
	await f.run("clear", [true, false]);
	assert.equal(await readFile(sentinel, "utf8"), "untouched");
});

test("a parent swapped after payload unlink cannot redirect directory removal", async t => {
	const f = await fixture(t);
	const s = await seed(f.root);
	const outside = join(f.parent, "outside-dir");
	await mkdir(join(outside, "z"), { recursive: true });
	await mkdir(join(s.snapshots[0], "z"));
	await writeRepoTreeCache(repo, sha, { truncated: false, tree: [{ path: "tracked", type: "blob" }, { path: "z", type: "tree" }] }, true);
	const unlink = fs.unlink;
	let swapped = false;
	fs.unlink = async path => {
		await unlink(path);
		if (String(path).endsWith("/tracked")) {
			await rename(s.snapshots[0], join(s.base, "saved"));
			await symlink(outside, s.snapshots[0]);
			swapped = true;
		}
	};
	syncBuiltinESMExports();
	try { await f.run("clear", [true, false]); }
	finally { fs.unlink = unlink; syncBuiltinESMExports(); }
	assert.ok(swapped);
	assert.ok((await stat(join(outside, "z"))).isDirectory());
});
test("partial failure is reported and leaves failed payload reclaimable on retry", async t => {
	const f = await fixture(t);
	const s = await seed(f.root);
	const unlink = fs.unlink;
	fs.unlink = async path => {
		if (String(path).endsWith("/tracked")) throw Error("simulated failure");
		await unlink(path);
	};
	syncBuiltinESMExports();
	try { assert.match(await f.run("clear", [true, false]), /failed 1/); }
	finally { fs.unlink = unlink; syncBuiltinESMExports(); }
	assert.equal(await lookupSnapshot(repo, sha), null);
	await f.run("clear", [true, false]);
	await assert.rejects(stat(s.snapshots[0]), { code: "ENOENT" });
	await s.intact();
});
test("ignore foreign entries, metadata traversal and nested redirects", async t => {
	const f = await fixture(t);
	const s = await seed(f.root);
	await symlink(s.sentinels[0], join(s.snapshots[0], "redirect"));
	await writeFile(join(s.snapshots[0], "not-managed"), "keep");
	await writeJsonFile(join(s.base, `${"b".repeat(40)}.snapshot.json`), { generation: "../../../../outside" });
	await symlink(f.parent, join(s.legacy, "links"));
	assert.match(await f.run("clear", [true, true]), /skipped|unsafe/i);
	await s.intact();
	assert.equal(await readFile(join(s.snapshots[0], "not-managed"), "utf8"), "keep");
});

test("refuse home, relative roots, symlinked root or ancestor and a swap during confirmation", async t => {
	const f = await fixture(t);
	const s = await seed(f.root);
	const link = join(f.parent, "link");
	await symlink(f.root, link);
	for (const path of [homedir(), ".", link, join(link, "github")]) {
		process.env.PI_REPOS_CACHE_DIR = path;
		assert.match(await f.run("clear", [true, true]), /unsafe/i);
	}
	assert.equal(f.prompts.length, 0);
	process.env.PI_REPOS_CACHE_DIR = f.root;
	const moved = join(f.parent, "moved");
	let swapped = false;
	const output = await f.run("clear", [true, true], async () => {
		if (swapped) return;
		swapped = true;
		await rename(f.root, moved);
		await mkdir(f.root);
		await writeFile(join(f.root, "new"), "safe");
	});
	assert.match(output, /changed|unsafe/i);
	assert.equal(await readFile(join(f.root, "new"), "utf8"), "safe");
	await rm(f.root, { recursive: true });
	await rename(moved, f.root);
	for (const dir of s.snapshots) await stat(dir);
	await s.intact();
});
