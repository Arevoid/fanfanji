import { useEffect, useRef, useState } from "react";
import { imageAssetDb } from "../../../core/storage/imageAssetDb";

interface StoredMomentImageProps {
  assetId: string;
  alt: string;
  width?: number;
  height?: number;
  /** Load immediately instead of waiting until near the viewport (detail views). */
  eager?: boolean;
}

/** Loads a persisted Moment image from IndexedDB without putting binary data in metadata. */
export function StoredMomentImage({ assetId, alt, width, height, eager = false }: StoredMomentImageProps) {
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
    }).catch((error) => console.warn("Failed to load Moment image asset:", error));
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [assetId, shouldLoad]);

  if (!url) {
    return <div ref={placeholderRef} className="h-32 w-40 animate-pulse rounded-lg bg-slate-100" aria-label="正在加载朋友圈图片" />;
  }

  return <img src={url} alt={alt} width={width} height={height} loading={eager ? "eager" : "lazy"} decoding="async" className="block h-auto w-auto max-w-[200px] max-h-52 object-contain rounded-lg" />;
}
