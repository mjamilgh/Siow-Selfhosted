import { useEffect, useRef } from "react";

interface StreamVideoProps {
  stream: MediaStream | null;
  muted?: boolean;
  className?: string;
}

/** Binds a MediaStream to a <video> element reliably across re-renders. */
export function StreamVideo({ stream, muted = true, className }: StreamVideoProps) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el.srcObject !== stream) el.srcObject = stream;
    if (stream) {
      const p = el.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    }
    return () => {
      if (ref.current && ref.current.srcObject === stream) {
        // keep the stream; React will detach on unmount via srcObject = null below
      }
    };
  }, [stream]);
  useEffect(() => {
    return () => {
      if (ref.current) ref.current.srcObject = null;
    };
  }, []);
  return <video ref={ref} className={className} autoPlay playsInline muted={muted} />;
}
