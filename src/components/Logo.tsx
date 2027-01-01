/**
 * Siow mark: a compact speech bubble carrying a three-bar voice wave —
 * conversation and live voice in one glyph.
 */
export function Logo({ size = 40 }: { size?: number }) {
  return (
    <div className="logo-mark" style={{ width: size, height: size, borderRadius: Math.round(size * 0.3) }}>
      <svg
        viewBox="0 0 32 32"
        width={Math.round(size * 0.66)}
        height={Math.round(size * 0.66)}
        fill="none"
        aria-hidden="true"
        focusable="false"
      >
        <path
          d="M9.4 5.2h13.2a4.9 4.9 0 0 1 4.9 4.9v6.6a4.9 4.9 0 0 1-4.9 4.9h-7.4l-5.2 4.1a.85.85 0 0 1-1.38-.67v-3.8a4.9 4.9 0 0 1-4.02-4.78V10.1a4.9 4.9 0 0 1 4.9-4.9Z"
          fill="currentColor"
        />
        <path
          d="M11.6 12.2v3.1M16 10.6v6.3M20.4 11.8v4"
          stroke="rgba(255, 255, 255, 0.94)"
          strokeWidth="2.3"
          strokeLinecap="round"
        />
      </svg>
    </div>
  );
}
