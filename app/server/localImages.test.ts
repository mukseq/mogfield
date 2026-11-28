import test from "node:test";
import assert from "node:assert/strict";
import { localImageGraph, localImageRecipes } from "./localImages.js";
import type { ObjectInfo } from "./backend.js";

const info: ObjectInfo = Object.fromEntries(["KSampler", "VAEDecode", "SaveImage", "TextEncodeQwenImage21", "LoadImage", "EmptyLatentImage", "CLIPTextEncode", "ConditioningZeroOut"].map(n => [n, {}]));
info.UNETLoader = { input: { required: { unet_name: [["krea2_turbo.safetensors", "qwen_image_2.1.safetensors", "minimax_h3_fl2va.safetensors"]] } } };
info.VAELoader = { input: { required: { vae_name: [["qwen_image_vae.safetensors", "qwen_image_2.1_vae_bf16.safetensors"]] } } };
info.CLIPLoader = { input: { required: { clip_name: [["qwen3vl_4b_int8.safetensors", "qwen3vl_8b_int8.safetensors"]] } } };

test("catalog only exposes locally supported complete loader chains", () => {
  const recipes = localImageRecipes(info);
  assert.deepEqual(recipes.map(r => r.family), ["krea2", "qwen21"]);
  assert.equal(localImageRecipes({ ...info, CLIPLoader: {} }).length, 0);
  assert.deepEqual(localImageRecipes({ ...info, TextEncodeQwenImage21: undefined } as unknown as ObjectInfo).map(r => r.family), ["krea2"]);
});

test("Qwen keeps ordered reference images and requested aspect", () => {
  const recipe = localImageRecipes(info).find(r => r.family === "qwen21")!;
  const graph = localImageGraph(recipe, "use the second prop", "16:9", 2, 42);
  assert.deepEqual(graph.positive.inputs["images.image_2"], ["ref1", 0]);
  assert.deepEqual(graph.sampler.inputs.negative, ["positive", 1]);
  assert.equal(graph.ref0.class_type, "LoadImage");
  assert.ok(Number(graph.latent.inputs.width) > Number(graph.latent.inputs.height));
});

test("a text-only model rejects references instead of ignoring them", () => {
  const recipe = localImageRecipes(info).find(r => r.family === "krea2")!;
  assert.throws(() => localImageGraph(recipe, "prompt", "1:1", 1, 42), /reference images/);
  assert.throws(() => localImageGraph(recipe, "prompt", "1:0", 0, 42), /aspect ratio/);
});
