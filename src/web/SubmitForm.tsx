import { useState, type FormEvent } from "react";
import type { VideoSummary } from "../shared/types";
import { api, errorMessage } from "./api";

export function SubmitForm({ onSubmitted }: { onSubmitted: (video: VideoSummary) => void }) {
  const [url, setUrl] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onSubmitted(await api.submit(url, notes));
      setUrl("");
      setNotes("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="submit" onSubmit={submit}>
      <label htmlFor="url">YouTube link</label>
      <input
        id="url"
        type="url"
        required
        placeholder="https://www.youtube.com/watch?v=…"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
      />
      <label htmlFor="notes">Notes (optional)</label>
      <textarea
        id="notes"
        rows={2}
        maxLength={2000}
        placeholder="For example: only books suitable for a 10-year-old"
        value={notes}
        onChange={(e) => setNotes(e.target.value)}
      />
      <div className="row">
        <button type="submit" disabled={busy}>
          {busy ? "Adding…" : "Add video"}
        </button>
        {error && (
          <span role="alert" className="error">
            {error}
          </span>
        )}
      </div>
    </form>
  );
}
