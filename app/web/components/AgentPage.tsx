import { useCallback, useEffect, useRef, useState } from "react";
import { FRAME_MODELS, T2V_ASPECTS, isLocalH3, agentFrameRefs, supportsReferenceCount, type AgentSettings, type AgentStage, type CastCard, type Clip, type FrameModel, type T2vAspect } from "../../server/shared";
import { api, type AgentShotView, type AgentSummary, type AgentView, type BackendStatus, type StudioImageModel, type DirectorProvider, type DirectorStatus } from "../api";
import { saveToPhotos } from "../save";

const STAGES: { id: AgentStage; label: string }[] = [
  { id: "brief", label: "Brief" },
  { id: "board", label: "Storyboard" },
  { id: "frames", label: "Key frames" },
  { id: "shots", label: "Filming" },
  { id: "film", label: "Film" },
];

const STARTERS = [
  "A 20 s moody perfume ad: a woman walks through a rainy neon street at night",
  "Trailer for a cosy fantasy film about a fox who runs a tiny bakery",
  "My character in a 15 s action teaser: rooftop chase at golden hour, handheld",
];

const usd = (n: number) => `$${n < 1 ? n.toFixed(2) : n.toFixed(2)}`;
const KEY = "mogfield.agent.project";
const H3_MODELS = (Object.keys(FRAME_MODELS) as FrameModel[]).filter(isLocalH3);

/** Agent mode (experimental): talk to a director, approve the storyboard, the frames and the shots. */
export function AgentPage(p: { images: CastCard[]; clips?: Clip[]; models: { id: string; available: boolean }[]; say: (m: string) => void }) {
  const [list, setList] = useState<AgentSummary[]>([]);
  const [id, setId] = useState<string | null>(() => {
    try {
      // a link can open one project (?page=agent&project=…)
      return new URLSearchParams(location.search).get("project") ?? localStorage.getItem(KEY);
    } catch {
      return null;
    }
  });
  const [proj, setProj] = useState<AgentView | null>(null);
  const [text, setText] = useState("");
  const [cast, setCast] = useState<string[]>([]);
  const [imageModels, setImageModels] = useState<StudioImageModel[]>([]);
  useEffect(() => {
    const abort = new AbortController();
    void api.studioImageModels(abort.signal).then(d => setImageModels(d.models)).catch(() => {});
    return () => abort.abort();
  }, [p.models]);
  const [castOpen, setCastOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const log = useRef<HTMLDivElement>(null);
  const upload = useRef<HTMLInputElement>(null);
  // a new project: its name and workflow, before the first message
  const [backend, setBackend] = useState<BackendStatus | null>(null);
  useEffect(() => {
    let live = true;
    void api.backend().then(b => { if (live) setBackend(b); }).catch(() => {});
    return () => { live = false; };
  }, [p.models]);
  const canShoot = (model: FrameModel, mode: "fl2va" | "ref2va") => {
    if (!isLocalH3(model) || !backend) return true;
    if (!backend.connected || backend.target !== "custom") return false;
    const id = model === "native-h3" ? model : `${model}-${mode}`;
    return backend.features.some(f => f.id === id && f.ok);
  };
  const fresh = (): AgentSettings => backend?.target === "cloud"
    ? {model:"seedance-2-0", quality:"720p", aspect:"9:16", audio:true}
    : {model:"native-h3", quality:"480p", aspect:"9:16", audio:true};
  const [draft, setDraft] = useState<{ title: string } & AgentSettings>(() => ({ title: "", ...fresh() }));
  const [renaming, setRenaming] = useState<string | null>(null);
  useEffect(() => {
    if (backend?.target === "cloud") setDraft(d => isLocalH3(d.model) ? {...d, model:"seedance-2-0", quality:"720p"} : d);
  }, [backend?.target]);
  const activeProject = useRef(id);
  const version = useRef(0);
  const apply = useCallback((project: AgentView) => {
    if (activeProject.current !== project.id) return;
    version.current++;
    setProj(project);
  }, []);

  const open = useCallback((x: string | null) => {
    activeProject.current = x;
    version.current++;
    setProj(null);
    setRenaming(null);
    setId(x);
    // nothing carries over from another project: its cast stays with it
    if (!x) {
      setCast([]);
      setText("");
    }
    try {
      if (x) localStorage.setItem(KEY, x);
      else localStorage.removeItem(KEY);
    } catch {
      /* private mode */
    }
  }, []);

  useEffect(() => {
    void api.agentList().then(setList).catch(() => {});
  }, [proj?.title, proj?.stage]);

  useEffect(() => {
    if (!id) return;
    let live = true;
    const at = version.current;
    void api.agentGet(id).then(x => {
      if (!live || at !== version.current) return;
      apply(x);
      setCast(x.castIds);
    }).catch(() => { if (live && at === version.current) open(null); });
    return () => { live = false; };
  }, [id, open, apply]);

  // keep the project fresh while something is working on it
  const working =
    !!proj &&
    (!!proj.thinking ||
      proj.film?.status === "running" ||
      !!proj.board?.shots.some((s) => s.frame?.status === "running" || s.take?.status === "running" || s.take?.status === "queued") ||
      (proj.stage === "shots" && !proj.film));
  useEffect(() => {
    if (!working || !id || busy) return;
    let live = true;
    let pending = false;
    const t = setInterval(async () => {
      if (pending) return;
      const at = version.current;
      pending = true;
      try {
        const project = await api.agentGet(id);
        if (live && at === version.current) apply(project);
      } catch { /* Retry on the next poll. */ }
      finally { pending = false; }
    }, 2500);
    return () => { live = false; clearInterval(t); };
  }, [working, busy, id, apply]);

  useEffect(() => {
    log.current?.scrollTo({ top: log.current.scrollHeight, behavior: "smooth" });
  }, [proj?.messages.length, proj?.thinking]);

  const act = async (fn: () => Promise<AgentView>) => {
    setBusy(true);
    try {
      apply(await fn());
    } catch (e) {
      p.say((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  /** The project's cast, saved with it as soon as it changes. */
  const setProjectCast = async (next: string[]) => {
    setCast(next);
    if (proj) await api.agentUpdate(proj.id, { castIds: next }).then(apply).catch((e: Error) => p.say(e.message));
  };
  const addPicture = async (f: File) => {
    try {
      // uploaded into this project only: it does not land in the shared library
      const card = await api.cast({ file: f, kind: "character", saved: false });
      await setProjectCast([...cast, card.id].slice(0, 12));
      if (!proj) setExtra((xs) => [...xs, { id: card.id, url: card.url, prompt: card.prompt }]);
    } catch (e) {
      p.say((e as Error).message);
    }
  };
  // pictures uploaded into a project that is not created yet
  const [extra, setExtra] = useState<{ id: string; url: string; prompt: string }[]>([]);
  const castCards = [...(proj?.cast ?? []), ...extra.filter((x) => !proj?.cast.some((c) => c.id === x.id)), ...p.images.map((i) => ({ id: i.id, url: i.url, prompt: i.prompt }))];
  const picture = (cid: string) => castCards.find((x) => x.id === cid);

  const create = async () => {
    setBusy(true);
    try {
      const pr = await api.agentNew({ ...draft, title: draft.title.trim() || undefined, castIds: cast });
      open(pr.id);
      apply(pr);
      setExtra([]);
      setDraft({ title: "", ...fresh() });
      return pr;
    } catch (e) {
      p.say((e as Error).message);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!proj || !confirm(`Delete the project “${proj.title}”? Its storyboard, frames and chat are removed; finished takes stay in History.`)) return;
    await api.agentDelete(proj.id).catch(() => {});
    open(null);
    void api.agentList().then(setList).catch(() => {});
  };

  const rename = async () => {
    const title = renaming?.trim();
    setRenaming(null);
    if (proj && title && title !== proj.title) await act(() => api.agentUpdate(proj.id, { title }));
  };

  const send = async (say = text) => {
    const msg = say.trim();
    if (!msg || busy || proj?.thinking) return;
    setBusy(true);
    try {
      const pr = proj ?? (await api.agentNew({ ...draft, title: draft.title.trim() || undefined, castIds: cast }));
      if (!proj) {
        open(pr.id);
        apply(pr);
        setExtra([]);
        setDraft({title:"", ...fresh()});
      }
      apply(await api.agentSay(pr.id, msg, cast));
      setText("");
    } catch (e) {
      p.say((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const b = proj?.board;
  const shots = b?.shots ?? [];
  const drawn = shots.filter((s) => s.videoMode === "ref2va" || s.frame?.status === "succeeded").length;
  const drawing = shots.some((s) => s.frame?.status === "running");
  const filmed = shots.filter((s) => s.take?.status === "succeeded").length;
  const stageAt = STAGES.findIndex((s) => s.id === (proj?.stage ?? "brief"));
  const pics = p.images.slice(0, 24).filter((i) => !cast.includes(i.id));
  const settings: AgentSettings = proj?.settings ?? draft;
  const pendingRefs = b ? shots.filter(s => s.videoMode !== "ref2va" && s.frame?.status !== "succeeded").map(s => agentFrameRefs(b, s).length) : [];
  const fitsShots = (m: StudioImageModel) => m.available && pendingRefs.every(n => supportsReferenceCount(m, n));
  const selectedImage = imageModels.find(m => m.id === settings.imageModel);
  const canDraw = !pendingRefs.length || (settings.imageModel
    ? Boolean(selectedImage && fitsShots(selectedImage))
    : pendingRefs.every(n => imageModels.some(m => m.id.startsWith("local:") && m.available && supportsReferenceCount(m, n))));
  const needsAdapter = shots.some(shot => !canShoot(settings.model, shot.videoMode ?? "fl2va"));
  const setSettings = (patch: Partial<AgentSettings>) => {
    const model = patch.model ?? settings.model;
    const qs = FRAME_MODELS[model].qualities;
    const next = { ...settings, ...patch, quality: qs.includes(patch.quality ?? settings.quality) ? (patch.quality ?? settings.quality) : qs[0] };
    if (!proj) setDraft((d) => ({ ...d, ...next }));
    // with a storyboard the board's own settings are the project's workflow
    else if (proj.board) void act(() => api.agentBoard(proj.id, patch));
    else void act(() => api.agentUpdate(proj.id, { settings: next }));
  };

  return (
    <div className="vp ag">
      <aside className="vp-panel ag-chat">
        <div className="ag-head">
          {renaming !== null ? (
            <input className="ag-rename" autoFocus value={renaming} maxLength={80} aria-label="Project name" onChange={(e) => setRenaming(e.target.value)} onBlur={() => void rename()} onKeyDown={(e) => { if (e.key === "Enter") void rename(); if (e.key === "Escape") setRenaming(null); }} />
          ) : (
            <select value={id ?? ""} disabled={busy} onChange={(e) => open(e.target.value || null)} aria-label="Project">
              <option value="">＋ New project</option>
              {list.map((x) => (
                <option key={x.id} value={x.id}>{x.title}{x.cast ? ` · ${x.cast} cast` : ""}</option>
              ))}
            </select>
          )}
          {proj && renaming === null && (
            <>
              <button className="ag-icon" title="Rename project" aria-label="Rename project" onClick={() => setRenaming(proj.title)}>✎</button>
              {proj.board && <a className="ag-icon" title="Download this project's ComfyUI workflow" aria-label="Download workflow" href={`/api/agent/${proj.id}/workflow`} download>⤓</a>}
              <button className="ag-icon" title="Delete project" aria-label="Delete project" onClick={() => void remove()}>🗑</button>
            </>
          )}
          <span className="ag-badge" title="Agent mode is new: expect rough edges">Experimental</span>
        </div>

        <DirectorPicker say={p.say} />

        {!proj && (
          <div className="ag-new">
            <b>New project</b>
            <small>Each project keeps its own workflow, characters, storyboard and chat.</small>
            <div className="ag-new-row">
              <input value={draft.title} maxLength={80} onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))} onKeyDown={(e) => e.key === "Enter" && void create()} placeholder="Project name" aria-label="Project name" />
              <button disabled={busy} onClick={() => void create()}>Create</button>
            </div>
          </div>
        )}
        <div className="ag-settings ag-project-settings" aria-label="Project workflow">
          <label>
            <span>Video model</span>
            <select value={settings.model} onChange={(e) => setSettings({ model: e.target.value as FrameModel })}>
              {Array.from(new Set([...(backend?.target === "cloud" ? (Object.keys(FRAME_MODELS) as FrameModel[]).filter(m => !isLocalH3(m)) : H3_MODELS), settings.model])).map(m => {
                const fl = canShoot(m, "fl2va"), ref = canShoot(m, "ref2va");
                const detail = !fl && !ref ? " · unavailable" : !fl ? " · Ref2VA only" : !ref ? " · FL2VA only" : "";
                return <option key={m} value={m} disabled={!fl && !ref}>{FRAME_MODELS[m].label}{detail}</option>;
              })}
            </select>
          </label>
          <label>
            <span>Keyframe model</span>
            <select value={settings.imageModel ?? ""} onChange={e => setSettings({imageModel:e.target.value})}>
              <option value="">Auto (local)</option>
              {imageModels.map(m => <option key={m.id} value={m.id} disabled={!fitsShots(m)}>{m.label}{!m.available ? " · unavailable" : !fitsShots(m) ? " · incompatible shot references" : ""}</option>)}
            </select>
          </label>
          {!canDraw && <small className="vp-warn">Choose a keyframe model that supports the reference count of every shot to be drawn, or select opening frames from your library.</small>}
          {settings.imageModel && !settings.imageModel.startsWith("local:") && <small className="vp-hint">Drawing sends shot prompts and selected reference images to {imageModels.find(m => m.id === settings.imageModel)?.label ?? settings.imageModel}.</small>}
          <label>
            <span>Quality</span>
            <select value={settings.quality} onChange={(e) => setSettings({ quality: e.target.value })}>
              {FRAME_MODELS[settings.model].qualities.map((q) => (
                <option key={q} value={q}>{q}</option>
              ))}
            </select>
          </label>
          <label>
            <span>Shape</span>
            <select value={settings.aspect} onChange={(e) => setSettings({ aspect: e.target.value as T2vAspect })}>
              {(Object.keys(T2V_ASPECTS) as T2vAspect[]).map((a) => (
                <option key={a} value={a}>{a}</option>
              ))}
            </select>
          </label>
          <button className={`vp-audio ${settings.audio ? "on" : ""}`} onClick={() => setSettings({ audio: !settings.audio })}>Sound {settings.audio ? "on" : "off"}</button>
        </div>

        <div className="vp-body ag-log" ref={log}>
          {!proj?.messages.length && (
            <div className="vp-hero ag-hero">
              <b>Direct a film by talking</b>
              <span>Say what you want to make. The director answers in film language, writes a storyboard and asks you to approve it, then the key frames, then the filming. Hosted Director requests are billed by your provider.</span>
              <div className="ag-starters">
                {STARTERS.map((s) => (
                  <button key={s} onClick={() => setText(s)}>{s}</button>
                ))}
              </div>
            </div>
          )}
          {proj?.messages.map((m, i) => (
            <div key={i} className={`ag-msg ${m.role}`}>
              <p>{m.text}</p>
              {!!m.questions?.length && (
                <div className="ag-qs">
                  {m.questions.map((q) => (
                    <button key={q} onClick={() => setText((t) => (t ? `${t}\n` : "") + `${q} `)}>{q}</button>
                  ))}
                  <button className="ag-you-decide" onClick={() => void send("You decide, go with your best idea.")}>You decide</button>
                </div>
              )}
            </div>
          ))}
          {proj?.thinking && (
            <div className="ag-msg agent ag-typing" aria-live="polite"><p><i /><i /><i /> The director is thinking</p></div>
          )}
        </div>

        <div className="vp-foot ag-compose">
          <div className="ag-cast">
            <button className={`ag-cast-toggle ${castOpen ? "on" : ""}`} onClick={() => setCastOpen((x) => !x)}>
              {proj ? "Project cast" : "Cast"}{cast.length ? ` · ${cast.length}` : ""}
            </button>
            {cast.map((c, i) => {
              const img = picture(c);
              return img ? <img key={c} src={img.url} alt={img.prompt} title={`${i + 1}. ${img.prompt}`} /> : null;
            })}
          </div>
          {castOpen && (
            <div className="ag-cast-pick">
              {/* this project's characters first: tap to take one out of the project */}
              {cast.map((cid, i) => {
                const img = picture(cid);
                return img ? (
                  <button key={cid} className="on" aria-pressed title={`${img.prompt} · tap to remove from this project`} onClick={() => void setProjectCast(cast.filter((x) => x !== cid))}>
                    <img src={img.url} alt={img.prompt} />
                    <span>{i + 1}</span>
                  </button>
                ) : null;
              })}
              <button className="ag-cast-add" onClick={() => upload.current?.click()} disabled={cast.length >= 12} title="Upload a character into this project only">＋</button>
              <input ref={upload} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void addPicture(f); e.target.value = ""; }} />
              {pics.length > 0 && <small className="vp-hint ag-cast-sep">From your library</small>}
              {pics.map((img) => (
                <button key={img.id} title={img.prompt} disabled={cast.length >= 12} onClick={() => void setProjectCast([...cast, img.id])}>
                  <img src={img.url} alt={img.prompt} />
                </button>
              ))}
            </div>
          )}
          <div className="ag-input">
            <textarea
              rows={2}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
              placeholder={b ? "Ask for changes: “make shot 2 a low-angle close-up”" : "What do you want to make?"}
            />
            <button className="ag-send" disabled={busy || !!proj?.thinking || !text.trim()} onClick={() => void send()} aria-label="Send">
              <svg viewBox="0 0 24 24" aria-hidden><path d="M12 19V5M5 12l7-7 7 7" /></svg>
            </button>
          </div>
        </div>
      </aside>

      <section className="vp-main ag-main">
        <ol className="ag-steps" aria-label="Progress">
          {STAGES.map((s, i) => (
            <li key={s.id} className={i < stageAt ? "done" : i === stageAt ? "on" : ""}>{s.label}</li>
          ))}
        </ol>

        {!b ? (
          <div className="ag-empty">
            <b>No storyboard yet</b>
            <span>Your storyboard shows up here: every shot with its size, angle, lens, movement and light.</span>
          </div>
        ) : (
          <div className="ag-board">
            {proj?.film?.status === "succeeded" && proj.film.url && (
              <div className="ag-film">
                <video src={proj.film.url} controls playsInline preload="metadata" />
                <a className="btn" href={proj.film.url} download={`mogfield-${b.title}.mp4`} {...saveToPhotos(proj.film.url, `mogfield-${b.title}.mp4`)}>Download film</a>
              </div>
            )}
            <header className="ag-title">
              <h2>{b.title}</h2>
              {b.logline && <p>{b.logline}</p>}
              {b.style && <small>Look: {b.style}</small>}
            </header>
            <div className="ag-settings">
              <span className="ag-total">{FRAME_MODELS[b.model].label} · {b.quality} · {b.aspect} · {shots.length} shots · {shots.reduce((t, s) => t + s.seconds, 0)} s</span>
            </div>

            <div className={`ag-shots r${b.aspect.replace(":", "x")}`}>
              {shots.map((s, i) => (
                <ShotCard key={s.id} n={i + 1} shot={s} aspect={T2V_ASPECTS[b.aspect]} busy={busy}
                  assets={Array.from(new Map(castCards.map(x => [x.id,x])).values())} clips={p.clips ?? []}
                  canFl={canShoot(b.model,"fl2va")} canRef={canShoot(b.model,"ref2va")}
                  onInputs={patch => void act(() => api.agentBoard(proj!.id,{shot:{ id:s.id,...patch }}))}
                  onRedraw={() => void act(() => api.agentFrames(proj!.id, [s.id]))}
                  onApprove={(v) => void act(() => api.agentApprove(proj!.id, s.id, v))}
                  onRetake={() => void act(() => api.agentFilm(proj!.id, [s.id]))}
                  onSeconds={(v) => void act(() => api.agentBoard(proj!.id, { shot: { id: s.id, seconds: v } }))}
                />
              ))}
            </div>
          </div>
        )}

        {b && (
          <div className="ag-gate">
            {proj!.stage === "board" && (
              <>
                <span>Review the storyboard and shot inputs before filming.</span>
                <button className="vp-go" disabled={busy || drawing || !canDraw} onClick={() => void act(() => api.agentFrames(proj!.id))}>
                  {drawn === shots.length ? "Use these frames" : `Approve storyboard · draw ${shots.length - drawn} frame${shots.length - drawn === 1 ? "" : "s"}`}
                </button>
              </>
            )}
            {proj!.stage === "frames" && (
              <>
                <span>{drawing ? `Drawing frames… ${drawn}/${shots.length}` : drawn < shots.length ? `${shots.length - drawn} shot${shots.length - drawn === 1 ? " still needs" : "s still need"} a key frame.` : "Review the frames and reference selections, then film your shots."}</span>
                {drawn < shots.length && !drawing ? (
                  <button className="vp-go" disabled={busy || !canDraw} onClick={() => void act(() => api.agentFrames(proj!.id))}>
                    {`Draw ${shots.length - drawn} more frame${shots.length - drawn === 1 ? "" : "s"}`}
                  </button>
                ) : (<>
                  {needsAdapter && <span>Choose an available shooting mode in each shot’s inputs, or change the video model.</span>}
                  <button className="vp-go" disabled={busy || drawing || needsAdapter} onClick={() => void act(() => api.agentFilm(proj!.id))}>
                    {`Approve frames · film ${shots.length} shots · ~${usd(proj!.quote.shots)}`}
                  </button>
                </>)}
              </>
            )}
            {proj!.stage === "shots" && (
              <span>{proj!.film?.status === "running" ? "Cutting the film together…" : proj!.film?.status === "failed" ? `Cutting failed: ${proj!.film.error}` : `Filming… ${filmed}/${shots.length} shots done. You can retake any shot.`}</span>
            )}
            {proj!.stage === "film" && <span>Your film is ready. Ask the director for changes, retake a shot, or start a new film.</span>}
          </div>
        )}
      </section>
    </div>
  );
}

function DirectorPicker({say}: { say: (m: string) => void }) {
  const [status, setStatus] = useState<DirectorStatus | null>(null);
  const [provider, setProvider] = useState<DirectorProvider>("local");
  const [model, setModel] = useState("");
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const load = useCallback(async () => {
    const st = await api.directorGet();
    setStatus(st);
    setProvider(st.choice.provider);
    setModel(st.choice.model);
  }, []);
  useEffect(() => { void load().catch(e => say(e.message)); }, [load]);
  if (!status) return null;
  const save = async () => {
    setSaving(true);
    try { await api.directorSet(provider, model.trim()); await load(); setOpen(false); }
    catch (e) { say((e as Error).message); }
    finally {setSaving(false);}
  };
  return <div className="ag-director">
    <button className="ag-director-head" onClick={() => setOpen(!open)} aria-expanded={open}>
      <i className={status.available[status.choice.provider] ? "ok" : "warn"} aria-hidden />
      <span>Director <b>{status.label}</b></span>
    </button>
    {open && <div className="ag-director-body">
      <label>Provider <select value={provider} onChange={e => {
        const next = e.target.value as DirectorProvider;
        setProvider(next); setModel(next === status.choice.provider ? status.choice.model : status.defaults[next]);
      }}>
        <option value="local">Local model</option><option value="openai">OpenAI</option><option value="grok">Grok (xAI)</option>
      </select></label>
      <label>Model <input value={model} onChange={e => setModel(e.target.value)} list="director-models" /></label>
      <datalist id="director-models">
        {(provider === "local" ? status.installed : [status.defaults[provider]]).map(m => <option key={m} value={m} />)}
      </datalist>
      {provider !== "local" && <small>Story text and asset descriptions are sent to {provider === "openai" ? "OpenAI" : "xAI"} when you send a message.</small>}
      {!status.available[provider] && <small className="vp-warn">{provider === "local" ? `Local server unavailable at ${status.localUrl}` : `Set ${provider === "openai" ? "OPENAI_API_KEY" : "XAI_API_KEY"} on the server.`}</small>}
      <button className="btn small" disabled={saving || !model.trim()} onClick={() => void save()}>Save Director</button>
    </div>}
  </div>;
}

function ShotCard(p: { n: number; canFl: boolean; canRef: boolean; shot: AgentShotView; assets: {id:string;prompt:string;url:string}[]; clips: Clip[]; onInputs: (patch:Record<string,unknown>) => void; aspect: number; busy: boolean; onRedraw: () => void; onApprove: (v: boolean) => void; onRetake: () => void; onSeconds: (v: number) => void }) {
  const s = p.shot;
  const [more, setMore] = useState(false);
  const take = s.take;
  return (
    <article className={`ag-shot ${s.frameApproved ? "ok" : ""}`}>
      <div className="ag-frame" style={{ aspectRatio: String(p.aspect) }}>
        {take?.status === "succeeded" && take.url ? (
          <video src={take.url} poster={s.frame?.url} controls playsInline preload="none" />
        ) : s.frame?.url ? (
          <img src={s.frame.url} alt={s.title} />
        ) : (
          <span className="ag-frame-empty">{s.frame?.status === "running" ? "Drawing…" : s.frame?.status === "failed" ? "Frame failed" : `Shot ${p.n}`}</span>
        )}
        {s.frame?.status === "running" && <i className="ag-spin" aria-hidden />}
        {take && take.status !== "succeeded" && (
          <span className={`ag-take ${take.status}`}>{take.status === "failed" ? "Take failed" : `${Math.round(take.progress * 100)}% · ${take.message}`}</span>
        )}
        <b className="ag-n">{p.n}</b>
      </div>
      <div className="ag-shot-body">
        <div className="ag-shot-top">
          <b>{s.title}</b>
          <select value={s.seconds} onChange={(e) => p.onSeconds(Number(e.target.value))} aria-label="Length" disabled={p.busy}>
            {Array.from({ length: 30 }, (_, i) => i + 1).map((x) => (
              <option key={x} value={x}>{x}s</option>
            ))}
          </select>
        </div>
        <div className="ag-tags">
          {[s.size, s.angle, s.movement, s.lens].filter(Boolean).map((t) => (
            <span key={t}>{t}</span>
          ))}
        </div>
        <p>{s.action}</p>
        {s.lighting && <small>Light: {s.lighting}</small>}
        {s.sound && <small>Sound: {s.sound}</small>}
        {s.frame?.error && <small className="vp-warn">{s.frame.error}</small>}
        {take?.error && <small className="vp-warn">{take.error}</small>}
        <details>
          <summary>Shot inputs</summary>
          <fieldset disabled={p.busy || s.frame?.status === "running" || take?.status === "running" || take?.status === "queued"}>
            <label>Mode <select value={s.videoMode ?? "fl2va"} onChange={e=>p.onInputs({videoMode:e.target.value})}>
              <option value="fl2va" disabled={!p.canFl}>FL2VA · endpoint frames{p.canFl ? "" : " · unavailable"}</option>
              <option value="ref2va" disabled={!p.canRef}>Ref2VA · references{p.canRef ? "" : " · unavailable"}</option>
            </select></label>
            {(s.videoMode ?? "fl2va") === "fl2va" ? <>
              <label>Opening frame <select value={s.frameAssetId ?? ""} onChange={e=>p.onInputs({frameAssetId:e.target.value})}>
                <option value="">Generate keyframe</option>
                {p.assets.map(a=><option value={a.id} key={a.id}>{a.prompt || a.id}</option>)}
              </select></label>
              <label>Closing frame <select value={s.endAssetId ?? ""} onChange={e=>p.onInputs({endAssetId:e.target.value})}>
                <option value="">Optional</option>
                {p.assets.map(a=><option value={a.id} key={a.id}>{a.prompt || a.id}</option>)}
              </select></label>
            </> : <>
              <span>Reference images</span>
              <div className="ag-cast-pick">
                {p.assets.map(a=>{
                  const ids=s.referenceIds ?? s.cast;
                  const selected=ids.includes(a.id);
                  return <button key={a.id} type="button" className={selected?"on":""} aria-pressed={selected} title={a.prompt || a.id}
                    disabled={!selected && ids.length >= 9} onClick={()=>p.onInputs({referenceIds:selected ? ids.filter(id=>id!==a.id) : [...ids,a.id]})}>
                    <img src={a.url} alt={a.prompt || "Reference"} />{selected && <span>{ids.indexOf(a.id)+1}</span>}
                  </button>;
                })}
              </div>
              <label>Reference clip <select value={s.refClipId ?? ""} onChange={e=>p.onInputs({refClipId:e.target.value})}>
                <option value="">Optional</option>
                {p.clips.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}
              </select></label>
            </>}
          </fieldset>
        </details>
        <button className="ag-more" onClick={() => setMore((x) => !x)}>{more ? "Hide prompts" : "Prompts"}</button>
        {more && (
          <div className="ag-prompts">
            <small><b>Frame</b> {s.framePrompt}</small>
            <small><b>Video</b> {s.videoPrompt}</small>
          </div>
        )}
        <div className="ag-shot-actions">
          {s.frame?.status === "succeeded" && !s.takeId && (
            <button className={s.frameApproved ? "on" : ""} onClick={() => p.onApprove(!s.frameApproved)} disabled={p.busy}>{s.frameApproved ? "✓ Approved" : "Approve"}</button>
          )}
          {s.frame && s.frame.status !== "running" && !s.takeId && <button onClick={p.onRedraw} disabled={p.busy}>Redraw</button>}
          {take && take.status !== "running" && take.status !== "queued" && <button onClick={p.onRetake} disabled={p.busy}>Retake</button>}
        </div>
      </div>
    </article>
  );
}
