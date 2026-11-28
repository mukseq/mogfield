import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { jsonStore } from "./jsonStore.js";

test("a failed write and concurrent shot updates leave the latest complete snapshot", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mogfield-shots-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const parent = join(dir, "project");
  const file = join(parent, "takes.json");
  const save = jsonStore(file);
  await assert.rejects(save([]));
  await mkdir(parent);
  const shots = ["first"];
  const first = save(shots);
  shots.push("second");
  await Promise.all([first, save(shots)]);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), ["first", "second"]);
});
