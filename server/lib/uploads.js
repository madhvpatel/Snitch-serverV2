import multer from 'multer';

// Shared in-memory multer instance for small file uploads (audio/image proxies).
// Used by the python-proxy, legacy-identify, and admin routers. Video/chunk
// uploads (disk-backed) stay in index.js — they are mobileCapture-only.
export const upload = multer({ storage: multer.memoryStorage() });
