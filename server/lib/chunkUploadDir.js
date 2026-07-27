import path from 'path';
import { MEDIA_DIR } from '../platformStore.js';

// Chunked/resumable mobile-capture uploads land here (see routes/mobileCapture.js).
// Shared with index.js's startup sweep of abandoned chunk directories.
export const CHUNK_UPLOAD_DIR = path.join(MEDIA_DIR, '..', 'tmp-uploads');
