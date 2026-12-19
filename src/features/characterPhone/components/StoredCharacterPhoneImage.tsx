import { useEffect, useRef, useState } from "react";
import { imageAssetDb } from "../../../core/storage/imageAssetDb";

interface StoredCharacterPhoneImageProps {
  assetId: string;
  alt: string;
  className?: string;
  placeholderClassName?: string;
  /** Load immediately instead of waiting until near the viewport (detail views). */
  eager?: boolean;
}

/** Loads a gallery image from IndexedDB without putting binary data in phone metadata. */
export function StoredCharacterPhoneImage({
  assetId,
  alt,
  className = "h-full w-full object-cover",
  placeholderClassName = "h-full w-full bg-neutral-200",
  eager = false,
}: StoredCharacterPhoneImageProps) {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [shouldLoad, setShouldLoad] = useState(eager);
  const placeholderRef = useRef<HTMLSpanElement>(null);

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
    let cancelled = false;
    let url: string | null = null;
    setObjectUrl(null);
    void imageAssetDb.getImage(assetId).then((blob) => {
      if (cancelled || !blob) return;
      url = URL.createObjectURL(blob);
      setObjectUrl(url);
    }).catch(() => undefined);
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [assetId, shouldLoad]);

  return objectUrl
    ? <img src={objectUrl} alt={alt} loading={eager ? "eager" : "lazy"} decoding="async" className={className} />
    : <span ref={placeholderRef} className={placeholderClassName} aria-label={`${alt}加载中`} />;
}
