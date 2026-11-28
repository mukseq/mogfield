import { useEffect, useState } from "react";
import { api, type BackendStatus } from "../api";

/** Pick where workflows run (Comfy Cloud or your own ComfyUI) and see which
 *  features that target can run, with the nodes and model files it lacks. */
export function BackendSheet(p: { initial?: "cloud" | "custom"; onClose: () => void; onChanged: () => void }) {
  const [status, setStatus] = useState<BackendStatus | null>(null);
  const [active, setActive] = useState<BackendStatus | null>(null);
  const [target, setTarget] = useState<"cloud" | "custom">(p.initial ?? "cloud");
  const [url, setUrl] = useState("");
  const [downloadChoice, setDownloadChoice] = useState("");
  const [busy, setBusy] = useState<"check" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void api
      .backend()
      .then((s) => {
        setActive(s);
        setStatus(s);
        if (!p.initial) setTarget(s.target);
        setUrl(s.url ?? "");
      })
      .catch((e: Error) => setError(e.message));
  }, []);

  const run = async (save: boolean) => {
    setBusy(save ? "save" : "check");
    setError(null);
    try {
      const s = await api.setBackend({ target, url: target === "custom" ? url : undefined, test: !save });
      setStatus(s);
      if (save) { setActive(s); p.onChanged(); }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const unsaved = !!active && (active.target !== target || (target === "custom" && (active.url ?? "") !== url.trim().replace(/\/+$/, "")));

  const missing = status?.features.filter(f => f.missingFiles.length || f.optionalFiles.length) ?? [];
  const selectedFeature = missing.find(f => f.id === downloadChoice)?.id || (downloadChoice === "all" ? "all" : missing.find(f => f.id === "pika-h3-ref2va")?.id || missing[0]?.id);

  return (
    <div className="sheet-backdrop" onClick={p.onClose}>
      <div className="be-sheet" role="dialog" aria-label="Backend" onClick={(e) => e.stopPropagation()}>
        <header className="be-head">
          <div>
            <h2>Where it runs</h2>
            <p>LOCAL connects Mogfield to your ComfyUI for image and H3 generation. Hosted image providers and the Director use the credentials for the selected provider.</p>
          </div>
          <button className="ghost" onClick={p.onClose} aria-label="Close">×</button>
        </header>

        <div className="rs-seg" role="radiogroup" aria-label="Backend">
          <button role="radio" aria-checked={target === "cloud"} className={target === "cloud" ? "on" : ""} onClick={() => setTarget("cloud")}>API · Comfy Cloud</button>
          <button role="radio" aria-checked={target === "custom"} className={target === "custom" ? "on" : ""} onClick={() => setTarget("custom")}>LOCAL · my ComfyUI</button>
        </div>

        {target === "custom" && (
          <label className="rs-field">
            <span>ComfyUI backend address</span>
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://127.0.0.1:8189" inputMode="url" autoCapitalize="off" spellCheck={false} />
            <small>For SwarmUI, append /ComfyBackendDirect to your usual SwarmUI address. Check reads its installed nodes and model files.</small>
          </label>
        )}

        <div className="be-actions">
          <button disabled={!!busy || (target === "custom" && !url.trim())} onClick={() => run(false)}>{busy === "check" ? "Checking…" : "Check"}</button>
          <button className="accent" disabled={!!busy || !unsaved || (target === "custom" && !url.trim())} onClick={() => run(true)}>{busy === "save" ? "Switching…" : "Use this"}</button>
        </div>

        {error && <p className="be-error">{error}</p>}

        {status && (
          <div className="be-status">
            <p className="be-line">
              <i className={status.connected ? "ok" : "bad"} />
              {status.connected ? `Connected to ${status.target === "custom" ? status.url : "Comfy Cloud"} · ${status.nodes} nodes` : `Not connected: ${status.error}`}
              {unsaved ? " (not in use yet)" : ""}
            </p>
            <p className="be-line">
              <i className={status.apiKey ? "ok" : undefined} />
              {status.apiKey ? "Comfy partner credentials configured" : "Comfy partner models require COMFY_API_KEY. Local workflows and direct providers use their own settings."}
            </p>
            {/* every missing file in one go, from Hugging Face; only for the ComfyUI in use (the script is made from its check) */}
            {status.connected && !unsaved && status.target === "custom" && selectedFeature && (
              <div className="be-download">
                <label className="rs-field">
                  <span>Optional model downloads</span>
                  <select value={selectedFeature} onChange={e => setDownloadChoice(e.target.value)}>
                    {missing.map(f => <option key={f.id} value={f.id}>{f.label}</option>)}
                    <option value="all">All listed features</option>
                  </select>
                </label>
                <a className="btn accent" href={selectedFeature === "all" ? "/api/backend/models.sh" : "/api/backend/models.sh?features=" + encodeURIComponent(selectedFeature)} download="mogfield-models.sh">Download script</a>
                <small>The script lists the missing files for your selection. For shared SwarmUI model folders, use the listed files and their corresponding loader paths on that backend.</small>
              </div>
            )}
            {status.features.length > 0 && (
              <ul className="be-features">
                {status.features.map((f) => (
                  <li key={f.id} className={f.ok ? "ok" : "bad"}>
                    <b>{f.ok ? "✓" : "✕"} {f.label}</b>
                    {f.note && <small>{f.note}</small>}
                    {f.optionalFiles.length > 0 && <small>Optional LoRA not on this target (runs without it): {f.optionalFiles.join(", ")}</small>}
                    {!f.ok && (
                      <small>
                        {[
                          f.missingNodes.length ? `Missing nodes: ${f.missingNodes.join(", ")}` : "",
                          f.missingFiles.length ? `Missing files: ${f.missingFiles.join(", ")}` : "",
                          f.missingWorkflows.length ? `Missing workflows: ${f.missingWorkflows.join(", ")}` : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </small>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
