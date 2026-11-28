import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { APP_DIR } from "./config.js";
import type { ObjectInfo } from "./backend.js";
import type { LocalGraph } from "./localGraph.js";

type Binding = [nodeId: string, field: string];
type RegisteredWorkflow = {
  graph: LocalGraph; label: string; output: string; prompt: Binding; references: string[];
  width?: Binding; height?: Binding; seed?: Binding;
};
export type RegisteredImage = {
  id: string; label: string; minRefs: number; maxRefs: number; fixedSize: boolean; available: boolean;
  reason?: string; recipe?: RegisteredWorkflow;
};

const manifestSuffix = ".mogfield.json";
export const workflowPrefix = "local:workflow:";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Run only nodes that feed the explicitly selected image. ComfyUI can otherwise execute additional output nodes in an export. */
function outputBranch(raw: unknown, output: unknown): LocalGraph {
  if (!record(raw) || typeof output !== "string" || !output || !Object.hasOwn(raw, output)) throw new Error("Map output to a SaveImage node in the API export.");
  const graph: LocalGraph = Object.create(null);
  const pending = [output];
  while (pending.length) {
    const id = pending.pop()!;
    if (Object.hasOwn(graph, id)) continue;
    const node = raw[id];
    if (!Object.hasOwn(raw, id) || !record(node) || typeof node.class_type !== "string" || !record(node.inputs)) throw new Error(`Invalid API node ${id}. Export the workflow in API format.`);
    graph[id] = { class_type: node.class_type, inputs: node.inputs };
    for (const value of Object.values(node.inputs)) {
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && Number.isInteger(value[1])) pending.push(value[0]);
    }
  }
  if (graph[output].class_type !== "SaveImage") throw new Error("Choose a SaveImage output node.");
  return graph;
}

export function inspectImageWorkflow(config: unknown, workflow: unknown, info: ObjectInfo): RegisteredWorkflow {
  if (!record(config) || typeof config.label !== "string" || !config.label.trim()) throw new Error("Give the workflow a label.");
  const graph = outputBranch(workflow, config.output);
  const output = config.output as string;
  const refs = config.references ?? [];
  if (!Array.isArray(refs) || refs.length > 10 || refs.some(id => typeof id !== "string" || graph[id]?.class_type !== "LoadImage" || typeof graph[id].inputs.image !== "string") || new Set(refs).size !== refs.length) throw new Error("Map references to up to ten distinct LoadImage node IDs in order.");
  const references = refs as string[];
  const mappings = new Set(references.map(id => JSON.stringify([id,"image"])));
  function binding(name: string, kind: "string" | "number"): Binding {
    const pair = (config as Record<string, unknown>)[name];
    if (!Array.isArray(pair) || pair.length !== 2 || pair.some(v => typeof v !== "string") || !Object.hasOwn(graph, pair[0]) || !Object.hasOwn(graph[pair[0]].inputs, pair[1]) || typeof graph[pair[0]].inputs[pair[1]] !== kind) throw new Error(`Map ${name} to a ${kind} input in the selected output branch.`);
    const key = JSON.stringify(pair);
    if (mappings.has(key)) throw new Error(`The ${name} input is already mapped.`);
    mappings.add(key);
    return [pair[0], pair[1]];
  }
  const prompt = binding("prompt", "string");
  if (Boolean(config.width) !== Boolean(config.height)) throw new Error("Map both width and height to set the image shape.");
  const width = config.width ? binding("width", "number") : undefined;
  const height = config.height ? binding("height", "number") : undefined;
  const seed = config.seed ? binding("seed", "number") : undefined;
  for (const [id, node] of Object.entries(graph)) {
    if (!Object.hasOwn(info, node.class_type)) throw new Error(`Missing ComfyUI node ${node.class_type}.`);
    const spec = info[node.class_type] as ObjectInfo[string] & {api_node?: boolean; category?: string; input?: {hidden?: Record<string, unknown>}};
    if (spec.api_node || /^api(?: node|s?\/)/i.test(spec.category ?? "") || Object.values(spec.input?.hidden ?? {}).some(v => v === "API_KEY_COMFY_ORG" || v === "AUTH_TOKEN_COMFY_ORG")) throw new Error(`Partner API node ${node.class_type} needs a hosted provider.`);
    if (node.class_type === "LoadImage" && !references.includes(id)) throw new Error(`Map LoadImage ${id} in references.`);
    for (const [field, value] of Object.entries(node.inputs)) {
      if (typeof value !== "string" || mappings.has(JSON.stringify([id,field]))) continue;
      const type = spec.input?.required?.[field] ?? spec.input?.optional?.[field];
      const choices = Array.isArray(type?.[0]) ? type[0] : type?.[0] === "COMBO" ? (type[1] as {options?: unknown[]} | undefined)?.options : undefined;
      if (Array.isArray(choices) && !choices.includes(value)) throw new Error(`${node.class_type}.${field} does not list ${value}.`);
    }
  }
  return {graph, label:config.label.trim(), output, prompt, width, height, seed, references};
}

export async function registeredImages(info: ObjectInfo): Promise<RegisteredImage[]> {
  const directory = process.env.MOGFIELD_IMAGE_WORKFLOW_DIR || join(APP_DIR, ".private-data", "image-workflows");
  let names: string[];
  try { names = await readdir(directory); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  return Promise.all(names.filter(name => name.endsWith(manifestSuffix)).sort().map(async name => {
    const slug = name.slice(0, -manifestSuffix.length);
    const id = workflowPrefix + slug;
    let label = slug;
    try {
      const config: unknown = JSON.parse(await readFile(join(directory, name), "utf8"));
      if (!record(config) || typeof config.workflow !== "string" || basename(config.workflow) !== config.workflow || !config.workflow.endsWith(".json")) throw new Error("Set workflow to an API export filename in the same directory.");
      if (typeof config.label === "string" && config.label.trim()) label = config.label.trim();
      let graph: unknown;
      try { graph = JSON.parse(await readFile(join(directory, config.workflow), "utf8")); }
      catch { throw new Error(`Could not read the JSON workflow ${config.workflow}.`); }
      const recipe = inspectImageWorkflow(config, graph, info);
      const n = recipe.references.length;
      return { id, label, minRefs:n, maxRefs:n, fixedSize:!recipe.width, available:true, recipe };
    } catch (e) {
      return { id, label, minRefs:0, maxRefs:0, fixedSize:true, available:false, reason:e instanceof SyntaxError ? "Invalid manifest JSON." : (e as Error).message };
    }
  }));
}

export function bindImageWorkflow(recipe: RegisteredWorkflow, prompt: string, refs: string[], size: {width:number; height:number}, seed: number) {
  if (refs.length !== recipe.references.length) throw new Error(`${recipe.label} needs exactly ${recipe.references.length} reference picture(s).`);
  const graph = structuredClone(recipe.graph);
  function write(binding: Binding, value: unknown) { graph[binding[0]].inputs[binding[1]] = value; }
  write(recipe.prompt, prompt);
  if (recipe.width && recipe.height) { write(recipe.width, size.width); write(recipe.height, size.height); }
  if (recipe.seed) write(recipe.seed, seed);
  graph[recipe.output].inputs.filename_prefix = "mogfield/image";
  const uploads = refs.map((path, index) => ({nodeId:recipe.references[index], field:"image", path}));
  return { graph, uploads, outputId:recipe.output };
}
