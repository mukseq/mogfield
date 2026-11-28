import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec, normalise, probe } from "./media.js";
import { mentionsToWords } from "./pipeline.js";

test("@mentions become plain words the model can follow", () => {
  assert.equal(
    mentionsToWords("@image1 high-fives @image2 while @video keeps rolling", 2),
    "the first character on the reference sheet high-fives the second character on the reference sheet while the original video keeps rolling",
  );
  assert.equal(mentionsToWords("@image3 is not there", 2), "@image3 is not there");
  assert.equal(mentionsToWords("no mentions", 1), "no mentions");
});

test("reference clip import preserves lower frame rates and caps high frame rates at 24", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mogfield-clip-import-"));
  try {
    for (const fps of [12, 60]) {
      const src = join(dir, "input-" + fps + ".mp4");
      const out = join(dir, "output-" + fps + ".mp4");
      await exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=s=32x32:r=" + fps + ":d=1", "-c:v", "libx264", src]);
      await normalise(src, out);
      assert.equal((await probe(out)).fps, Math.min(fps, 24));
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
