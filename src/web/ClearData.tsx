import { useRef, useState } from "react";
import { api, errorMessage } from "./api";

const CONFIRM_WORD = "DELETE";

/** "Clear all data" with a typed confirmation. */
export function ClearData({ onCleared }: { onCleared: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const open = () => {
    setTyped("");
    setError(null);
    dialog.current?.showModal();
  };

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.clearAllData();
      dialog.current?.close();
      onCleared();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button type="button" className="link danger-link" onClick={open}>
        Clear all data
      </button>
      <dialog ref={dialog} className="confirm-dialog" aria-labelledby="clear-title">
        <form
          method="dialog"
          onSubmit={(e) => {
            e.preventDefault();
            if (typed === CONFIRM_WORD && !busy) void confirm();
          }}
        >
          <h2 id="clear-title">Clear all data?</h2>
          <p>
            This deletes every video, book, movie and show in your library, your ratings, notes and match fixes, and the
            chat. It cannot be undone.
          </p>
          <p className="hint">Your daily limits for videos and chat messages do not reset.</p>
          <label htmlFor="clear-confirm">Type {CONFIRM_WORD} to confirm</label>
          <input
            id="clear-confirm"
            value={typed}
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            onChange={(e) => setTyped(e.target.value)}
          />
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
          <div className="row">
            <button type="button" onClick={() => dialog.current?.close()} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="danger" disabled={typed !== CONFIRM_WORD || busy}>
              {busy ? "Deleting…" : "Delete everything"}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
