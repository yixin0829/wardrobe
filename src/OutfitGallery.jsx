import { useCallback, useEffect, useRef, useState } from "react";
import { Archive, Shuffle, ThumbsDown, ThumbsUp, X } from "@phosphor-icons/react";
import { OptimizedImage } from "./OptimizedImage.jsx";
import { PhotoActions, usePhotoCollection } from "./PhotoActions.jsx";

const OUTFITS_API = "/api/import/outfits";
async function requestOutfits(path, options) {
  const response = await fetch(OUTFITS_API + path, { cache: "no-store", ...options });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(new Error(result?.error || "Could not update your outfits."), { status: response.status });
  if (path === "/shuffle" ? !["idle", "generating", "complete", "failed"].includes(result?.status) : !Array.isArray(result)) {
    throw new Error("The outfit information is incomplete. Try again.");
  }
  return result;
}

function postOutfits(path) {
  return requestOutfits(path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  });
}

function OutfitViewer({ outfit, onClose, onPhotoChange, shuffling }) {
  const collection = usePhotoCollection("outfit", outfit.id);
  const photo = collection.photos.find((entry) => entry.mode === "default") || collection.photos[0];
  const closeRef = useRef(null);
  const [loadedImage, setLoadedImage] = useState(null);
  const image = photo?.image || outfit.image;
  useEffect(() => {
    const onKeyDown = (event) => { if (event.key === "Escape" && !document.querySelector(".photo-dialog[open]")) onClose(); };
    document.addEventListener("keydown", onKeyDown);
    document.body.classList.add("viewer-open");
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.classList.remove("viewer-open");
    };
  }, [onClose]);
  useEffect(() => {
    if (photo?.image) onPhotoChange(outfit.id, photo.image, photo.feedback?.rating ?? null);
  }, [outfit.id, photo?.image, photo?.feedback?.rating, onPhotoChange]);

  return (
    <div className="viewer-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="viewer-entry">
        <aside className="viewer outfit-viewer" role="dialog" aria-modal="true" aria-label={`Outfit: ${outfit.name || "Styled outfit"}`}>
          <button type="button" className="viewer-icon-close" aria-label="Close outfit viewer" onClick={onClose} ref={closeRef}><X size={24} weight="light" aria-hidden="true" /></button>
          <OptimizedImage className="outfit-viewer__image" src={image} alt={outfit.name || "Styled outfit"} sizes="(max-width: 860px) 100vw, 520px" breakpoints={[320, 480, 640, 800, 1040]} priority onLoad={() => setLoadedImage(image)} />
          <div className="outfit-viewer__details">
            <PhotoActions
              title={outfit.name || "Styled outfit"} collection={collection} photo={photo}
              disabled={shuffling || photo?.image !== loadedImage}
              disabledReason={shuffling ? "Wait for Shuffle to finish." : photo && photo.image !== loadedImage ? "Loading photo…" : ""}
            />
            {shuffling && <p className="outfit-viewer__reason" role="status">You can rate outfits again when Shuffle finishes.</p>}
            {outfit.reason && <p className="outfit-viewer__reason">{outfit.reason}</p>}
            {!!outfit.occasion?.length && <p className="outfit-viewer__occasion">{Array.isArray(outfit.occasion) ? outfit.occasion.join(" · ") : outfit.occasion}</p>}
          </div>
        </aside>
      </div>
    </div>
  );
}

export function OutfitGallery() {
  const [outfits, setOutfits] = useState([]);
  const [shuffle, setShuffle] = useState(null);
  const [archive, setArchive] = useState(null);
  const [error, setError] = useState("");
  const [selectedId, setSelectedId] = useState(null);
  const actionPending = useRef(false);
  const shuffleButton = useRef(null);
  const openedFrom = useRef(null);
  const selected = outfits.find((outfit) => outfit.id === selectedId);
  const shuffling = shuffle?.status === "starting" || shuffle?.status === "generating";
  const retry = !!error || shuffle?.status === "unknown";
  const disliked = outfits.filter((outfit) => outfit.rating === "down");
  const canAct = !!shuffle && !shuffling && !archive?.pending && !retry && !selected;

  // Read status before the gallery in case a batch finished while away.
  // Schedule the next poll only after the current request has settled.
  useEffect(() => {
    if (shuffle && shuffle.status !== "generating") return;
    const controller = new AbortController();
    const { signal } = controller;
    const refresh = async () => {
      const next = await requestOutfits("/shuffle", { signal }).catch(() => shuffle
        ? { ...shuffle, error: "Connection interrupted. Checking Shuffle again…" }
        : { status: "unknown" });
      if (signal.aborted) return;
      if (!shuffle || next.status === "complete") {
        try {
          const looks = await requestOutfits("", { signal });
          if (signal.aborted) return;
          setOutfits(looks);
          setError("");
        } catch (failure) {
          if (signal.aborted) return;
          setError(failure.message);
        }
      }
      setShuffle({ ...next, justFinished: !!shuffle && next.status === "complete" });
    };
    const timer = shuffle ? setTimeout(refresh, 2000) : null;
    if (!shuffle) refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [shuffle]);

  const startShuffle = async () => {
    if (!canAct || actionPending.current) return;
    actionPending.current = true;
    setArchive(null);
    setShuffle({ status: "starting" });
    try {
      setShuffle(await postOutfits("/shuffle"));
    } catch (failure) {
      // A different tab may have started Shuffle, or the POST response was lost.
      if (failure.status === 409 || !failure.status) {
        const active = await requestOutfits("/shuffle").catch(() => ({ status: "unknown" }));
        if (active.status === "generating" || active.status === "unknown") return setShuffle(active);
        if (active.status === "complete" && active.id !== shuffle.id) return setShuffle(null);
      }
      setShuffle({ status: "failed", id: shuffle.id, error: failure.message });
    } finally {
      actionPending.current = false;
    }
  };

  const archiveDisliked = async () => {
    if (!canAct || !disliked.length || actionPending.current) return;
    actionPending.current = true;
    setArchive({ pending: true });
    try {
      const latest = await postOutfits("/archive-disliked");
      setOutfits(latest);
      const count = disliked.filter((look) => !latest.some((item) => item.id === look.id)).length;
      setArchive({ notice: count ? `Archived ${count} disliked ${count === 1 ? "outfit" : "outfits"}.` : "No disliked outfits to archive." });
    } catch (failure) {
      // A lost response may follow a successful archive. Never repeat the POST.
      if (!failure.status || failure.status === 409) {
        const latest = await requestOutfits("").catch(() => null);
        if (latest) {
          setOutfits(latest);
          if (!latest.some((look) => look.rating === "down")) return setArchive(null);
        }
      }
      setArchive({ error: failure.message });
    } finally {
      actionPending.current = false;
    }
  };

  const updatePhoto = useCallback((id, image, rating) => {
    setOutfits((current) => current.map((outfit) => outfit.id === id && (outfit.image !== image || outfit.rating !== rating) ? { ...outfit, image, rating } : outfit));
  }, []);
  const closeViewer = useCallback(() => {
    setSelectedId(null);
    requestAnimationFrame(() => openedFrom.current?.focus({ preventScroll: true }));
  }, []);
  useEffect(() => {
    if (selectedId && !selected) {
      setSelectedId(null);
      shuffleButton.current?.focus({ preventScroll: true });
    }
  }, [selectedId, selected]);

  const message = error || (retry ? "Could not check Shuffle progress." : archive?.error || shuffle?.error);
  let note = outfits.length ? "Shuffle keeps liked outfits and replaces the rest with six new looks." : "Create six outfits from your wardrobe.";
  if (archive?.pending) note = "Archiving disliked outfits…";
  if (archive?.notice) note = archive.notice;
  if (!shuffle) note = "Loading outfits…";
  if (shuffle?.status === "starting") note = "Starting Shuffle…";
  if (shuffle?.status === "generating") {
    const progress = `${shuffle.completed ?? 0} of ${shuffle.total ?? 6} ready.`;
    note = `${progress} It’s safe to close this tab.${shuffle.completed ? "" : " This can take a few minutes."}`;
  }

  return (
    <>
      <div className="outfit-collection-heading">
        <p className="piece-count">{outfits.length} {outfits.length === 1 ? "outfit" : "outfits"}</p>
        <p className="outfit-shuffle-note" id="outfit-shuffle-note" role="status">
          {shuffle?.justFinished && !error && !archive && <span className="photo-actions__announcement">Six new looks are ready. </span>}
          {note}
        </p>
        <div className="outfit-actions">
          <button type="button" className="secondary-button outfit-archive" disabled={!canAct || !disliked.length} onClick={archiveDisliked}
            title="Archive only thumbs-down outfits. Keep liked and unrated outfits without generating new looks.">
            <Archive size={17} aria-hidden="true" />
            {archive?.pending ? "Archiving…" : `Archive disliked${disliked.length ? ` (${disliked.length})` : ""}`}
          </button>
          <button type="button" className="primary-button outfit-shuffle" ref={shuffleButton} aria-describedby="outfit-shuffle-note" disabled={!canAct} onClick={startShuffle}>
            <Shuffle size={18} aria-hidden="true" />{shuffling ? "Shuffling…" : "Shuffle"}
          </button>
        </div>
        {message && <div className="outfit-collection-error" role="alert">
          <p>{message}</p>
          {retry && <button type="button" className="secondary-button" onClick={() => { setError(""); setShuffle(null); }}>Try again</button>}
        </div>}
      </div>
      {!!outfits.length && <section className="outfit-grid" aria-label="Outfits">
        {outfits.map((outfit) => {
          const name = outfit.name || "Styled outfit";
          const rating = outfit.rating === "up" ? "liked" : outfit.rating === "down" ? "disliked" : "";
          const label = [`View outfit ${name}`, rating].filter(Boolean).join(", ");
          return <button className="outfit-tile" key={outfit.id} type="button" disabled={!!archive?.pending} aria-label={label} onClick={(event) => { openedFrom.current = event.currentTarget; setArchive(null); setSelectedId(outfit.id); }}>
            <OptimizedImage src={outfit.image} alt="" sizes="(max-width: 520px) calc(50vw - 24px), (max-width: 860px) 30vw, 300px" breakpoints={[180, 240, 320, 480, 640]} />
            <span>{name}{outfit.rating === "up" && <ThumbsUp size={14} weight="fill" aria-hidden="true" />}{outfit.rating === "down" && <ThumbsDown size={14} weight="fill" aria-hidden="true" />}</span>
          </button>;
        })}
      </section>}
      {selected && <OutfitViewer key={selected.id} outfit={selected} onClose={closeViewer} onPhotoChange={updatePhoto} shuffling={shuffling} />}
    </>
  );
}
