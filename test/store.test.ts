import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeJsonFile } from "../src/store.ts";

async function makeCacheDir(): Promise<string> {
	return await mkdtemp(join(tmpdir(), "pi-repos-store-"));
}

test("a cold concurrent client waits for owner initialization, not just existence", async t => {
	const store = await import("../src/store.ts");
	const root = await makeCacheDir();
	const original = process.env.PI_REPOS_CACHE_DIR;
	process.env.PI_REPOS_CACHE_DIR = root;
	t.after(() => { if (original === undefined) delete process.env.PI_REPOS_CACHE_DIR; else process.env.PI_REPOS_CACHE_DIR = original; });
	const { writeFile } = await import("node:fs/promises");
	const owner = join(root, store.DATA_DIR, store.OWNER_FILE);
	await mkdir(join(root, store.DATA_DIR));
	await writeFile(owner, "");
	await Promise.all([
		store.prepareRepo({ owner: "fixture", name: "cold" }),
		new Promise(resolve => setTimeout(resolve, 20)).then(() => writeFile(owner, store.OWNER)),
	]);
});
test("exclusive clearing refuses live readers, delayed writes and abandoned markers", async () => {
	const root = await makeCacheDir();
	const store = await import("../src/store.ts");
	await store.withActivity(root, async () => {
		await assert.rejects(store.withClearGate(root, async () => assert.fail()), /busy/i);
		await writeJsonFile(join(root, "delayed.json"), {});
	});
	await store.withClearGate(root, async () => {
		await assert.rejects(store.withActivity(root, async () => assert.fail()), /busy/i);
	});
	await mkdir(join(root, ".pi-repos-control", "activity-abandoned"));
	await assert.rejects(store.withClearGate(root, async () => assert.fail()), /busy/i);
});
test("concurrent cache JSON writes all complete and leave valid JSON", async () => {
	const root = await makeCacheDir();
	const target = join(root, "race.json");

	const writes = await Promise.allSettled(Array.from({ length: 80 }, (_, index) => writeJsonFile(target, { index })));

	const failed = writes.filter(result => result.status === "rejected") as PromiseRejectedResult[];
	assert.deepEqual(failed.map(result => String(result.reason)), []);
	const written = JSON.parse(await readFile(target, "utf8")) as { index: number };
	assert.equal(Number.isInteger(written.index) && written.index >= 0 && written.index < 80, true);
	assert.deepEqual((await readdir(root)).sort(), ["race.json"]);
});

test("a failed cache write leaves no temporary file behind", async () => {
	const root = await makeCacheDir();
	const target = join(root, "blocked.json");
	await mkdir(target);

	await assert.rejects(writeJsonFile(target, { index: 1 }));

	assert.deepEqual((await readdir(root)).sort(), ["blocked.json"]);
});
