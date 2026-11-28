// Native ComfyUI transport for self-hosted graphs. The hosted SDK uses a separate jobs API.
import { openAsBlob, createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { basename, extname } from "node:path";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { currentBackend } from "./backend.js";

export type LocalGraph = Record<string, { class_type: string; inputs: Record<string, unknown>; _meta?: { title?: string } }>;
type Upload = { nodeId: string; field: string; path: string; kind?: "video" | "image" };
type FileRef = { filename: string; subfolder?: string; type?: string };
type History = { status?: { status_str?: string; completed?: boolean; messages?: [string, { exception_message?: string }][] }; outputs?: Record<string, Record<string, FileRef[]>> };

export function localComfyUrl(): string {
  const backend = currentBackend();
  if (backend.target !== "custom" || !backend.url) throw new Error("Select LOCAL and connect your ComfyUI to run this workflow.");
  return backend.url.replace(/\/+$/, "");
}

async function checked(url: string, init: RequestInit): Promise<Response> {
  const r = await fetch(url, init);
  if (!r.ok) {
    const message = (await r.text()).slice(0, 800);
    throw new Error(`ComfyUI ${new URL(url).pathname} returned ${r.status}: ${message}`);
  }
  return r;
}

export async function runLocalGraph(o: {
  graph: LocalGraph; outputId: string; outPath: string; uploads?: Upload[]; signal?: AbortSignal;
  onProgress?: (fraction: number) => void; baseUrl?: string;
}): Promise<void> {
  const base = o.baseUrl ?? localComfyUrl();
  const graph = structuredClone(o.graph);
  const signal = AbortSignal.any([AbortSignal.timeout(2 * 60 * 60_000), ...(o.signal ? [o.signal] : [])]);
  const clientId = randomUUID();
  for (const [index, upload] of (o.uploads ?? []).entries()) {
    const form = new FormData();
    const name = `mogfield-${clientId}-${index}${extname(basename(upload.path))}`;
    form.set("image", await openAsBlob(upload.path), name);
    form.set("subfolder", "mogfield");
    const response = await checked(base + "/upload/image", { method: "POST", body: form, signal });
    const file = await response.json() as { name: string; subfolder?: string };
    if (!file.name) throw new Error("ComfyUI did not return an uploaded filename.");
    graph[upload.nodeId].inputs[upload.field] = [file.subfolder, file.name].filter(Boolean).join("/");
  }
  const response = await checked(base + "/prompt", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: graph, client_id: clientId }), signal,
  });
  const { prompt_id: id } = await response.json() as { prompt_id?: string };
  if (!id) throw new Error("ComfyUI did not return a prompt ID.");
  o.onProgress?.(0.1);
  let output: FileRef | undefined;
  while (!output) {
    await delay(1200, undefined, { signal });
    const result = await checked(base + "/history/" + encodeURIComponent(id), { signal });
    const history = (await result.json() as Record<string, History>)[id];
    if (!history) continue;
    const failure = history.status?.messages?.find(([event]) => event === "execution_error" || event === "execution_interrupted");
    if (failure || history.status?.status_str === "error") throw new Error(failure?.[1]?.exception_message || "ComfyUI execution failed or was interrupted.");
    const files = history.outputs?.[o.outputId];
    output = files && Object.values(files).filter(Array.isArray).flat().find(f => f?.filename && f.type !== "temp");
    if (!output && history.status?.completed) throw new Error(`ComfyUI completed without a file at output node ${o.outputId}.`);
  }
  const query = new URLSearchParams({ filename: output.filename, subfolder: output.subfolder ?? "", type: output.type || "output" });
  const media = await checked(base + "/view?" + query, { signal });
  if (!media.body) throw new Error("ComfyUI returned empty output.");
  const temporary = o.outPath + "." + clientId + ".part";
  try {
    await pipeline(Readable.from(media.body as unknown as AsyncIterable<Uint8Array>), createWriteStream(temporary, { flags: "wx" }), { signal });
    await rename(temporary, o.outPath);
  } finally {
    await rm(temporary, { force: true });
  }
  o.onProgress?.(1);
}
