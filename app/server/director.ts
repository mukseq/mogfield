// The Director handles text only. Credentials stay on the server.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DATA_DIR } from "./config.js";

export type DirectorProvider = "local" | "openai" | "grok";
export interface DirectorChoice { provider: DirectorProvider; model: string }
const FILE = join(DATA_DIR, "director.json");
export const LOCAL_AGENT_URL = (process.env.MOGFIELD_AGENT_URL?.trim() || "http://127.0.0.1:11434/v1").replace(/\/+$/, "");
export const directorDefaults = {
  local: process.env.MOGFIELD_AGENT_LOCAL_MODEL || "granite4:3b",
  openai: process.env.MOGFIELD_OPENAI_DIRECTOR_MODEL || "gpt-5-mini",
  grok: process.env.MOGFIELD_GROK_DIRECTOR_MODEL || "grok-4.3",
};
export function isDirectorChoice(v: unknown): v is DirectorChoice {
  if (!v || typeof v !== "object") return false;
  const d = v as Partial<DirectorChoice>;
  return (d.provider === "local" || d.provider === "openai" || d.provider === "grok")
    && typeof d.model === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,149}$/.test(d.model)
    && !(d.provider === "local" && /(?:-cloud|:cloud)$/i.test(d.model));
}
let choice: DirectorChoice = { provider: "local", model: directorDefaults.local };
try {
  const saved = JSON.parse(readFileSync(FILE, "utf8"));
  if (isDirectorChoice(saved)) choice = { provider: saved.provider, model: saved.model };
  else if (process.env.MOGFIELD_AGENT_URL && typeof saved.repo === "string" && typeof saved.quant === "string")
    choice = { provider: "local", model: `hf.co/${saved.repo}:${saved.quant}` };
} catch { /* first run */ }
export const directorChoice = () => ({ ...choice });
export const directorLabel = () => `${choice.provider} · ${choice.model}`;
export async function setDirector(c: DirectorChoice): Promise<void> {
  if (!isDirectorChoice(c)) throw new Error("Choose a provider and a valid model ID");
  const tmp = `${FILE}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(c), { mode: 0o600 });
  await rename(tmp, FILE);
  choice = { ...c };
}
export function quantOf(file: string): string | undefined {
  return /[-_.]((?:I?Q\d+(?:_[A-Z0-9]+)*)|BF16|F16|F32)(?:-\d{5}-of-\d{5})?\.gguf$/i.exec(file)?.[1]?.toUpperCase();
}
export async function loadedModels(): Promise<{ running: boolean; models: string[] }> {
  try {
    const res = await fetch(`${LOCAL_AGENT_URL}/models`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) throw new Error("unavailable");
    const data = await res.json() as { data?: { id: string }[] };
    return { running: true, models: (data.data ?? []).map(x => x.id).filter(model => isDirectorChoice({ provider: "local", model })) };
  } catch { return { running: false, models: [] }; }
}
export function directorKey(provider: DirectorProvider) {
  return provider === "grok" ? process.env.XAI_API_KEY?.trim() : provider === "openai" ? process.env.OPENAI_API_KEY?.trim() : undefined;
}
export async function directorChat(selected: DirectorChoice, system: string, messages: { role: string; content: string }[], schema: object) {
  const key = directorKey(selected.provider);
  if (selected.provider !== "local" && !key) throw new Error(`Configure ${selected.provider === "openai" ? "OPENAI_API_KEY" : "XAI_API_KEY"} on the server`);
  const local = selected.provider === "local";
  const url = local ? LOCAL_AGENT_URL : selected.provider === "grok" ? "https://api.x.ai/v1" : "https://api.openai.com/v1";
  const conversation = [{ role: "system", content: system }, ...messages];
  // The native Ollama endpoint can keep a local Director on CPU during GPU renders.
  if (local && process.env.MOGFIELD_DIRECTOR_DEVICE === "cpu") {
    const res = await fetch(`${url.replace(/\/v1$/, "")}/api/chat`, {
      method: "POST", headers: {"content-type":"application/json"},
      body: JSON.stringify({model:selected.model,messages:conversation,format:schema,stream:false,think:false,keep_alive:0,
        options:{num_gpu:0,num_ctx:8192,num_predict:4000}}),
      signal: AbortSignal.timeout(15 * 60_000),
    });
    if (!res.ok) throw new Error(`Ollama Director returned HTTP ${res.status} for ${selected.model}`);
    const data = await res.json() as {message?:{content?:string};done_reason?:string};
    if (data.done_reason === "length") throw new Error("The storyboard exceeded the output limit. Ask for fewer shots.");
    if (!data.message?.content) throw new Error("Ollama returned no storyboard response");
    return data.message.content;
  }
  const res = await fetch(`${url}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({
      model: selected.model,
      ...(selected.provider === "openai" ? { max_completion_tokens: 12000 } : { max_tokens: local ? 6000 : 12000 }),
      messages: conversation,
      response_format: { type: "json_schema", json_schema: { name: "director", strict: true, schema } },
    }),
    signal: AbortSignal.timeout(15 * 60_000),
  });
  if (!res.ok) throw new Error(`${selected.provider} Director returned HTTP ${res.status} for ${selected.model}`);
  const data = await res.json() as { choices?: { message?: { content?: string }; finish_reason?: string }[] };
  const result = data.choices?.[0];
  if (result?.finish_reason === "length") throw new Error("The storyboard exceeded the output limit. Ask for fewer shots.");
  if (!result?.message?.content) throw new Error("The Director returned no storyboard response");
  return result.message.content;
}
