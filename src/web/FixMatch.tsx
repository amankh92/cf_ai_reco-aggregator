import { useEffect, useState } from "react";
import type { CatalogCandidate, ItemType, MentionView } from "../shared/types";
import { api, errorMessage } from "./api";

interface Props {
  mention: MentionView;
  onDone: () => void;
  onCancel: () => void;
}

const SOURCE_NAME = { tmdb: "TMDB", ol: "Open Library", gb: "Google Books" } as const;

/** Search a catalog and point the item at the chosen entry, or unmatch it. */
export function FixMatch({ mention, onDone, onCancel }: Props) {
  const [type, setType] = useState<ItemType>(mention.type);
  const [query, setQuery] = useState(
    mention.type === "book" && mention.creators ? `${mention.title} ${mention.creators.split(",")[0]}` : mention.title,
  );
  const [results, setResults] = useState<CatalogCandidate[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const search = async () => {
    if (!query.trim()) return;
    setBusy(true);
    setMessage(null);
    try {
      const found = await api.searchCatalog(type, query.trim());
      setResults(found);
      if (found.length === 0) setMessage("No results. Try another title or type.");
    } catch (err) {
      setMessage(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  // Search once on open, with the current title.
  useEffect(() => {
    void search();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const choose = async (pick: CatalogCandidate | null) => {
    setBusy(true);
    setMessage(null);
    try {
      await api.resolveItem(mention.itemId, pick);
      onDone();
    } catch (err) {
      setMessage(errorMessage(err));
      setBusy(false);
    }
  };

  // A book stays a book. A movie can become a TV show and the reverse.
  const types: ItemType[] = mention.type === "book" ? ["book"] : ["movie", "tv"];

  return (
    <div className="fix-match">
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          void search();
        }}
      >
        <label className="sr-only" htmlFor={`fix-q-${mention.itemId}`}>
          Search the catalog
        </label>
        <input id={`fix-q-${mention.itemId}`} value={query} maxLength={200} onChange={(e) => setQuery(e.target.value)} />
        {types.length > 1 && (
          <select aria-label="Type" value={type} onChange={(e) => setType(e.target.value as ItemType)}>
            {types.map((t) => (
              <option key={t} value={t}>
                {t === "tv" ? "TV show" : "Movie"}
              </option>
            ))}
          </select>
        )}
        <button type="submit" disabled={busy}>
          Search
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </form>
      {message && <p className="hint">{message}</p>}
      {results && results.length > 0 && (
        <ul className="candidates">
          {results.map((c) => (
            <li key={`${c.source}:${c.sourceId}`}>
              <div className="poster" aria-hidden="true">
                {c.imageUrl ? <img src={c.imageUrl} alt="" loading="lazy" /> : <span>{c.type}</span>}
              </div>
              <div>
                <strong>{c.title}</strong>
                {c.year && <span> · {c.year}</span>}
                {c.creators.length > 0 && <span> · {c.creators.slice(0, 2).join(", ")}</span>}
                <span className="hint"> · {SOURCE_NAME[c.source]}</span>
              </div>
              <button type="button" disabled={busy} onClick={() => void choose(c)}>
                Use this
              </button>
            </li>
          ))}
        </ul>
      )}
      {mention.resolved && (
        <button type="button" className="link" disabled={busy} onClick={() => void choose(null)}>
          None of these: remove the match
        </button>
      )}
    </div>
  );
}
