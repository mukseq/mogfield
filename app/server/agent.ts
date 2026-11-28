import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { OwnedMap, onPurged } from "./scope.js";
import { jsonStore } from "./jsonStore.js";
import { basename, join } from "node:path";
import type { Hono } from "hono";
import { currentBackend } from "./backend.js";
import { studioImage, studioImageModels } from "./studioImages.js";
import { LOCAL_AGENT_URL, directorChoice, directorLabel, directorChat, isDirectorChoice, directorKey, directorDefaults, loadedModels, setDirector } from "./director.js";
import { bindExportAdapters, framesGraph } from "./frames.js";
import { DATA_DIR, RENDER_DIR } from "./config.js";
import { concatShots } from "./media.js";
import {
  FRAME_MODELS, T2V_ASPECTS, isLocalH3, frameModelUsd, snapSeconds, agentFrameRefs, supportsReferenceCount,
  type AgentBoard, type AgentProject, type AgentSettings, type AgentShot, type FrameModel, type T2vAspect,
} from "./shared.js";
import { listTakes, startFramesTake } from "./t2v.js";

const FILE = join(DATA_DIR, "agent.json");
const MAX_SHOTS = 12;

type ClipLookup = (id: string) => {path: string} | undefined;
type CastLookup = (id: string) => { path: string; prompt: string; url: string } | undefined;

const projects = new OwnedMap<AgentProject>();
(() => {
  if (!existsSync(FILE)) return;
  try {
    for (const p of JSON.parse(readFileSync(FILE, "utf8")) as AgentProject[]) {
      // work that was running when the server stopped will not finish
      p.thinking = false;
      for (const s of p.board?.shots ?? []) if (s.frame?.status === "running") s.frame = { status: "failed", error: "Interrupted by a server restart" };
      if (p.film?.status === "running") p.film = { status: "failed", error: "Interrupted by a server restart" };
      for (const s of p.board?.shots ?? []) s.queued = false;
      projects.set(p.id, p);
    }
  } catch {
    /* unreadable: start empty */
  }
})();
/** New projects use the native H3 graph. */
export function defaultSettings(): AgentSettings {
  return currentBackend().target === "custom"
    ? { model: "native-h3", quality: "480p", aspect: "9:16", audio: true }
    : { model: "seedance-2-0", quality: "720p", aspect: "9:16", audio: true };
}
const settingsOf = (p: AgentProject) => p.settings ?? defaultSettings();

const writeProjects = jsonStore(FILE);
const save = () => writeProjects(projects.all()).catch(error => console.error("Could not persist Director projects:", error.message));

function rendering(p: AgentProject) {
  const active = new Set(listTakes().filter(t => ["running","queued"].includes(t.status)).map(t => t.id));
  return p.film?.status === "running" || p.board?.shots.some(s => s.queued || s.frame?.status === "running" || (s.takeId && active.has(s.takeId)));
}
onPurged(() => void save());
const touch = (p: AgentProject) => {
  p.updatedAt = Date.now();
  void save();
};

/* ------------------------------------------------------------------ the director */

const MODEL_NOTES = (Object.keys(FRAME_MODELS) as FrameModel[]).filter(isLocalH3)
  .map((id) => {
    const m = FRAME_MODELS[id];
    const price = "open weights on the user's own ComfyUI";
    return `- "${id}": ${m.label}, ${m.min}-${m.max} s, qualities ${m.qualities.join("/")}, ${price}`;
  })
  .join("\n");

const SYSTEM = `You are the director and cinematographer inside MOGFIELD, an open-source AI film studio that runs on ComfyUI. The user tells you what they want to make; you turn it into a shot-by-shot storyboard that MOGFIELD will draw as key frames and then film, one video clip per shot, cut together in order.

You think and speak like a working film director and DP:
- Shot sizes: EWS, WS, MWS, MS, MCU, CU, ECU, insert. Coverage: establishing shot, master, over-the-shoulder, reverse, two-shot, cutaway, insert, POV.
- Angles: eye level, low angle, high angle, overhead / bird's-eye, worm's-eye, Dutch tilt.
- Movement: static, push in, pull out, pan, tilt, dolly, truck, tracking, crane / jib, handheld, Steadicam, orbit, whip pan, rack focus, dolly zoom.
- Lenses: 14-24mm wide, 35mm, 50mm normal, 85mm portrait, 135mm+ telephoto, anamorphic, macro; shallow vs deep depth of field.
- Light: key / fill / back light, motivated light, practicals, golden hour, blue hour, high-key, low-key, chiaroscuro, rim light, silhouette, neon, overcast soft light.
- Composition and grammar: rule of thirds, leading lines, symmetry, negative space, headroom, the 180-degree rule, eyeline match, match cut, smash cut, J / L cut, montage, pacing.
- Look: colour palette, grade, film stock and grain, era, genre references.
Use these terms naturally and briefly explain one when it helps the user.

How a conversation goes:
1. If the idea is too thin to storyboard (no subject, no feeling, no length or format), ask at most 3 short, concrete questions and offer sensible defaults. Never ask more than one round of questions: if the user says "you decide" or answers, write the storyboard.
2. Otherwise write the storyboard right away. Usually 3-6 shots; at most ${MAX_SHOTS}. Total length about what the user asked for (default 15-25 s).
3. When the user asks for changes, return the whole updated storyboard. Keep shots that did not change exactly as they were (same text), so their approved frames are kept.
4. You never generate anything yourself. MOGFIELD asks the user to approve the storyboard, then the key frames, then the filming, each with its price. Tell the user what the next approval is.

Writing the prompts:
- "framePrompt" is one still image: subject, action frozen mid-moment, setting, composition, shot size, angle, lens, light, colour. Present tense, 40-90 words, no camera movement words.
- "videoPrompt" is what happens in that shot from that first frame: the action and performance over the shot's seconds, the camera movement, and how the shot ends. 40-90 words.
- Every shot must END CLEANLY, ready for the cut: the action completes inside the shot and the last second is a settled frame with the subjects still in shot. Never end on a whip pan, a tilt up to the sky, the camera leaving the subject, an empty frame, smoke filling the screen or a character walking out. Plan each ending so it cuts naturally into the next shot (eyeline, direction of movement, match on action).
- Give action shots enough time: 4-6 s for a shot with real action, 3 s only for a quick insert.
- Repeat each character's look (face, hair, age, wardrobe) word for word in every prompt they appear in, and repeat the style, so every shot looks like the same film.
- Real people: only by the user's own pictures (the cast). Never name or imitate celebrities. No logos, no on-screen text unless asked.

Video models (one for the whole film; use the project's model, quality, shape and sound given with each message unless the user asks for something else; the H3 options run on the user's own ComfyUI and named adapters require the corresponding weights; every shot's seconds must fit the model):
${MODEL_NOTES}
Aspect ratios: ${Object.keys(T2V_ASPECTS).join(", ")} (default 9:16 for social, 16:9 or 21:9 for cinematic).

Answer with ONE JSON object and nothing else:
{
  "reply": "what you say to the user: short, warm, in plain words, 1-5 sentences",
  "questions": ["only when you need answers before storyboarding"],
  "storyboard": null or {
    "title": "...", "logline": "one sentence", "style": "the look in one sentence, repeated in prompts",
    "aspect": "9:16", "model": "native-h3", "quality": "480p", "audio": true,
    "characters": [{ "name": "...", "look": "face, hair, age, wardrobe", "cast": 1 }],
    "shots": [{ "title": "...", "size": "WS", "angle": "eye level", "movement": "slow push in", "lens": "35mm", "lighting": "...", "seconds": 5, "action": "...", "sound": "...", "framePrompt": "...", "videoPrompt": "...", "cast": [1] }]
  }
}
"cast" numbers point at the user's attached cast pictures (1 = the first); leave them out when no pictures are attached. Return "storyboard": null while you are only asking questions or chatting.`;

type DirectorAnswer = { reply?: string; questions?: unknown; storyboard?: unknown };

// The answer's shape, sent to the local server as a JSON schema: llama-server turns it into a
// grammar, so even a small model always returns a storyboard the app can read.
const STR = { type: "string" };
const ANSWER_SCHEMA = {
  type: "object", additionalProperties: false,
  properties: {
    reply: STR,
    questions: { type: "array", items: STR, maxItems: 3 },
    storyboard: {
      anyOf: [
        { type: "null" },
        {
          type: "object", additionalProperties: false,
          properties: {
            title: STR, logline: STR, style: STR, aspect: STR, model: STR, quality: STR, audio: { type: "boolean" },
            characters: { type: "array", maxItems: 12, items: { type: "object", additionalProperties: false, properties: { name: STR, look: STR, cast: { type: "integer" } }, required: ["name", "look", "cast"] } },
            shots: {
              type: "array", minItems: 1, maxItems: MAX_SHOTS,
              items: {
                type: "object", additionalProperties: false,
                properties: { title: STR, size: STR, angle: STR, movement: STR, lens: STR, lighting: STR, seconds: { type: "number" }, action: STR, sound: STR, framePrompt: STR, videoPrompt: STR, cast: { type: "array", items: { type: "integer" } } },
                required: ["title", "size", "angle", "movement", "lens", "lighting", "seconds", "action", "sound", "framePrompt", "videoPrompt","cast"],
              },
            },
          },
          required: ["title", "logline", "style", "aspect", "model", "quality","audio","characters","shots"],
        },
      ],
    },
  },
  required: ["reply", "questions", "storyboard"],
};

function parseAnswer(text: string): DirectorAnswer {
  const a = text.indexOf("{");
  const b = text.lastIndexOf("}");
  if (a < 0 || b <= a) return { reply: text.trim() };
  try {
    return JSON.parse(text.slice(a, b + 1)) as DirectorAnswer;
  } catch {
    return { reply: text.slice(0, a).trim() || "I lost my notes there. Could you say that again?" };
  }
}

const str = (v: unknown, max = 600) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** The director's storyboard, made safe: known model, lengths the model can make, at most 12 shots; unchanged shots keep their frames. */
export function cleanBoard(raw: unknown, castIds: string[], prev: AgentBoard | undefined, settings: AgentSettings): AgentBoard | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const model: FrameModel = settings.model;
  const m = FRAME_MODELS[model];
  const quality = typeof r.quality === "string" && m.qualities.includes(r.quality) ? r.quality : m.qualities.includes(settings.quality) ? settings.quality : m.qualities[0];
  const aspect: T2vAspect = typeof r.aspect === "string" && r.aspect in T2V_ASPECTS ? (r.aspect as T2vAspect) : prev?.aspect ?? settings.aspect;
  const cast = (v: unknown) => (Array.isArray(v) ? v.map((n) => castIds[Number(n) - 1]).filter((x): x is string => !!x) : []);
  const characters = (Array.isArray(r.characters) ? r.characters : []).slice(0, 12).map((x) => {
    const c = (x ?? {}) as Record<string, unknown>;
    return { name: str(c.name, 60), look: str(c.look, 400), castId: cast([c.cast])[0] };
  });
  const board: AgentBoard = {
    title: str(r.title, 80) || "Untitled", logline: str(r.logline, 300), style: str(r.style, 400),
    aspect, model, quality, audio: typeof r.audio === "boolean" ? r.audio : prev?.audio ?? settings.audio, characters, shots: [],
  };
  const remaining = [...(prev?.shots ?? [])];
  board.shots = (Array.isArray(r.shots) ? r.shots : []).slice(0, MAX_SHOTS).map((x) => {
    const s = (x ?? {}) as Record<string, unknown>;
    const shot: AgentShot = {
      id: randomUUID().slice(0, 8),
      title: str(s.title, 80) || "Shot",
      size: str(s.size, 40), angle: str(s.angle, 60), movement: str(s.movement, 80), lens: str(s.lens, 40), lighting: str(s.lighting, 160),
      seconds: snapSeconds(model, Math.min(m.max, Math.max(m.min, Number(s.seconds) || 5))),
      action: str(s.action), sound: str(s.sound, 200),
      framePrompt: str(s.framePrompt, 1200), videoPrompt: str(s.videoPrompt, 1200),
      cast: cast(s.cast),
    };
    const sameFrame = (old: AgentShot) => old.framePrompt === shot.framePrompt && old.cast.join() === shot.cast.join();
    const previous = remaining.find(old => old.title === shot.title && sameFrame(old)) ??
      remaining.find(old => old.title === shot.title) ?? remaining.find(sameFrame);
    if (previous && prev) {
      remaining.splice(remaining.indexOf(previous), 1);
      Object.assign(shot, {
        id: previous.id, frameAssetId: previous.frameAssetId, endAssetId: previous.endAssetId,
        videoMode: previous.videoMode, referenceIds: previous.referenceIds, refClipId: previous.refClipId,
      });
      const frameMatches = Boolean(previous.frameAssetId) ||
        (sameFrame(previous) && prev.aspect === board.aspect && framePrompt(prev, previous) === framePrompt(board, shot));
      if (frameMatches) {
        shot.frame = previous.frame;
        shot.frameApproved = previous.frameApproved;
      }
      const sameReferences = (previous.referenceIds ?? previous.cast).join() === (shot.referenceIds ?? shot.cast).join();
      const imagesMatch = shot.videoMode === "ref2va" ? sameReferences : frameMatches;
      if (imagesMatch && previous.seconds === shot.seconds && prev.model === model && prev.quality === quality &&
          prev.aspect === aspect && prev.audio === board.audio && videoPrompt(prev, previous) === videoPrompt(board, shot)) {
        shot.takeId = previous.takeId;
      }
    }
    return shot;
  });
  return board.shots.length ? board : undefined;
}

async function direct(p: AgentProject, lookup: CastLookup) {
  const cast = p.castIds.map((id, i) => `${i + 1}. ${lookup(id)?.prompt ?? "a picture"}`).join("\n");
  const s = settingsOf(p);
  const context = [
    `Project: ${p.title}. Project workflow: model "${s.model}", quality ${s.quality}, aspect ${s.aspect}, sound ${s.audio ? "on" : "off"}.`,
    p.castIds.length ? `The project's cast pictures:\n${cast}` : "No cast pictures in this project.",
    p.board ? `Current storyboard:\n${JSON.stringify({ title: p.board.title, style: p.board.style, shots: p.board.shots.map(({title, size, angle, movement, lens, seconds, lighting, sound, action, framePrompt, videoPrompt, cast}) => ({title, size, angle, movement, lens, seconds, lighting, sound, action, framePrompt, videoPrompt, cast: cast.map(id => p.castIds.indexOf(id)+1)})) })}` : "No storyboard yet.",
    `Stage: ${p.stage}.`,
  ].join("\n\n");
  // the conversation so far, with the state of the project on the latest turn
  const messages = p.messages.slice(-24).map((m, i, all) => ({
    role: m.role === "user" ? "user" : "assistant",
    content: i === all.length - 1 && m.role === "user" ? `${context}\n\n---\n\n${m.text}` : m.text,
  }));
  const text = await directorChat(directorChoice(), SYSTEM, messages, ANSWER_SCHEMA);
  const answer = parseAnswer(text);
  const board = cleanBoard(answer.storyboard, p.castIds, p.board, s);
  if (board) {
    p.board = board;
    if (!p.named) p.title = board.title;
    p.settings = { ...p.settings, model: board.model, quality: board.quality, aspect: board.aspect, audio: board.audio };
    // a changed storyboard goes back for approval; drawn frames that still match are kept
    p.stage = "board";
    p.film = undefined;
  }
  p.messages.push({
    role: "agent",
    text: str(answer.reply, 4000) || (board ? "Here is the storyboard." : "Tell me more about what you want to make."),
    questions: Array.isArray(answer.questions) ? answer.questions.filter((q): q is string => typeof q === "string").slice(0, 3) : undefined,
    at: Date.now(),
  });
}

/* ------------------------------------------------------------------ frames, shots, film */

function framePrompt(b: AgentBoard, s: AgentShot): string {
  const people = b.characters.filter((c) => c.look && (s.framePrompt.includes(c.name) || s.cast.includes(c.castId ?? "-"))).map((c) => `${c.name}: ${c.look}.`).join(" ");
  return [s.framePrompt, `${s.size} shot, ${s.angle}, ${s.lens} lens. ${s.lighting}.`, people, `Look: ${b.style}`].filter(Boolean).join(" ");
}

function videoPrompt(b: AgentBoard, s: AgentShot): string {
  return [s.videoPrompt, `Camera: ${s.movement}, ${s.size}, ${s.lens}.`, s.lighting && `Light: ${s.lighting}.`, s.sound && b.audio ? `Sound: ${s.sound}.` : "", `Style: ${b.style}`, "One continuous shot, no cuts, no on-screen text."]
    .filter(Boolean)
    .join(" ");
}

const framePath = (p: AgentProject, s: AgentShot) => join(RENDER_DIR, `agent-${p.id}-${s.id}.png`);

async function frameModelFor(referenceCount: number, requested?: string) {
  const {models} = await studioImageModels();
  if (requested) {
    const selected = models.find(m => m.id === requested);
    if (!selected?.available) throw new Error("The selected keyframe model is unavailable on this server");
    if (!supportsReferenceCount(selected, referenceCount)) throw new Error(`${selected.label} cannot use ${referenceCount} reference images for this shot`);
    return selected.id;
  }
  const local = models.filter(m => m.id.startsWith("local:") && m.available && supportsReferenceCount(m, referenceCount));
  const preferred = referenceCount ? "local:qwen_image_2.1_int8_convrot.safetensors" : "local:krea2_turbo_int8_convrot.safetensors";
  const chosen = local.find(m=>m.id === preferred) ?? local[0];
  if (!chosen) throw new Error("No local keyframe model supports these reference images");
  return chosen.id;
}

async function drawFrames(p: AgentProject, ids: string[], lookup: CastLookup) {
  const b = p.board!;
  const todo = b.shots.filter((s) => ids.includes(s.id));
  for (const s of todo) {
    s.frameAssetId = undefined;
    s.frame = { status: "running" };
    s.frameApproved = false;
    s.takeId = undefined;
  }
  touch(p);
  // three at a time
  const queue = [...todo];
  const worker = async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      const shot = s;
      const out = framePath(p, shot);
      try {
        const refs = agentFrameRefs(b, shot).map(id => {
          const asset = lookup(id);
          if (!asset) throw new Error("A reference image for this shot is no longer available");
          return asset.path;
        });
        const model = await frameModelFor(refs.length, p.settings?.imageModel);
        await studioImage({model, prompt: framePrompt(b, shot), refPaths: refs, aspect: b.aspect, outPath: out});
        shot.frame = { status: "succeeded", url: `/media/renders/${basename(out)}?v=${Date.now()}` };
      } catch (e) {
        shot.frame = { status: "failed", error: (e as Error).message.slice(0, 300) };
      }
      touch(p);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

/** Comfy runs a handful of partner jobs at once per account: shots wait their turn, four at a time. */
const FILM_SLOTS = 4;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function shotInputs(p: AgentProject, s: AgentShot, lookup: CastLookup, clips: ClipLookup) {
  const asset = (id: string) => {
    const file = lookup(id);
    if (!file) throw new Error(`An image for ${s.title} is no longer available`);
    return { id, path: file.path };
  };
  if (s.videoMode === "ref2va") {
    const refs = (s.referenceIds ?? s.cast).map(asset);
    const clip = s.refClipId ? clips(s.refClipId) : undefined;
    if (s.refClipId && !clip) throw new Error(`Reference clip for ${s.title} is unavailable`);
    if (!refs.length && !clip) throw new Error(`Choose a reference image or video for ${s.title}`);
    return { refs, refVideo: clip && s.refClipId ? {id:s.refClipId,path:clip.path} : undefined };
  }
  return { start: s.frameAssetId ? asset(s.frameAssetId) : { id: `agent-${s.id}`, path: framePath(p,s) }, end: s.endAssetId ? asset(s.endAssetId) : undefined };
}

function filmShots(p: AgentProject, ids: string[], lookup: CastLookup, clips: ClipLookup) {
  const b = p.board!;
  const todo = b.shots.filter((x) => ids.includes(x.id));
  for (const s of todo) Object.assign(s, { takeId: undefined, queued: true });
  p.film = undefined;
  touch(p);
  const worker = async () => {
    for (let s = todo.shift(); s; s = todo.shift()) {
      const take = startFramesTake({
        prompt: videoPrompt(b, s), model: b.model, quality: b.quality, seconds: s.seconds, aspect: b.aspect, audio: b.audio,
        ...shotInputs(p,s,lookup,clips),
      });
      Object.assign(s, { takeId: take.id, queued: false });
      touch(p);
      while (take.status === "running" || take.status === "queued") await sleep(3000);
    }
  };
  void Promise.all(Array.from({ length: FILM_SLOTS }, worker)).then(() => {
    if (projects.get(p.id) === p) withTakes(p);
  }).catch(e => {
    // A file can disappear between validation and the start of a queued shot.
    for (const s of b.shots) s.queued = false;
    p.film = { status: "failed", error: (e as Error).message.slice(0, 300) };
    touch(p);
  });
}

/** The shots' takes as they stand; when all are done, cut them together once. */
function withTakes(p: AgentProject) {
  const takes = new Map(listTakes().map((t) => [t.id, t]));
  const shots = (p.board?.shots ?? []).map((s) => {
    const t = s.takeId ? takes.get(s.takeId) : undefined;
    if (!t && s.queued) return { ...s, take: { status: "queued" as const, progress: 0, message: "Waiting for a free slot" } };
    return { ...s, take: t && { status: t.status, progress: t.progress, message: t.message, url: t.url, error: t.error } };
  });
  if (p.stage === "shots" && !p.film && shots.length && shots.every((s) => s.take?.status === "succeeded")) {
    const out = join(RENDER_DIR, `agent-${p.id}-film.mp4`);
    p.film = { status: "running" };
    touch(p);
    concatShots(shots.map((s) => join(RENDER_DIR, basename(s.take!.url!))), out)
      .then(() => {
        p.film = { status: "succeeded", url: `/media/renders/${basename(out)}?v=${Date.now()}` };
        p.stage = "film";
      })
      .catch((e) => (p.film = { status: "failed", error: (e as Error).message.slice(0, 300) }))
      .finally(() => touch(p));
  }
  return { ...p, board: p.board && { ...p.board, shots } };
}

/** What the next approval costs. */
function quote(p: AgentProject) {
  const b = p.board;
  if (!b) return { frames: 0, shots: 0 };
  return {
    frames: 0,
    shots: b.shots.reduce((sum, s) => sum + frameModelUsd(b.model, b.quality, s.seconds), 0),
  };
}

/** The whole project as one ComfyUI graph (API format): every shot's workflow side by
 *  side, shot n's nodes numbered n*1000+, starting on that shot's key frame. */
export function projectGraph(p: AgentProject, lookup: CastLookup = () => undefined, clips: ClipLookup = () => undefined) {
  const b = p.board;
  if (!b) return null;
  const graph: Record<string, { class_type: string; inputs: Record<string, unknown>; _meta: { title: string } }> = {};
  b.shots.forEach((s, i) => {
    const n = i + 1;
    const {start,end,refs,refVideo} = shotInputs(p,s,lookup,clips);
    const { graph: g } = framesGraph({ model: b.model, prompt: videoPrompt(b, s), startFrame: start?.path, endFrame: end?.path, refs:refs?.map(r=>r.path), refVideo: refVideo && {path:refVideo.path,audio:true}, quality: b.quality, seconds: s.seconds, aspect: T2V_ASPECTS[b.aspect], audio: b.audio });
    const id = (x: string) => String(n * 1000 + Number(x));
    for (const [k, node] of Object.entries(g)) {
      const inputs = Object.fromEntries(Object.entries(node.inputs).map(([f, v]) => [f, Array.isArray(v) && v.length === 2 && typeof v[0] === "string" ? [id(v[0]), v[1]] : v]));
      if (node.class_type === "SaveVideo") inputs.filename_prefix = `mogfield/${p.id}/shot-${n}`;
      graph[id(k)] = { class_type: node.class_type, inputs, _meta: { title: `Shot ${n} · ${node._meta.title}` } };
    }
  });
  return graph;
}

/* ------------------------------------------------------------------ routes */

export function agentRoutes(app: Hono, lookup: CastLookup, clips: ClipLookup = () => undefined) {
  const view = (p: AgentProject) => ({
    ...withTakes(p),
    settings: settingsOf(p),
    // the project's characters with their pictures, including ones uploaded only into this project
    cast: p.castIds.map((id) => lookup(id)).map((c, i) => c && { id: p.castIds[i], url: c.url, prompt: c.prompt }).filter((c): c is { id: string; url: string; prompt: string } => !!c),
    quote: quote(p),
    director: directorLabel(),
  });
  const cleanSettings = (b: Record<string, unknown>, base: AgentSettings): AgentSettings => {
    const model = typeof b.model === "string" && b.model in FRAME_MODELS ? (b.model as FrameModel) : base.model;
    const qualities = FRAME_MODELS[model].qualities;
    const quality = typeof b.quality === "string" && qualities.includes(b.quality) ? b.quality : qualities.includes(base.quality) ? base.quality : qualities[0];
    const aspect = typeof b.aspect === "string" && b.aspect in T2V_ASPECTS ? (b.aspect as T2vAspect) : base.aspect;
    return { model, quality, aspect, imageModel: typeof b.imageModel === "string" ? b.imageModel.slice(0,220) : base.imageModel, audio: typeof b.audio === "boolean" ? b.audio : base.audio };
  };
  const need = (id: string) => projects.get(id);
  const hasKey = () => !!process.env.COMFY_API_KEY?.trim();

  app.get("/api/agent", (c) => c.json([...projects.values()].sort((a, b) => b.updatedAt - a.updatedAt).map((p) => ({ id: p.id, title: p.title, stage: p.stage, updatedAt: p.updatedAt, model: settingsOf(p).model, cast: p.castIds.length, thumb: p.board?.shots.find((s) => s.frame?.url)?.frame?.url }))));

  app.get("/api/agent/director", async (c) => {
    const loaded = await loadedModels();
    return c.json({ choice: directorChoice(), label: directorLabel(), defaults: directorDefaults, localUrl: LOCAL_AGENT_URL, installed: loaded.models, available: { local: loaded.running, openai: !!directorKey("openai"), grok: !!directorKey("grok") } });
  });
  app.post("/api/agent/director", async (c) => {
    const input = await c.req.json().catch(() => ({}));
    if (!isDirectorChoice(input)) return c.json({ error: "Choose a valid Director provider and model" }, 400);
    await setDirector({ provider: input.provider, model: input.model });
    return c.json({choice: directorChoice(), label: directorLabel()});
  });

  // a new project: its own name, workflow and cast
  app.post("/api/agent", async (c) => {
    const now = Date.now();
    const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const title = str(b.title, 80);
    const p: AgentProject = {
      id: randomUUID().slice(0, 8), title: title || "New film", named: !!title, stage: "brief", messages: [],
      castIds: Array.isArray(b.castIds) ? b.castIds.filter((x): x is string => typeof x === "string" && !!lookup(x)).slice(0, 12) : [],
      settings: cleanSettings(b, defaultSettings()), createdAt: now, updatedAt: now,
    };
    projects.set(p.id, p);
    touch(p);
    return c.json(view(p));
  });

  app.get("/api/agent/:id", (c) => {
    const p = need(c.req.param("id"));
    return p ? c.json(view(p)) : c.json({ error: "no such project" }, 404);
  });

  // rename, set the project's cast, or change its workflow
  app.patch("/api/agent/:id", async (c) => {
    const p = need(c.req.param("id"));
    if (!p) return c.json({ error: "no such project" }, 404);
    const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const title = str(b.title, 80);
    if (title) Object.assign(p, { title, named: true });
    if (Array.isArray(b.castIds)) p.castIds = b.castIds.filter((x): x is string => typeof x === "string" && !!lookup(x)).slice(0, 12);
    if (b.settings && typeof b.settings === "object") p.settings = cleanSettings(b.settings as Record<string, unknown>, settingsOf(p));
    touch(p);
    return c.json(view(p));
  });

  // the project as one ComfyUI workflow, every shot starting on its key frame
  app.get("/api/agent/:id/workflow", async (c) => {
    const p = need(c.req.param("id"));
    let graph;
    try { graph = p && projectGraph(p,lookup,clips); if (graph) graph = await bindExportAdapters(graph); } catch(e) { return c.json({error:(e as Error).message},400); }
    if (!p || !graph) return c.json({ error: "no storyboard yet" }, 404);
    const name = `${p.title.replace(/[^\w -]+/g, "").trim().replace(/\s+/g, "-") || "project"}.workflow.json`;
    return c.body(JSON.stringify(graph, null, 2), 200, { "content-type": "application/json", "content-disposition": `attachment; filename="${name}"` });
  });

  app.delete("/api/agent/:id", (c) => {
    projects.delete(c.req.param("id"));
    void save();
    return c.json({ ok: true });
  });

  // talk to the director; it answers in the background, the client polls the project
  app.post("/api/agent/:id/message", async (c) => {
    const p = need(c.req.param("id"));
    if (!p) return c.json({ error: "no such project" }, 404);
    // Hosted Directors use the corresponding provider key.
    const director = directorChoice();
    if (director.provider !== "local" && !directorKey(director.provider)) return c.json({error: `Configure ${director.provider === "openai" ? "OPENAI_API_KEY" : "XAI_API_KEY"} to use this Director`}, 400);
    const b = (await c.req.json().catch(() => ({}))) as { text?: unknown; castIds?: unknown };
    if (rendering(p)) return c.json({error:"Wait for the current render before revising the storyboard"},409);
    if (p.thinking) return c.json({ error: "The director is still answering" }, 409);
    const text = str(b.text, 4000);
    if (!text) return c.json({ error: "say what you want to make" }, 400);
    if (Array.isArray(b.castIds)) p.castIds = b.castIds.filter((x): x is string => typeof x === "string" && !!lookup(x)).slice(0, 12);
    p.messages.push({ role: "user", text, at: Date.now() });
    p.thinking = true;
    touch(p);
    void direct(p, lookup)
      .catch((e) => p.messages.push({ role: "agent", text: `I couldn't reach the director model: ${(e as Error).message.slice(0, 200)}`, at: Date.now() }))
      .finally(() => {
        p.thinking = false;
        touch(p);
      });
    return c.json(view(p));
  });

  // the user's own edits: model, quality, shape, sound, and a shot's length or prompts
  app.patch("/api/agent/:id/board", async (c) => {
    const p = need(c.req.param("id"));
    if (!p?.board) return c.json({ error: "no storyboard yet" }, 404);
    const b = (await c.req.json().catch(() => ({}))) as { model?: unknown; quality?: unknown; aspect?: unknown; audio?: unknown; imageModel?: unknown; shot?: { id?: unknown; frameAssetId?: unknown; endAssetId?: unknown; referenceIds?: unknown; refClipId?: unknown; videoMode?: unknown; seconds?: unknown; videoPrompt?: unknown; framePrompt?: unknown } };
    const board = p.board;
    if (rendering(p) || p.thinking) return c.json({error:"Wait for the current job to finish before editing the storyboard"}, 409);
    const originalVideoSettings = [board.model,board.quality,board.aspect,board.audio].join("|");
    if (typeof b.model === "string" && b.model in FRAME_MODELS) {
      board.model = b.model as FrameModel;
      const m = FRAME_MODELS[board.model];
      if (!m.qualities.includes(board.quality)) board.quality = m.qualities[0];
      for (const s of board.shots) s.seconds = snapSeconds(board.model, Math.min(m.max, Math.max(m.min, s.seconds)));
    }
    if (typeof b.quality === "string" && FRAME_MODELS[board.model].qualities.includes(b.quality)) board.quality = b.quality;
    if (typeof b.aspect === "string" && b.aspect in T2V_ASPECTS && b.aspect !== board.aspect) {
      board.aspect = b.aspect as T2vAspect;
      // a new shape needs new frames
      for (const s of board.shots) {
        if (!s.frameAssetId) s.frame = undefined;
        s.frameApproved = false;
        s.takeId = undefined;
      }
      if (p.stage !== "brief") p.stage = "board";
    }
    if (typeof b.audio === "boolean") board.audio = b.audio;
    if (originalVideoSettings !== [board.model,board.quality,board.aspect,board.audio].join("|")) {
      for (const shot of board.shots) shot.takeId = undefined;
      p.film = undefined;
      if (p.stage === "shots" || p.stage === "film") p.stage = "frames";
    }
    // the storyboard's settings are the project's workflow from now on
    p.settings = { ...p.settings, model: board.model, quality: board.quality, aspect: board.aspect, audio: board.audio };
    const s = board.shots.find((x) => x.id === b.shot?.id);
    if (typeof b.imageModel === "string") p.settings.imageModel = b.imageModel.slice(0,220);
    if (s && b.shot) {
      const patch = b.shot;
      const refs = patch.referenceIds;
      if (refs !== undefined && (!Array.isArray(refs) || refs.length > 9 || refs.some(id => typeof id !== "string" || !lookup(id)))) return c.json({error:"Select up to nine available references"}, 400);
      for (const id of [patch.frameAssetId, patch.endAssetId]) if (id && (typeof id !== "string" || !lookup(id))) return c.json({error:"Image not found in your library"},404);
      if (patch.refClipId && (typeof patch.refClipId !== "string" || !clips(patch.refClipId))) return c.json({error:"Reference clip not found"},404);
      if (patch.videoMode === "ref2va" || patch.videoMode === "fl2va") s.videoMode = patch.videoMode;
      if (Array.isArray(refs)) s.referenceIds = [...new Set(refs)] as string[];
      if (typeof patch.refClipId === "string") s.refClipId = patch.refClipId || undefined;
      if (typeof patch.endAssetId === "string") s.endAssetId = patch.endAssetId || undefined;
      if (typeof patch.frameAssetId === "string") {
        s.frameAssetId = patch.frameAssetId || undefined;
        s.frame = s.frameAssetId ? {status:"succeeded", url:lookup(s.frameAssetId)!.url} : undefined;
        s.frameApproved = false;
      }
      if (typeof b.shot.seconds === "number") s.seconds = snapSeconds(board.model, Math.min(FRAME_MODELS[board.model].max, Math.max(FRAME_MODELS[board.model].min, b.shot.seconds)));
      if (typeof b.shot.videoPrompt === "string") s.videoPrompt = b.shot.videoPrompt.slice(0, 1200);
      if (typeof patch.framePrompt === "string" && patch.framePrompt !== s.framePrompt) {
        s.framePrompt = patch.framePrompt.slice(0, 1200);
        if (!s.frameAssetId) s.frame = undefined;
        s.frameApproved = false;
      }
      s.takeId = undefined;
      p.film = undefined;
      if (p.stage === "film" || p.stage === "shots") p.stage = "frames";
    }
    touch(p);
    return c.json(view(p));
  });

  // approval 1: the storyboard -> draw the key frames (all missing ones, or the shots asked for)
  app.post("/api/agent/:id/frames", async (c) => {
    const p = need(c.req.param("id"));
    if (!p?.board) return c.json({ error: "no storyboard yet" }, 404);

    const b = (await c.req.json().catch(() => ({}))) as { shotIds?: unknown };
    const ids = Array.isArray(b.shotIds) ? b.shotIds.filter((x): x is string => typeof x === "string") : p.board.shots.filter((s) => s.videoMode !== "ref2va" && s.frame?.status !== "succeeded").map((s) => s.id);
    if (p.thinking || rendering(p)) return c.json({ error: "Wait for the current job to finish" }, 409);
    p.film = undefined;
    p.stage = "frames";
    void drawFrames(p, ids, lookup);
    return c.json(view(p));
  });

  app.post("/api/agent/:id/shots/:sid/approve", async (c) => {
    const p = need(c.req.param("id"));
    const s = p?.board?.shots.find((x) => x.id === c.req.param("sid"));
    if (!p || !s) return c.json({ error: "no such shot" }, 404);
    const b = (await c.req.json().catch(() => ({}))) as { approved?: unknown };
    s.frameApproved = b.approved !== false && s.frame?.status === "succeeded";
    touch(p);
    return c.json(view(p));
  });

  // approval 2: the frames -> film every shot (or the ones asked for again)
  app.post("/api/agent/:id/film", async (c) => {
    const p = need(c.req.param("id"));
    if (!p?.board) return c.json({ error: "no storyboard yet" }, 404);
    // Pika H3 Flex films on your own ComfyUI without a key; the partner models need one
    if (!hasKey() && !(isLocalH3(p.board.model) && currentBackend().target === "custom")) return c.json({ error: "Agent mode needs COMFY_API_KEY in app/.env" }, 400);
    const b = (await c.req.json().catch(() => ({}))) as { shotIds?: unknown };
    const missing = p.board.shots.filter((s) => s.videoMode !== "ref2va" && s.frame?.status !== "succeeded");
    if (missing.length) return c.json({ error: `Shot ${p.board.shots.indexOf(missing[0]) + 1} has no key frame yet` }, 400);
    const takes = new Map(listTakes().map((t) => [t.id, t]));
    const ids = Array.isArray(b.shotIds)
      ? b.shotIds.filter((x): x is string => typeof x === "string")
      // everything not already filmed or filming
      : p.board.shots.filter((s) => !s.queued && (!s.takeId || !takes.has(s.takeId) || takes.get(s.takeId)?.status === "failed")).map((s) => s.id);
    if (p.board.shots.some(s => s.videoMode === "ref2va" && !isLocalH3(p.board!.model))) return c.json({error:"Select a local H3 video model for reference shots"},400);
    if (p.thinking || rendering(p)) return c.json({error:"Wait for the current job to finish"},409);
    try { for (const s of p.board.shots) shotInputs(p,s,lookup,clips); }
    catch (e) { return c.json({error:(e as Error).message},400); }
    for (const s of p.board.shots) s.frameApproved = true;
    p.stage = "shots";
    filmShots(p, ids, lookup, clips);
    return c.json(view(p));
  });
}
