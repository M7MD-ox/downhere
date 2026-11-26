/**
 * Client-side Browser Media Muxer (FFmpeg WASM single-threaded)
 * Merges YouTube adaptive video-only + M4A audio streams directly in the browser
 * with zero re-encoding (-c copy) and no server-side ffmpeg required.
 */

const FFMPEG_BASE = 'https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.10/dist/esm';
const CORE_BASE = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/esm';

let ffmpegInstance = null;
let ffmpegLoadPromise = null;

const FFMPEG_CACHE_NAME = 'downhere-ffmpeg-v1';

async function fetchWithCache(url) {
  if (typeof caches !== 'undefined') {
    try {
      const cache = await caches.open(FFMPEG_CACHE_NAME);
      const cached = await cache.match(url);
      if (cached) return cached;
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (res.ok) {
        await cache.put(url, res.clone());
      }
      return res;
    } catch {
      // Fall back to direct fetch if Cache API is restricted
    }
  }
  return fetch(url, { signal: AbortSignal.timeout(15000) });
}

async function toBlobUrl(url, mimeType, transform = null) {
  const res = await fetchWithCache(url);
  if (!res.ok) throw new Error(`Failed to load muxer asset (${res.status})`);
  if (transform) {
    const text = transform(await res.text());
    return URL.createObjectURL(new Blob([text], { type: mimeType }));
  }
  const buf = await res.arrayBuffer();
  return URL.createObjectURL(new Blob([buf], { type: mimeType }));
}

export function isFFmpegReady() {
  return Boolean(ffmpegInstance);
}

export function preloadFFmpeg() {
  if (!ffmpegInstance && !ffmpegLoadPromise) {
    getFFmpeg().catch(() => {});
  }
}

async function getFFmpeg() {
  if (ffmpegInstance) return ffmpegInstance;
  if (ffmpegLoadPromise) return ffmpegLoadPromise;

  ffmpegLoadPromise = (async () => {
    const { FFmpeg } = await import(`${FFMPEG_BASE}/index.js`);
    const ffmpeg = new FFmpeg();

    const [classWorkerURL, coreURL, wasmURL] = await Promise.all([
      toBlobUrl(`${FFMPEG_BASE}/worker.js`, 'text/javascript', (src) =>
        src
          .replace(/from\s*["']\.\/const\.js["']/g, `from "${FFMPEG_BASE}/const.js"`)
          .replace(/from\s*["']\.\/errors\.js["']/g, `from "${FFMPEG_BASE}/errors.js"`)
      ),
      toBlobUrl(`${CORE_BASE}/ffmpeg-core.js`, 'text/javascript'),
      toBlobUrl(`${CORE_BASE}/ffmpeg-core.wasm`, 'application/wasm'),
    ]);

    await ffmpeg.load({ classWorkerURL, coreURL, wasmURL });
    ffmpegInstance = ffmpeg;
    return ffmpeg;
  })();

  try {
    return await ffmpegLoadPromise;
  } catch (err) {
    ffmpegLoadPromise = null;
    throw err;
  }
}

export function sanitizeDownloadFilename(title, ext = 'mp4') {
  const clean = String(title || 'downhere_video')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return `${clean || 'downhere_video'}.${ext}`;
}

const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB chunks avoid Vercel 504 & YouTube 1x throttle

async function fetchStreamChunked(url, onBytesProgress = null) {
  const firstRes = await fetch(url, {
    headers: { Range: `bytes=0-${CHUNK_SIZE - 1}` },
    signal: AbortSignal.timeout(20000),
  });
  if (!firstRes.ok && firstRes.status !== 206) {
    throw new Error(`Stream failed (HTTP ${firstRes.status})`);
  }

  const firstBuf = new Uint8Array(await firstRes.arrayBuffer());
  const contentRange = firstRes.headers.get('content-range');
  const totalMatch = contentRange?.match(/\/(\d+)$/);
  if (firstRes.status !== 206 || !totalMatch) {
    if (onBytesProgress) onBytesProgress(firstBuf.length, firstBuf.length);
    return firstBuf;
  }

  const totalSize = Number(totalMatch[1]);
  let loaded = firstBuf.length;
  if (onBytesProgress) onBytesProgress(loaded, totalSize);
  if (loaded >= totalSize) {
    return firstBuf;
  }

  const out = new Uint8Array(totalSize);
  out.set(firstBuf, 0);

  const ranges = [];
  for (let start = firstBuf.length; start < totalSize; start += CHUNK_SIZE) {
    ranges.push([start, Math.min(start + CHUNK_SIZE - 1, totalSize - 1)]);
  }

  // Fetch up to 3 chunks concurrently
  let cursor = 0;
  async function worker() {
    while (cursor < ranges.length) {
      const idx = cursor++;
      const [start, end] = ranges[idx];
      const r = await fetch(url, {
        headers: { Range: `bytes=${start}-${end}` },
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok && r.status !== 206) {
        throw new Error(`Chunk ${idx} failed (HTTP ${r.status})`);
      }
      const chunk = new Uint8Array(await r.arrayBuffer());
      out.set(chunk, start);
      loaded += chunk.length;
      if (onBytesProgress) onBytesProgress(loaded, totalSize);
    }
  }

  await Promise.all(Array.from({ length: Math.min(3, ranges.length) }, () => worker()));
  return out;
}

function triggerBlobDownload(bytes, mimeType, filename) {
  const blob = new Blob([bytes], { type: mimeType });
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);
}

export async function muxVideoAndAudio({
  videoUrl,
  audioUrl,
  videoExt = 'mp4',
  audioExt = 'm4a',
  title = 'downhere_video',
  trimStart = null,
  trimEnd = null,
  onProgress = () => {},
  onPercent = () => {},
}) {
  onProgress('Downloading video & audio streams...');
  onPercent(5);

  const progress = { vLoaded: 0, vTotal: 1, aLoaded: 0, aTotal: 1 };
  const updatePct = () => {
    const ratio = (progress.vLoaded + progress.aLoaded) / Math.max(1, progress.vTotal + progress.aTotal);
    onPercent(Math.min(85, Math.max(5, Math.round(5 + ratio * 80))));
  };

  const ffmpegPromise = getFFmpeg();
  const [videoBytes, audioBytes] = await Promise.all([
    fetchStreamChunked(videoUrl, (l, t) => {
      progress.vLoaded = l;
      progress.vTotal = t;
      updatePct();
    }),
    fetchStreamChunked(audioUrl, (l, t) => {
      progress.aLoaded = l;
      progress.aTotal = t;
      updatePct();
    }),
  ]);
  const ffmpeg = await ffmpegPromise;

  onProgress('Merging video + audio...');
  onPercent(90);

  const vExt = videoExt === 'webm' ? 'webm' : 'mp4';
  const aExt = audioExt === 'webm' ? 'webm' : audioExt === 'mp3' ? 'mp3' : 'm4a';
  const inVideo = `in_video.${vExt}`;
  const inAudio = `in_audio.${aExt}`;

  const isWebmPair = vExt === 'webm' && aExt === 'webm';
  const outExt = isWebmPair ? 'webm' : 'mp4';
  const outMime = isWebmPair ? 'video/webm' : 'video/mp4';
  const outFile = `out_merged.${outExt}`;

  await ffmpeg.writeFile(inVideo, videoBytes);
  await ffmpeg.writeFile(inAudio, audioBytes);

  const args = [];
  if (trimStart !== null && trimStart !== undefined && trimStart !== '') {
    args.push('-ss', String(trimStart));
  }
  if (trimEnd !== null && trimEnd !== undefined && trimEnd !== '') {
    args.push('-to', String(trimEnd));
  }
  args.push('-i', inVideo, '-i', inAudio);
  if (isWebmPair) {
    args.push('-c', 'copy');
  } else if (vExt === 'mp4' && aExt === 'webm') {
    args.push('-c:v', 'copy', '-c:a', 'aac', '-movflags', '+faststart');
  } else {
    args.push('-c', 'copy', '-movflags', '+faststart');
  }
  args.push('-shortest', outFile);

  await ffmpeg.exec(args);
  onPercent(96);
  const data = await ffmpeg.readFile(outFile);

  await Promise.allSettled([
    ffmpeg.deleteFile(inVideo),
    ffmpeg.deleteFile(inAudio),
    ffmpeg.deleteFile(outFile),
  ]);

  onPercent(100);
  triggerBlobDownload(data.buffer, outMime, sanitizeDownloadFilename(title, outExt));
}

export async function trimMediaInBrowser({
  mediaUrl,
  ext = 'mp4',
  mimeType = 'video/mp4',
  title = 'downhere_clip',
  trimStart = null,
  trimEnd = null,
  onProgress = () => {},
  onPercent = () => {},
}) {
  onProgress('Downloading media for trimming...');
  onPercent(5);

  const ffmpegPromise = getFFmpeg();
  const bytes = await fetchStreamChunked(mediaUrl, (l, t) => {
    const ratio = l / Math.max(1, t);
    onPercent(Math.min(85, Math.max(5, Math.round(5 + ratio * 80))));
  });
  const ffmpeg = await ffmpegPromise;

  onProgress('Trimming clip in browser...');
  onPercent(90);

  const cleanExt = ['mp4', 'webm', 'm4a', 'mp3'].includes(ext) ? ext : 'mp4';
  const inFile = `in_clip.${cleanExt}`;
  const outFile = `out_clip.${cleanExt}`;
  await ffmpeg.writeFile(inFile, bytes);

  const args = [];
  if (trimStart !== null && trimStart !== undefined && trimStart !== '') {
    args.push('-ss', String(trimStart));
  }
  if (trimEnd !== null && trimEnd !== undefined && trimEnd !== '') {
    args.push('-to', String(trimEnd));
  }
  args.push('-i', inFile, '-c', 'copy');
  if (cleanExt === 'mp4' || cleanExt === 'm4a') {
    args.push('-movflags', '+faststart');
  }
  args.push(outFile);

  await ffmpeg.exec(args);
  onPercent(96);
  const data = await ffmpeg.readFile(outFile);

  await Promise.allSettled([
    ffmpeg.deleteFile(inFile),
    ffmpeg.deleteFile(outFile),
  ]);

  onPercent(100);
  triggerBlobDownload(data.buffer, mimeType, sanitizeDownloadFilename(title, cleanExt));
}
