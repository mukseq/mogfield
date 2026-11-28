import { useEffect, useState } from "react";
import { api, type StudioImageModel } from "../api";
import "./StudioImagePicker.css";

const storageKey = (editing: boolean) => "mogfield.studioImageModel." + (editing ? "edit" : "create");

function preferredModel(models: StudioImageModel[], editing: boolean) {
  let previous: string | null = null;
  try { previous = localStorage.getItem(storageKey(editing)); } catch { /* Storage can be disabled in private sessions. */ }
  const preferred = editing ? /qwen_image_2\.1/i : /krea2_turbo_int8/i;
  return models.find(m => m.id === previous)?.id
    ?? models.find(m => m.id.startsWith("local:") && preferred.test(m.id))?.id
    ?? models.find(m => m.id.startsWith("local:"))?.id
    ?? "";
}

export function useStudioImagePicker(minRefs = 0) {
  const [catalog, setCatalog] = useState<StudioImageModel[]>([]);
  const [choice, setChoice] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    api.studioImageModels(controller.signal).then(data => {
      if (controller.signal.aborted) return;
      setCatalog(data.models);
      setError(data.localError ?? "");
    }).catch((e: Error) => {
      if (!controller.signal.aborted) { setCatalog([]); setError(e.message); }
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [revision]);
  const models = catalog.filter(m => m.maxRefs >= minRefs && (minRefs === 0 || (m.minRefs ?? 0) <= minRefs));
  const enabled = models.filter(m => m.available);
  const model = enabled.some(m => m.id === choice) ? choice : preferredModel(enabled, minRefs > 0);
  const setModel = (id: string) => {
    if (!enabled.some(m => m.id === id)) return;
    setChoice(id);
    try { localStorage.setItem(storageKey(minRefs > 0), id); } catch { /* The in-memory selection still works. */ }
  };
  return { model, setModel, models, loading, error, refresh: () => refresh(n => n + 1) };
}

export function StudioImagePicker({ picker }: { picker: ReturnType<typeof useStudioImagePicker> }) {
  const selected = picker.models.find(m => m.id === picker.model);
  return (
    <div className="vp-model studio-image-picker">
      <label className="vp-chip">
        <span>Image model</span>
        <select aria-label="Image model" disabled={picker.loading} value={picker.model} onChange={e => picker.setModel(e.target.value)}>
          {!picker.model && <option value="">{picker.loading ? "Reading models…" : "Select an available model"}</option>}
          {picker.models.map(m => <option key={m.id} value={m.id} disabled={!m.available}>{m.id.startsWith("local:") ? "Local · " : ""}{m.label}{!m.available && m.credential ? " · configure " + m.credential : m.reason ? " · " + m.reason : ""}</option>)}
        </select>
      </label>
      {selected && !selected.id.startsWith("local:") &&
        <small className="vp-warn">{selected.label} receives your prompt and any selected pictures when you generate. Provider billing applies.</small>}
      {!picker.loading && (picker.error || !picker.models.some(m => m.available)) && <small className="vp-warn">
        {picker.error || "No configured model supports these inputs."} <button type="button" onClick={picker.refresh}>Check again</button>
      </small>}
    </div>
  );
}
