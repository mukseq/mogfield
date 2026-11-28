import test from "node:test";
import assert from "node:assert/strict";
import { bindImageWorkflow, inspectImageWorkflow } from "./imageWorkflows.js";
import type { ObjectInfo } from "./backend.js";

const graph = {
  "1": { class_type: "LoadImage", inputs: { image: "reference.png" } },
  "2": { class_type: "TextOverlay", inputs: { image: ["1", 0], text: "old" } },
  "3": { class_type: "SaveImage", inputs: { images: ["2", 0], filename_prefix: "original" } },
};
const registration = { label: "Slate", workflow: "slate.json", prompt: ["2", "text"], references: ["1"], output: "3" };
const info: ObjectInfo = { LoadImage: {}, TextOverlay: {}, SaveImage: {} };

test("binds a prompt, ordered uploads and output without mutating the exported graph", () => {
  const recipe = inspectImageWorkflow(registration, graph, info);
  const result = bindImageWorkflow(recipe, "Scene eight", ["/tmp/input.png"], {width:512, height:512}, 42);
  assert.equal(result.graph["2"].inputs.text, "Scene eight");
  assert.equal(result.outputId, "3");
  assert.deepEqual(result.uploads, [{nodeId:"1", field:"image", path:"/tmp/input.png"}]);
  assert.equal(graph["2"].inputs.text, "old");
  assert.throws(() => bindImageWorkflow(recipe, "slate", [], {width:512,height:512}, 1), /1 reference/);
});

test("checks node classes, loader choices including LoRAs, local-only nodes and reachable bindings", () => {
  assert.throws(() => inspectImageWorkflow(registration, graph, {LoadImage:{}, SaveImage:{}}), /TextOverlay/);
  const custom = { ...graph, "2": { class_type: "TextOverlay", inputs: { ...graph["2"].inputs, lora_name: "missing.safetensors" } } };
  assert.throws(() => inspectImageWorkflow(registration, custom, {...info, TextOverlay: { input:{required:{lora_name:["COMBO", {options:["installed.safetensors"]}]}}}}), /missing.safetensors/);
  assert.throws(() => inspectImageWorkflow(registration, graph, {...info, TextOverlay: {api_node:true}} as ObjectInfo), /partner|API node/i);
  assert.throws(() => inspectImageWorkflow({...registration, references: []}, graph, info), /map.*LoadImage/i);
  assert.throws(() => inspectImageWorkflow({...registration, output:"2"}, graph, info), /SaveImage/);
  assert.throws(() => inspectImageWorkflow({...registration, prompt:["1","image"]}, graph, info), /prompt|mapped/i);
  assert.throws(() => inspectImageWorkflow({...registration, prompt:["9","text"]}, graph, info), /prompt/i);
});

test("maps the requested dimensions and random seed while preserving other workflow settings", () => {
  const graphWithSize = { ...graph, "2": { ...graph["2"], inputs:{...graph["2"].inputs, width:64, height:64, seed:15, widget:"unchanged"} } };
  const m = { ...registration, width:["2","width"], height:["2","height"], seed:["2","seed"] };
  const recipe = inspectImageWorkflow(m, graphWithSize, info);
  const result = bindImageWorkflow(recipe, "test", ["/tmp/ref.png"], {width:1024,height:640}, 97);
  assert.deepEqual(result.graph["2"].inputs, {image:["1",0], text:"test", width:1024, height:640, seed:97, widget:"unchanged"});
  assert.throws(() => inspectImageWorkflow({...m,height:undefined}, graphWithSize,info), /width and height/);
});
