import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm } from "node:fs/promises";
import { extname } from "node:path";
import { currentBackend } from "./backend.js";
import { localImage, localImageModels } from "./localImages.js";

export interface StudioImageRequest {
  model: string;
  prompt: string;
  refPaths: string[];
  aspect: string;
  outPath: string;
  size?: "1K" | "2K";
  signal?: AbortSignal;
}

const providers = [
  { id: "openai:image", label: "OpenAI · GPT Image", maxRefs: 10, key: "OPENAI_API_KEY" },
  { id: "google:nano-banana", label: "Google · Nano Banana", maxRefs: 10, key: "GEMINI_API_KEY" },
  { id: "xai:grok-imagine", label: "xAI · Grok Imagine", maxRefs: 5, key: "XAI_API_KEY" },
];

export async function studioImageModels() {
  let localError: string | undefined;
  const local = await localImageModels().catch(() => {
    localError = "Could not read local ComfyUI image models";
    return [];
  });
  return { models: [...local.map(m => ({available: true, ...m})), ...providers.map(({id,label,maxRefs,key}) => ({
    id, label, maxRefs, available: Boolean(process.env[key]?.trim()), credential: key,
  }))], localError };
}

/** Older clients omit the selector. Keep their requests on the configured local backend. */
export async function resolveStudioModel(requested: unknown, refCount: number): Promise<string | undefined> {
  if (typeof requested === "string" && requested.trim()) return requested.trim();
  if (currentBackend().target !== "custom") return undefined;
  const models = await localImageModels();
  const match = models.find(model => model.available !== false && model.maxRefs >= refCount && (model.minRefs ?? 0) <= refCount);
  if (!match) throw new Error("No compatible local image workflow is available for these references. Check the LOCAL backend or select a configured image provider.");
  return match.id;
}

async function readReferences(paths: string[]) {
  return Promise.all(paths.map(async path => {
    const mimeType = ({".jpg":"image/jpeg",".jpeg":"image/jpeg",".png":"image/png",".webp":"image/webp"} as Record<string,string>)[extname(path).toLowerCase()];
    if (!mimeType) throw new Error("Reference must be PNG, JPEG or WebP");
    return { mimeType, data: (await readFile(path)).toString("base64") };
  }));
}

export async function studioImage(input: StudioImageRequest) {
  if (input.model.startsWith("local:")) return localImage(input);
  const provider = providers.find(p => p.id === input.model);
  if (!provider) throw new Error("Unknown image provider");
  const key = process.env[provider.key]?.trim();
  if (!key) throw new Error("Configure " + provider.key + " on the Mogfield server");
  if (input.refPaths.length > provider.maxRefs) throw new Error("Too many references for " + provider.label);
  const refs = await readReferences(input.refPaths);
  const signal = input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(300000)]) : AbortSignal.timeout(300000);
  let response: Response;
  let encoded: string | undefined;
  if (provider.id === "google:nano-banana") {
    const model = process.env.MOGFIELD_GOOGLE_IMAGE_MODEL || "gemini-3.1-flash-image";
    response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model) + ":generateContent", {
      method: "POST", headers: {"content-type":"application/json","x-goog-api-key":key}, signal,
      body: JSON.stringify({contents:[{parts:[...refs.map(inlineData=>({inlineData})),{text:input.prompt}]}],
        generationConfig:{responseModalities:["TEXT","IMAGE"],imageConfig:{aspectRatio:input.aspect, imageSize:input.size}}}),
    });
    if (response.ok) {
      const body = await response.json() as {candidates?:{content?:{parts?:{inlineData?:{data:string}}[]}}[]};
      encoded = body.candidates?.flatMap(c => c.content?.parts ?? []).find(p => p.inlineData)?.inlineData?.data;
    }
  } else if (provider.id === "openai:image") {
    const model = process.env.MOGFIELD_OPENAI_IMAGE_MODEL || "gpt-image-1.5";
    const [width,height] = input.aspect.split(":").map(Number);
    const size = width > height ? "1536x1024" : width < height ? "1024x1536" : "1024x1024";
    const params = {model, prompt:input.prompt, size, output_format:"png"};
    const headers: Record<string,string> = {authorization:"Bearer " + key};
    let body: FormData | string;
    if (refs.length) {
      const form = new FormData();
      for (const [name,value] of Object.entries(params)) form.set(name,value);
      for (const ref of refs) {
        const blob = new Blob([Buffer.from(ref.data,"base64")], {type:ref.mimeType});
        form.append("image[]",blob,"reference."+ref.mimeType.split("/")[1]);
      }
      body = form;
    } else {
      headers["content-type"] = "application/json";
      body = JSON.stringify(params);
    }
    response = await fetch("https://api.openai.com/v1/images/" + (refs.length ? "edits" : "generations"), {
      method:"POST", headers, body, signal,
    });
    if (response.ok) encoded = ((await response.json()) as {data?:{b64_json?:string}[]}).data?.[0]?.b64_json;
  } else {
    const images = refs.map(ref => ({ type: "image_url", url: "data:" + ref.mimeType + ";base64," + ref.data }));
    const sources = images.length <= 1 ? { image: images[0] } : { images };
    response = await fetch("https://api.x.ai/v1/images/"+(images.length ? "edits" : "generations"), {
      method:"POST", headers:{"content-type":"application/json",authorization:"Bearer "+key}, signal,
      body:JSON.stringify({model:process.env.MOGFIELD_XAI_IMAGE_MODEL || "grok-imagine-image-2.0",
        prompt:input.prompt, aspect_ratio:input.aspect, response_format:"b64_json", ...sources}),
    });
    if (response.ok) encoded = ((await response.json()) as {data?:{b64_json?:string}[]}).data?.[0]?.b64_json;
  }
  if (!response.ok) throw new Error(provider.label + " returned HTTP " + response.status);
  if (!encoded) throw new Error(provider.label + " returned no image");
  // Publish a complete PNG, including when the provider returned JPEG or WebP.
  const temporary = input.outPath + "." + randomUUID() + ".png";
  try {
    await new Promise<void>((resolve, reject) => {
      const proc = spawn("ffmpeg", ["-v", "error", "-i", "pipe:0", "-frames:v", "1", "-threads", "1", temporary], {
        stdio: ["pipe", "ignore", "ignore"], signal,
      });
      proc.on("error", reject);
      proc.stdin.on("error", reject);
      proc.on("close", code => code === 0 ? resolve() : reject(new Error("Could not decode provider image")));
      proc.stdin.end(Buffer.from(encoded!, "base64"));
    });
    await rename(temporary, input.outPath);
  } finally {
    await rm(temporary, { force: true });
  }
}
