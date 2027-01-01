/// <reference types="vite/client" />

/** Build-time edition literal injected by Vite (`define` in vite.config.ts). */
declare const __SIOW_EDITION__: "host" | "client";

/** Optional build-time Client endpoint prefill injected by Vite (`define` in vite.config.ts). Empty unless `VITE_SIOW_SERVER_URL` is explicitly set. */
declare const __SIOW_CLIENT_ENDPOINT__: string;
