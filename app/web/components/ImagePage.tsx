import { useRef, useState } from "react";
import { T2V_ASPECTS, type CastCard, type T2vAspect } from "../../server/shared";
import { api } from "../api";
import { saveToPhotos } from "../save";
import { StudioImagePicker, useStudioImagePicker } from "./StudioImagePicker";

export function ImagePage(p: { images: CastCard[]; apiMode: boolean; say: (m: string) => void; onNewImage: (c: CastCard) => void; onMakeCharacter: () => void }) {
  const picker = useStudioImagePicker();
  const selected = picker.models.find(m => m.id === picker.model);
  const maxRefs = selected?.maxRefs ?? 0;
  const minRefs = selected?.minRefs ?? 0;
  const [assetType, setAssetType] = useState<"prop" | "character" | "location" | "keyframe">("keyframe");
  const [assetName, setAssetName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [refs, setRefs] = useState<string[]>([]);
  const [aspect, setAspect] = useState<T2vAspect>("9:16");
  const [busy, setBusy] = useState(0);
  const [uploading, setUploading] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const made = p.images.filter((i) => i.assetType || / \(image\)$/.test(i.prompt));

  const upload = async (f: File) => {
    setUploading(true);
    try {
      const card = await api.cast({ file: f, kind: "character", saved: true });
      p.onNewImage(card);
      setRefs((xs) => (xs.length >= maxRefs ? xs : [...xs, card.id]));
    } catch (e) {
      p.say((e as Error).message);
    } finally {
      setUploading(false);
    }
  };

  // several pictures can be on their way at once
  const go = async () => {
    if (uploading || !prompt.trim() || !selected || refs.length < minRefs || refs.length > maxRefs) return;
    setBusy((n) => n + 1);
    try {
      const card = await api.image({ prompt: prompt.trim(), model: picker.model, imageIds: refs, aspect, assetType, assetName: assetName.trim() });
      p.onNewImage(card);
    } catch (e) {
      p.say((e as Error).message);
    } finally {
      setBusy((n) => n - 1);
    }
  };

  return (
    <div className="vp studio-image-page">
      <aside className="vp-panel">
        <div className="vp-body">
          <StudioImagePicker picker={picker} />
          <div className="vp-chips">
            <label className="vp-chip">
              <span>Save as</span>
              <select value={assetType} onChange={e => setAssetType(e.target.value as typeof assetType)}>
                <option value="keyframe">Keyframe</option><option value="prop">Prop</option>
                <option value="character">Character</option><option value="location">Location</option>
              </select>
            </label>
            <label className="vp-chip">
              <span>Asset name</span>
              <input value={assetName} maxLength={100} placeholder="Optional" onChange={e => setAssetName(e.target.value)} />
            </label>
          </div>
          <label className="vp-field">
            <span className="vp-label">Prompt</span>
            <textarea rows={6} value={prompt} onChange={(e) => setPrompt(e.target.value)} onKeyDown={(e) => e.stopPropagation()} placeholder="What picture do you want? e.g. a rain-soaked neon alley at night, a woman in a yellow raincoat looking back, 35 mm film still" />
          </label>
          {(maxRefs > 0 || refs.length > 0) && <div className="vp-refs">
            <span className="vp-label">Reference pictures <small>{minRefs ? `(${minRefs} required, in order)` : `(optional, up to ${maxRefs})`}</small></span>
            <div className="vp-ref-row">
              <button className="vp-ref add" onClick={() => file.current?.click()} disabled={uploading || refs.length >= maxRefs} aria-label="Add a reference picture">{uploading ? "…" : "+"}</button>
              {p.images.map((img) => (
                <button key={img.id} className={`vp-ref ${refs.includes(img.id) ? "on" : ""}`} title={img.prompt} disabled={!refs.includes(img.id) && refs.length >= maxRefs} aria-pressed={refs.includes(img.id)} onClick={() => setRefs((xs) => (xs.includes(img.id) ? xs.filter((x) => x !== img.id) : xs.length >= maxRefs ? xs : [...xs, img.id]))}>
                  <img src={img.url} alt={img.prompt} />
                  {refs.includes(img.id) && <span>{refs.indexOf(img.id) + 1}</span>}
                </button>
              ))}
            </div>
            <input ref={file} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => { if (e.target.files?.[0]) void upload(e.target.files[0]); e.target.value = ""; }} />
          </div>}
          {refs.length > maxRefs && <small className="vp-warn">Remove references or choose a model that accepts {refs.length} pictures.</small>}
          <div className="vp-chips">
            <label className="vp-chip">
              <span>Shape</span>
              <select disabled={selected?.fixedSize} value={selected?.fixedSize ? "workflow" : aspect} onChange={(e) => setAspect(e.target.value as T2vAspect)}>
                {selected?.fixedSize && <option value="workflow">Workflow dimensions</option>}
                {(Object.keys(T2V_ASPECTS) as T2vAspect[]).map((a) => <option key={a} value={a}>{a}</option>)}
              </select>
            </label>
          </div>
        </div>
        <div className="vp-foot">
          <button className="vp-go" disabled={uploading || !prompt.trim() || !selected || refs.length < minRefs || refs.length > maxRefs} onClick={go}>{busy ? `Making ${busy > 1 ? `${busy} pictures` : "the picture"}…` : "Create image"}</button>
        </div>
      </aside>

      <section className="vp-main">
        <div className="vp-main-tabs"><button className="on">Your images</button></div>
        {!made.length && !busy ? (
          <div className="vp-empty">Nothing yet. Pictures you create land here and in your library.</div>
        ) : (
          <div className="vp-grid">
            {Array.from({ length: busy }, (_, i) => (
              <div key={`wait-${i}`} className="vp-take">
                <div className="vp-wait" style={{ aspectRatio: String(T2V_ASPECTS[aspect]) }}><span>Drawing…</span></div>
              </div>
            ))}
            {made.map((img) => (
              <div key={img.id} className="vp-take">
                <img className="ip-img" src={img.url} alt={img.prompt} />
                <div className="vp-take-meta">
                  <small title={img.prompt}>{img.prompt.replace(/ \(image\)$/, "")}</small>
                  <span className="vp-actions">
                    <a className="btn small" href={img.url} download={`mogfield-image-${img.id}.png`} {...saveToPhotos(img.url, `mogfield-image-${img.id}.png`)}>Save</a>
                    <button className="small" disabled={!maxRefs || refs.includes(img.id) || refs.length >= maxRefs} onClick={() => setRefs((xs) => (xs.includes(img.id) || xs.length >= maxRefs ? xs : [...xs, img.id]))} title="Use this picture as a reference for the next one">Use as reference</button>
                    <button className="small" onClick={p.onMakeCharacter} title="Open Create Character: pick this picture under “Or start from one of yours”">Make character</button>
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
