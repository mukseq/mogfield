import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { studioImage } from "./studioImages.js";

test("direct image generation and reference edits use only the selected provider", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mogfield-provider-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const picture = execFileSync("ffmpeg", ["-v","error","-f","lavfi","-i","color=blue:s=16x16","-frames:v","1","-threads","1","-f","image2pipe","-c:v","png","-"]);
  const reference = join(dir, "ref.png");
  await writeFile(reference, picture);
  const encoded = picture.toString("base64");
  for (const [model, variable, host] of [
    ["google:nano-banana","GEMINI_API_KEY","generativelanguage.googleapis.com"],
    ["xai:grok-imagine","XAI_API_KEY","api.x.ai"],
    ["openai:image","OPENAI_API_KEY","api.openai.com"],
  ]) {
    const saved = process.env[variable];
    t.after(() => { if (saved === undefined) delete process.env[variable]; else process.env[variable] = saved; });
    process.env[variable] = "mock-only";
    for (const refs of [[], [reference], [reference, reference]]) {
      const stub = t.mock.method(globalThis,"fetch",async (url: string, options: RequestInit) => {
        assert.equal(new URL(url).hostname,host);
        assert.equal(options.method,"POST");
        if (host === "api.openai.com" && refs.length) {
          assert.ok(options.body instanceof FormData);
          assert.equal(options.body.getAll("image[]").length,refs.length);
        } else {
          assert.equal(String(options.body).includes(encoded),Boolean(refs.length));
          if (host === "api.x.ai" && refs.length > 1) assert.equal(JSON.parse(String(options.body)).images.length, refs.length);
        }
        return Response.json(host === "generativelanguage.googleapis.com"
          ? {candidates:[{content:{parts:[{inlineData:{data:encoded}}]}}]} : {data:[{b64_json:encoded}]});
      });
      const outPath=join(dir,"result.png");
      try {
        await studioImage({model,prompt:"Synthetic kettle",refPaths:refs,aspect:"1:1",outPath});
        assert.equal(stub.mock.callCount(),1);
        assert.equal((await readFile(outPath)).subarray(1,4).toString(),"PNG");
      } finally { stub.mock.restore(); }
    }
  }
});
