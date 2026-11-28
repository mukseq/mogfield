// The native loader/sampler chains follow Comfy-Org/workflow_templates:
// image_krea2_turbo_t2i, image_z_image_turbo and image_qwen_image_2_1_image_edit.
import { basename } from "node:path";
import { randomInt } from "node:crypto";
import { currentBackend, objectInfo, type ObjectInfo } from "./backend.js";
import { runLocalGraph, type LocalGraph } from "./localGraph.js";

import { bindImageWorkflow, registeredImages, workflowPrefix } from "./imageWorkflows.js";

type Family = "krea2" | "qwen21" | "zimage";
export type LocalImageModel = { id: string; label: string; maxRefs: number; minRefs?: number; fixedSize?: boolean; available?: boolean; reason?: string };
type Recipe = LocalImageModel & { unet: string; encoder: string; vae: string; family: Family };

function choices(info: ObjectInfo, node: string, input: string): string[] {
  const spec = info[node]?.input?.required?.[input];
  const values = Array.isArray(spec?.[0]) ? spec[0] : (spec?.[1] as { options?: unknown[] } | undefined)?.options;
  return Array.isArray(values) ? values.filter((value): value is string => typeof value === "string") : [];
}

const families: Record<Family, { weights: RegExp; encoders: RegExp; vaes: RegExp; nodes: string[] }> = {
  krea2: {
    weights: /krea[-_ ]?2/i, encoders: /qwen3[-_ ]?vl[-_ ]?4b/i, vaes: /^qwen_image_vae\./i,
    nodes: ["CLIPTextEncode", "ConditioningZeroOut", "EmptyLatentImage"],
  },
  qwen21: {
    weights: /qwen[-_ ]?image[-_ ]?2[._]1(?!.*(?:turbo|lora))/i, encoders: /qwen3[-_ ]?vl[-_ ]?8b/i,
    vaes: /^qwen_image_2\.1_vae/i, nodes: ["TextEncodeQwenImage21", "EmptyLatentImage", "LoadImage"],
  },
  zimage: {
    weights: /z[-_ ]?image.*turbo|zit[-_]|^cyberrealisticzimage/i, encoders: /qwen[-_ ]?3[-_ ]?4b/i,
    vaes: /^ae\.(sft|safetensors)$/i, nodes: ["CLIPTextEncode", "ConditioningZeroOut", "ModelSamplingAuraFlow", "EmptySD3LatentImage"],
  },
};

export function localImageRecipes(info: ObjectInfo): Recipe[] {
  if (!["UNETLoader", "CLIPLoader", "VAELoader", "KSampler", "VAEDecode", "SaveImage"].every(n => info[n])) return [];
  const encoders = choices(info, "CLIPLoader", "clip_name");
  const vaes = choices(info, "VAELoader", "vae_name");
  const recipes: Recipe[] = [];
  for (const [family, spec] of Object.entries(families) as [Family, typeof families[Family]][]) {
    const encoder = encoders.find(name => spec.encoders.test(basename(name)));
    const vae = vaes.find(name => spec.vaes.test(basename(name)));
    if (!encoder || !vae || spec.nodes.some(node => !info[node])) continue;
    for (const unet of choices(info, "UNETLoader", "unet_name")) {
      if (!spec.weights.test(basename(unet))) continue;
      recipes.push({ id: "local:" + unet, label: unet.replace(/\.safetensors$/i, ""), family, unet, encoder, vae, maxRefs: family === "qwen21" ? 10 : 0 });
    }
  }
  return recipes;
}

export async function localImageModels(): Promise<LocalImageModel[]> {
  const target = currentBackend();
  if (target.target !== "custom") return [];
  const info = await objectInfo(target);
  const builtIn = localImageRecipes(info).map(({ id, label, maxRefs }) => ({ id, label, maxRefs }));
  const custom = (await registeredImages(info)).map(({ recipe, ...model }) => model);
  return [...builtIn, ...custom];
}

function dimensions(aspect: string) {
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(aspect);
  if (!match) throw new Error("Choose a width:height image aspect ratio.");
  const ratio = Number(match[1]) / Number(match[2]);
  if (!(ratio >= 0.2 && ratio <= 5)) throw new Error("Image aspect ratio is out of range.");
  return { width: 32 * Math.round(32 * Math.sqrt(ratio)), height: 32 * Math.round(32 / Math.sqrt(ratio)) };
}

export function localImageGraph(recipe: Recipe, prompt: string, aspect: string, refs: number, seed: number): LocalGraph {
  if (refs > recipe.maxRefs) throw new Error(`${recipe.label} takes ${recipe.maxRefs} reference images. Select Qwen Image 2.1 for local reference editing.`);
  const qwen = recipe.family === "qwen21";
  const z = recipe.family === "zimage";
  const graph: LocalGraph = {
    model: { class_type: "UNETLoader", inputs: { unet_name: recipe.unet, weight_dtype: "default" } },
    clip: { class_type: "CLIPLoader", inputs: { clip_name: recipe.encoder, type: qwen ? "qwen_image" : z ? "lumina2" : "krea2", device: "default" } },
    vae: { class_type: "VAELoader", inputs: { vae_name: recipe.vae } },
    latent: { class_type: z ? "EmptySD3LatentImage" : "EmptyLatentImage", inputs: { ...dimensions(aspect), batch_size: 1 } },
    positive: qwen
      ? { class_type: "TextEncodeQwenImage21", inputs: { clip: ["clip", 0], prompt, negative_prompt: "", resolution: 1024, vae: ["vae", 0] } }
      : { class_type: "CLIPTextEncode", inputs: { clip: ["clip", 0], text: prompt } },
    sampler: { class_type: "KSampler", inputs: {
      model: [z ? "sampling" : "model", 0], positive: ["positive", 0], negative: qwen ? ["positive", 1] : ["negative", 0],
      latent_image: ["latent", 0], steps: qwen ? 25 : 8, cfg: 1, sampler_name: z ? "res_multistep" : "euler", scheduler: "simple", denoise: 1, seed,
    } },
    decode: { class_type: "VAEDecode", inputs: { samples: ["sampler", 0], vae: ["vae", 0] } },
    output: { class_type: "SaveImage", inputs: { images: ["decode", 0], filename_prefix: "mogfield/image" } },
  };
  if (!qwen) graph.negative = { class_type: "ConditioningZeroOut", inputs: { conditioning: ["positive", 0] } };
  if (z) graph.sampling = { class_type: "ModelSamplingAuraFlow", inputs: { model: ["model", 0], shift: 3 } };
  for (let index = 0; index < refs; index++) {
    graph["ref" + index] = { class_type: "LoadImage", inputs: { image: "reference.png" } };
    graph.positive.inputs["images.image_" + (index + 1)] = ["ref" + index, 0];
  }
  return graph;
}

export async function localImage(o: { model: string; prompt: string; refPaths: string[]; aspect: string; outPath: string; signal?: AbortSignal }): Promise<void> {
  const target = currentBackend();
  if (target.target !== "custom" || !target.url) throw new Error("Connect your ComfyUI in LOCAL mode to use a local image model.");
  const info = await objectInfo(target);
  const baseUrl = target.url.replace(/\/+$/, "");
  const seed = randomInt(0, 2 ** 32);
  if (o.model.startsWith(workflowPrefix)) {
    const workflow = (await registeredImages(info)).find(model => model.id === o.model);
    if (!workflow?.recipe) throw new Error(workflow?.reason || "This image workflow is no longer registered.");
    const bound = bindImageWorkflow(workflow.recipe, o.prompt, o.refPaths, dimensions(o.aspect), seed);
    return runLocalGraph({ ...bound, outPath:o.outPath, signal:o.signal, baseUrl });
  }
  const recipe = localImageRecipes(info).find(model => model.id === o.model);
  if (!recipe) throw new Error("The selected image checkpoint or its matching encoder, VAE or nodes are missing from this ComfyUI.");
  const graph = localImageGraph(recipe, o.prompt, o.aspect, o.refPaths.length, seed);
  const uploads = o.refPaths.map((path, index) => ({ nodeId: "ref" + index, path, field: "image" }));
  await runLocalGraph({ graph, outputId: "output", outPath: o.outPath, uploads, signal: o.signal, baseUrl });
}
