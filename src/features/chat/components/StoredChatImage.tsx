import { useEffect, useRef, useState } from "react";
import { imageAssetDb } from "../../../core/storage/imageAssetDb";

interface StoredChatImageProps {
  assetId: string;
  alt: string;
  generated?: boolean;
  /** Load immediately instead of waiting until near the viewport (detail views). */
  eager?: boolean;
}

export function StoredChatImage({ assetId, alt, generated = false, eager = false }: StoredChatImageProps) {
  const [url, setUrl] = useState<string | null>(null);
  const [shouldLoad, setShouldLoad] = useState(eager);
  const placeholderRef = useRef<HTMLDivElement>(null);

  // Defer the IndexedDB read until the placeholder is near the viewport;
  // the placeholder itself is unchanged.
  useEffect(() => {
    if (eager) {
      setShouldLoad(true);
      return;
    }
    if (shouldLoad) return;
    if (typeof IntersectionObserver === "undefined") {
      setShouldLoad(true);
      return;
    }
    const placeholder = placeholderRef.current;
    if (!placeholder) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setShouldLoad(true);
        observer.disconnect();
      }
    }, { rootMargin: "300px" });
    observer.observe(placeholder);
    return () => observer.disconnect();
  }, [eager, shouldLoad]);

  useEffect(() => {
    if (!shouldLoad) return;
    let objectUrl: string | null = null;
    let active = true;
    imageAssetDb.getImage(assetId).then((blob) => {
      if (!active || !blob) return;
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    }).catch((error) => console.warn("Failed to load chat image asset:", error));
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [assetId, shouldLoad]);

  return url
    ? <img src={url} alt={alt} loading={eager ? "eager" : "lazy"} decoding="async" className={`chat-message--image max-w-[160px] rounded-lg object-cover cursor-zoom-in bg-stone-100 ${generated ? "shadow-none outline-none ring-0" : "shadow-sm"}`} />
    : <div ref={placeholderRef} className="chat-message--image-placeholder h-24 w-28 animate-pulse rounded-lg bg-slate-100" />;
}
