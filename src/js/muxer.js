/**
 * Client-side Browser Media Muxer (FFmpeg WASM single-threaded)
 * Merges YouTube adaptive video-only + M4A audio streams directly in the browser
 * Copies full streams and re-encodes trimmed video for frame-accurate cuts.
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
      const res = await fetch(url, { signal: AbortSignal.timeout(90000) });
      if (res.ok) {
        await cache.put(url, res.clone());
      }
      return res;
    } catch {
      // Fall back to direct fetch if Cache API is restricted
    }
  }
  return fetch(url, { signal: AbortSignal.timeout(90000) });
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

    const [constURL, errorsURL, coreURL, wasmURL] = await Promise.all([
      toBlobUrl(`${FFMPEG_BASE}/const.js`, 'text/javascript'),
      toBlobUrl(`${FFMPEG_BASE}/errors.js`, 'text/javascript'),
      toBlobUrl(`${CORE_BASE}/ffmpeg-core.js`, 'text/javascript'),
      toBlobUrl(`${CORE_BASE}/ffmpeg-core.wasm`, 'application/wasm'),
    ]);
    const classWorkerURL = await toBlobUrl(`${FFMPEG_BASE}/worker.js`, 'text/javascript', (src) =>
      src
        .replace(/from\s*["']\.\/const\.js["']/g, `from "${constURL}"`)
        .replace(/from\s*["']\.\/errors\.js["']/g, `from "${errorsURL}"`)
    );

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

const CHUNK_SIZE = 4 * 1024 * 1024;

async function readRange(url, start, end, total) {
  const controller = new AbortController();
  let timer;
  const resetDeadline = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), 45000);
  };
  resetDeadline();
  try {
    const response = await fetch(url, {
      headers: { Range: 'bytes=' + start + '-' + end },
      signal: controller.signal,
    });
    if (![200, 206].includes(response.status) || !response.body) {
      throw new Error('Stream failed (HTTP ' + response.status + ')');
    }
    const size = rangeSize(response, start, end, total);
    const reader = response.body.getReader();
    const parts = [];
    let received = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      resetDeadline();
      received += chunk.value.length;
      if (size.length && received > size.length) throw new Error('Unexpected stream length.');
      parts.push(chunk.value);
    }
    if (!received || (size.length && received !== size.length)) throw new Error('Incomplete media stream.');
    const bytes = new Uint8Array(received);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
    return { bytes, total: size.total || received };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function rangeSize(response, start, end, total) {
  if (/^(?:application\/json|text\/)/i.test(response.headers.get('content-type') || '')) {
    throw new Error('Source did not return media.');
  }
  if (response.status === 200 && start === 0) {
    return { length: Number(response.headers.get('content-length')) };
  }
  const match = response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/i);
  const size = Number(match?.[3]);
  const last = Number(match?.[2]);
  if (response.status !== 206 || !Number.isSafeInteger(size) || size <= start ||
      (total && size !== total) || Number(match[1]) !== start || last !== Math.min(end, size - 1)) {
    throw new Error('Source returned an inconsistent byte range.');
  }
  return { length: last - start + 1, total: size };
}

async function fetchRangeWithRetry(url, start, end, total) {
  try {
    return await readRange(url, start, end, total);
  } catch {
    // A disconnect may occur while reading the body, after a successful HTTP response.
    return readRange(url, start, end, total);
  }
}

export async function fetchStreamChunked(url, onBytesProgress = null) {
  const { bytes, total } = await fetchRangeWithRetry(url, 0, CHUNK_SIZE - 1);
  let loaded = bytes.length;
  onBytesProgress?.(loaded, total);
  if (loaded === total) return bytes;
  const output = new Uint8Array(total);
  output.set(bytes);
  let cursor = loaded;
  let failed = false;
  async function worker() {
    while (!failed && cursor < total) {
      const start = cursor;
      cursor += CHUNK_SIZE;
      try {
        const end = Math.min(start + CHUNK_SIZE, total) - 1;
        const chunk = await fetchRangeWithRetry(url, start, end, total);
        output.set(chunk.bytes, start);
        loaded += chunk.bytes.length;
        onBytesProgress?.(loaded, total);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  return output;
}

function inputArgs(file, start, end) {
  const args = [];
  if (start != null && start !== '') args.push('-ss', String(start));
  if (end != null && end !== '') args.push('-to', String(end));
  return [...args, '-i', file];
}

function videoTrimArgs(webm) {
  // Stream copy snaps to an earlier keyframe and can include unwanted footage.
  return webm
    ? ['-c:v', 'libvpx', '-deadline', 'realtime', '-c:a', 'libopus']
    : ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-c:a', 'aac', '-movflags', '+faststart'];
}

async function convertFiles(ffmpeg, inputs, args, output) {
  try {
    for (const [name, bytes] of inputs) await ffmpeg.writeFile(name, bytes);
    const exitCode = await ffmpeg.exec([...args, output]);
    if (exitCode !== 0) throw new Error('Conversion failed. Try another format.');
    const converted = await ffmpeg.readFile(output);
    if (!converted.byteLength) throw new Error('Conversion produced an empty file.');
    return converted;
  } finally {
    const files = [...inputs.map(([name]) => name), output];
    await Promise.allSettled(files.map(name => ffmpeg.deleteFile(name)));
  }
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

  const [ffmpeg, videoBytes, audioBytes] = await Promise.all([
    getFFmpeg(),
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

  const args = [
    ...inputArgs(inVideo, trimStart, trimEnd),
    ...inputArgs(inAudio, trimStart, trimEnd),
    '-map', '0:v:0', '-map', '1:a:0',
  ];
  if (trimStart != null || trimEnd != null) {
    args.push(...videoTrimArgs(isWebmPair));
  } else if (isWebmPair) {
    args.push('-c', 'copy');
  } else if (vExt === 'mp4' && aExt === 'webm') {
    args.push('-c:v', 'copy', '-c:a', 'aac', '-movflags', '+faststart');
  } else {
    args.push('-c', 'copy', '-movflags', '+faststart');
  }
  args.push('-shortest');
  const data = await convertFiles(ffmpeg, [[inVideo, videoBytes], [inAudio, audioBytes]], args, outFile);

  onPercent(100);
  triggerBlobDownload(data, outMime, sanitizeDownloadFilename(title, outExt));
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

  const [ffmpeg, bytes] = await Promise.all([getFFmpeg(), fetchStreamChunked(mediaUrl, (l, t) => {
    const ratio = l / Math.max(1, t);
    onPercent(Math.min(85, Math.max(5, Math.round(5 + ratio * 80))));
  })]);

  onProgress('Trimming clip in browser...');
  onPercent(90);

  const cleanExt = ['mp4', 'webm', 'm4a', 'mp3', 'ogg', 'wav'].includes(ext) ? ext : 'mp4';
  const inFile = `in_clip.${cleanExt}`;
  const outFile = `out_clip.${cleanExt}`;
  const args = inputArgs(inFile, trimStart, trimEnd);
  if (mimeType.startsWith('video/')) {
    args.push(...videoTrimArgs(cleanExt === 'webm'));
  } else {
    args.push('-vn', '-c:a', 'copy');
  }
  const data = await convertFiles(ffmpeg, [[inFile, bytes]], args, outFile);

  onPercent(100);
  triggerBlobDownload(data, mimeType, sanitizeDownloadFilename(title, cleanExt));
}

export async function extractMp3InBrowser({
  mediaUrl,
  inputExt = 'mp4',
  bitrate = '192k',
  title = 'downhere_audio',
  trimStart = null,
  trimEnd = null,
  onProgress = () => {},
  onPercent = () => {},
}) {
  onProgress('Downloading stream for MP3 conversion...');
  onPercent(5);

  const [ffmpeg, bytes] = await Promise.all([getFFmpeg(), fetchStreamChunked(mediaUrl, (l, t) => {
    const ratio = l / Math.max(1, t);
    onPercent(Math.min(68, Math.max(5, Math.round(5 + ratio * 63))));
  })]);

  onProgress('Converting to MP3...');
  onPercent(70);

  const cleanExt = ['mp4', 'webm', 'm4a', 'mp3', 'ogg', 'wav'].includes(inputExt) ? inputExt : 'mp4';
  const inFile = `in_audio_src.${cleanExt}`;
  const outFile = 'out_audio.mp3';

  const progressHandler = ({ progress }) => {
    if (typeof progress === 'number' && progress >= 0 && progress <= 1) {
      onPercent(Math.min(96, Math.round(70 + progress * 26)));
    }
  };
  ffmpeg.on('progress', progressHandler);

  const args = [
    ...inputArgs(inFile, trimStart, trimEnd),
    '-vn', '-acodec', 'libmp3lame', '-b:a', bitrate, '-ar', '44100',
  ];
  let data;
  try {
    data = await convertFiles(ffmpeg, [[inFile, bytes]], args, outFile);
  } finally {
    ffmpeg.off('progress', progressHandler);
  }

  onPercent(100);
  triggerBlobDownload(data, 'audio/mpeg', sanitizeDownloadFilename(title, 'mp3'));
}
