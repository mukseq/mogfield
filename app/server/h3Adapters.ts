import type { ObjectInfo } from "./backend.js";

export type H3AdapterModel = "pika-h3" | "dmd-h3" | "lightx2v-h3";
export type H3Mode = "fl2va" | "ref2va";

// Schedules from ModelTC/Minimax-H3-Turbo and drbaph/MiniMax-H3-Turbo-Lora-ComfyUI.
export const H3_ADAPTERS = {
  "pika-h3": { fl2va: "pika_h3_flex_fl2va_v1_bf16.safetensors", ref2va: "pika_h3_flex_ref2va_v1_bf16.safetensors" },
  "dmd-h3": { fl2va: "minimax_h3_dmd_fl2va_8step_turbo_pruned.safetensors", ref2va: "minimax_h3_dmd_ref2va_8step_turbo_pruned.safetensors" },
  "lightx2v-h3": { fl2va: "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors", ref2va: "minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors" },
} as const;

export function isH3Adapter(model: string): model is H3AdapterModel {
  return Object.hasOwn(H3_ADAPTERS, model);
}

/** Comfy returns its own loader keys, including subfolders and OS-specific separators. */
export function installedH3Adapter(info: ObjectInfo, model: H3AdapterModel, mode: H3Mode): string | undefined {
  return installedH3File(info, H3_ADAPTERS[model][mode]);
}

export function installedH3File(info: ObjectInfo, filename: string): string | undefined {
  const field = info.LoraLoaderModelOnly?.input?.required?.lora_name;
  const options = Array.isArray(field?.[0]) ? field[0] : (field?.[1] as { options?: unknown[] } | undefined)?.options;
  if (!Array.isArray(options)) return;
  const matches = options.filter((name): name is string => typeof name === "string" && name.replaceAll(String.fromCharCode(92), "/").split("/").pop() === filename);
  return matches.includes(filename) ? filename : matches.sort()[0];
}
