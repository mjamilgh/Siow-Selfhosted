import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { clamp } from "../lib/profile";

export interface CropNatural {
  w: number;
  h: number;
}

/** Normalized crop transform: `zoom` >= 1, `panX`/`panY` in [-1, 1]. */
export interface CropTransform {
  zoom: number;
  panX: number;
  panY: number;
}

export const DEFAULT_CROP_TRANSFORM: CropTransform = { zoom: 1, panX: 0, panY: 0 };

export interface CropLayout {
  scale: number;
  dispW: number;
  dispH: number;
  ox: number;
  oy: number;
  maxX: number;
  maxY: number;
  /** Source rectangle (natural image pixels) that fills the viewport. */
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

/**
 * Cover-fit `natural` into a `viewW` x `viewH` crop viewport, apply zoom and
 * pan, and return both the on-screen image placement and the matching source
 * rectangle so DOM preview and canvas export always agree.
 */
export function computeCropLayout(
  viewW: number,
  viewH: number,
  natural: CropNatural,
  transform: CropTransform
): CropLayout | null {
  if (!(viewW > 0) || !(viewH > 0) || !(natural.w > 0) || !(natural.h > 0)) return null;
  const base = Math.max(viewW / natural.w, viewH / natural.h);
  const zoom = Math.max(1, Number.isFinite(transform.zoom) ? transform.zoom : 1);
  const scale = base * zoom;
  const dispW = natural.w * scale;
  const dispH = natural.h * scale;
  const maxX = Math.max(0, (dispW - viewW) / 2);
  const maxY = Math.max(0, (dispH - viewH) / 2);
  const panX = clamp(Number.isFinite(transform.panX) ? transform.panX : 0, -1, 1);
  const panY = clamp(Number.isFinite(transform.panY) ? transform.panY : 0, -1, 1);
  const ox = (viewW - dispW) / 2 + panX * maxX;
  const oy = (viewH - dispH) / 2 + panY * maxY;
  const sw = viewW / scale;
  const sh = viewH / scale;
  const sx = clamp(-ox / scale, 0, Math.max(0, natural.w - sw));
  const sy = clamp(-oy / scale, 0, Math.max(0, natural.h - sh));
  return { scale, dispW, dispH, ox, oy, maxX, maxY, sx, sy, sw, sh };
}

/** Track a DOM element's content box size with a ResizeObserver. */
export function useElementSize<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      setSize((cur) => (cur.w === w && cur.h === h ? cur : { w, h }));
    };
    update();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update);
      return () => window.removeEventListener("resize", update);
    }
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, size };
}

export function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("invalid image"));
    img.src = src;
  });
}

/**
 * Non-interactive cropped image preview. The container's CSS controls the
 * aspect ratio/size; the image is positioned with the shared crop math.
 */
export function CropImage({
  src,
  natural,
  transform,
  className,
  alt = "",
}: {
  src: string;
  natural: CropNatural;
  transform: CropTransform;
  className?: string;
  alt?: string;
}) {
  const { ref, size } = useElementSize<HTMLDivElement>();
  const layout = computeCropLayout(size.w, size.h, natural, transform);
  return (
    <div ref={ref} className={className} style={{ position: "relative", overflow: "hidden" }}>
      {layout && (
        <img
          src={src}
          alt={alt}
          draggable={false}
          style={{
            position: "absolute",
            left: layout.ox,
            top: layout.oy,
            width: layout.dispW,
            height: layout.dispH,
            maxWidth: "none",
            userSelect: "none",
            pointerEvents: "none",
          }}
        />
      )}
    </div>
  );
}

/** Interactive crop stage: drag to reposition, zoom is controlled by the parent. */
export function CropStage({
  src,
  natural,
  transform,
  onChange,
  aspect,
  label,
}: {
  src: string;
  natural: CropNatural;
  transform: CropTransform;
  onChange: (next: CropTransform) => void;
  /** CSS aspect-ratio, e.g. `"1 / 1"` or `"3 / 1"`. */
  aspect: string;
  label: string;
}) {
  const { ref, size } = useElementSize<HTMLDivElement>();
  const layout = computeCropLayout(size.w, size.h, natural, transform);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    panX: number;
    panY: number;
  } | null>(null);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!layout || e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore capture failures (older webviews)
    }
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      panX: transform.panX,
      panY: transform.panY,
    };
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId || !layout) return;
    const nx = layout.maxX > 0.5 ? clamp(d.panX + (e.clientX - d.startX) / layout.maxX, -1, 1) : 0;
    const ny = layout.maxY > 0.5 ? clamp(d.panY + (e.clientY - d.startY) / layout.maxY, -1, 1) : 0;
    if (Math.abs(nx - transform.panX) > 0.0001 || Math.abs(ny - transform.panY) > 0.0001) {
      onChange({ ...transform, panX: nx, panY: ny });
    }
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current && dragRef.current.pointerId === e.pointerId) dragRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  return (
    <div
      ref={ref}
      className="crop-stage"
      style={{ aspectRatio: aspect }}
      role="application"
      aria-label={label}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    >
      {layout && (
        <img
          src={src}
          alt=""
          draggable={false}
          style={{
            position: "absolute",
            left: layout.ox,
            top: layout.oy,
            width: layout.dispW,
            height: layout.dispH,
            maxWidth: "none",
            userSelect: "none",
            pointerEvents: "none",
          }}
        />
      )}
      <div className="crop-stage-grid" aria-hidden="true" />
    </div>
  );
}

/**
 * Render the cropped region (at the target aspect ratio) to an encoded Blob
 * suitable for upload. The server still re-validates and re-encodes it.
 */
export async function renderCropBlob(
  src: string,
  natural: CropNatural,
  transform: CropTransform,
  outW: number,
  outH: number,
  mime: string,
  quality = 0.9
): Promise<Blob> {
  const img = await loadImageElement(src);
  const width = Math.max(1, Math.round(outW));
  const height = Math.max(1, Math.round(outH));
  const layout = computeCropLayout(width, height, natural, transform);
  if (!layout) throw new Error("invalid image");
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas unavailable");
  if (mime === "image/jpeg") {
    ctx.fillStyle = "#0c111b";
    ctx.fillRect(0, 0, width, height);
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, layout.sx, layout.sy, layout.sw, layout.sh, 0, 0, width, height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, quality));
  if (!blob) throw new Error("could not encode image");
  return blob;
}
