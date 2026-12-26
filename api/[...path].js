import { openStream, pipeResponse, readLimited } from './_lib/streams.js';
import {
  MAX_JSON_BYTES,
  MAX_ZIP_ITEMS,
  MAX_ZIP_ITEM_BYTES,
  MAX_ZIP_TOTAL_BYTES,
  setCors,
  sanitizeFilename,
  setDownloadHeaders,
  validatePublicUrl,
  safeFetch,
  checkRateLimit,
} from './_lib/security.js';
import {
  VR_UA,
  ANDROID_UA,
  IOS_UA,
  BROWSER_UA,
  decodeHtmlEntities,
  timedTextXmlToSrt,
  extractMetaTags,
  extractMetaTag,
  unescapeJsonString,
} from './_lib/utils.js';
import { buildStoreZip } from './_lib/zip.js';

export const config = {
  maxDuration: 60,
};

// Warm-instance cache to speed up immediate /api/download after /api/extract
const extractCache = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000;

function parseYouTubeId(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (matchesHost(host, 'youtu.be')) {
      const seg = u.pathname.split('/').filter(Boolean)[0];
      if (seg && /^[A-Za-z0-9_-]{11}$/.test(seg)) return seg;
    }
    if (matchesHost(host, 'youtube.com', 'youtube-nocookie.com')) {
      const v = u.searchParams.get('v');
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
      const parts = u.pathname.split('/').filter(Boolean);
      for (const prefix of ['shorts', 'embed', 'live', 'v']) {
        const idx = parts.indexOf(prefix);
        if (idx !== -1 && parts[idx + 1] && /^[A-Za-z0-9_-]{11}$/.test(parts[idx + 1])) {
          return parts[idx + 1];
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

function matchesHost(host, ...domains) {
  return domains.some((domain) => host === domain || host.endsWith('.' + domain));
}

function detectPlatform(rawUrl) {
  const host = new URL(rawUrl).hostname.toLowerCase();
  if (matchesHost(host, 'youtube.com', 'youtube-nocookie.com', 'youtu.be')) return 'youtube';
  if (matchesHost(host, 'tiktok.com')) return 'tiktok';
  if (matchesHost(host, 'pin.it') || /(^|\.)pinterest\.(?:[a-z]{2,3}|com?\.[a-z]{2})$/.test(host)) return 'pinterest';
  if (matchesHost(host, 'facebook.com', 'fb.watch', 'fb.com')) return 'facebook';
  if (matchesHost(host, 'instagram.com', 'instagr.am')) return 'instagram';
  if (matchesHost(host, 'x.com', 'twitter.com', 'fxtwitter.com', 'vxtwitter.com')) return 'twitter';
  return 'universal';
}

async function fetchYouTubeEmbedContext(videoId) {
  let apiKey = '';
  let visitorData = '';
  try {
    const embRes = await fetch(`https://www.youtube.com/embed/${videoId}`, {
      headers: { 'User-Agent': BROWSER_UA, Referer: 'https://www.google.com/' },
      signal: AbortSignal.timeout(5000),
    });
    if (embRes.ok) {
      const embHtml = await embRes.text();
      apiKey = embHtml.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1] || '';
      visitorData =
        embHtml.match(/"VISITOR_DATA":"([^"]+)"/)?.[1] ||
        embHtml.match(/"visitorData":"([^"]+)"/)?.[1] ||
        '';
    }
  } catch {
    // Ignore embed fetch error and try watch page
  }

  if (!visitorData) {
    try {
      const res = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
        headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en-US,en;q=0.9' },
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const html = await res.text();
        visitorData = html.match(/"visitorData":"([^"]+)"/)?.[1] || '';
        if (!apiKey) apiKey = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1] || '';
      }
    } catch {
      // Ignore watch fetch error
    }
  }
  return { apiKey, visitorData };
}

async function fetchInnertubePlayer(videoId, clientConfig, userAgent, { visitorData = '', apiKey = '' } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': userAgent,
  };
  if (visitorData) headers['X-Goog-Visitor-Id'] = visitorData;
  const endpoint = `https://www.youtube.com/youtubei/v1/player?prettyPrint=false${apiKey ? `&key=${encodeURIComponent(apiKey)}` : ''}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      videoId,
      context: { client: visitorData ? { ...clientConfig, visitorData } : clientConfig },
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) return null;
  return res.json();
}

async function extractYouTube(rawUrl) {
  const videoId = parseYouTubeId(rawUrl);
  if (!videoId) {
    throw new Error('Could not extract a valid YouTube video ID from this URL.');
  }

  const { apiKey, visitorData } = await fetchYouTubeEmbedContext(videoId);

  const [iosData, vrData, androidData] = await Promise.all([
    fetchInnertubePlayer(
      videoId,
      {
        clientName: 'IOS',
        clientVersion: '20.10.4',
        deviceMake: 'Apple',
        deviceModel: 'iPhone16,2',
        osName: 'iPhone',
        osVersion: '18.3.2.22D82',
      },
      IOS_UA,
      { visitorData, apiKey }
    ).catch(() => null),
    fetchInnertubePlayer(
      videoId,
      {
        clientName: 'ANDROID_VR',
        clientVersion: '1.65.10',
        deviceMake: 'Oculus',
        deviceModel: 'Quest 3',
        androidSdkVersion: 32,
        osName: 'Android',
        osVersion: '12L',
      },
      VR_UA,
      { visitorData }
    ).catch(() => null),
    fetchInnertubePlayer(
      videoId,
      {
        clientName: 'ANDROID',
        clientVersion: '20.10.38',
        androidSdkVersion: 30,
        osName: 'Android',
        osVersion: '11',
      },
      ANDROID_UA,
      { visitorData }
    ).catch(() => null),
  ]);

  const hasStreams = (d) =>
    d?.playabilityStatus?.status === 'OK' &&
    Boolean(d?.streamingData?.adaptiveFormats?.length || d?.streamingData?.formats?.length);

  const primary = hasStreams(iosData)
    ? iosData
    : hasStreams(vrData)
      ? vrData
      : hasStreams(androidData)
        ? androidData
        : iosData || vrData || androidData;
  const primaryUa = primary === iosData ? IOS_UA : primary === androidData ? ANDROID_UA : VR_UA;

  const details = primary?.videoDetails || {};
  let title = details.title || '';
  let author = details.author || '';
  const duration = details.lengthSeconds ? Number(details.lengthSeconds) : null;

  if (!title) {
    try {
      const oe = await fetch(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`,
        { signal: AbortSignal.timeout(5000) }
      );
      if (oe.ok) {
        const oj = await oe.json();
        title = oj.title || title;
        author = oj.author_name || author;
      }
    } catch {
      // Ignore oembed fallback errors
    }
  }

  const thumbnail = `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;

  // Progressive muxed stream (has both audio + video) from ANDROID or VR client
  const androidProg = (androidData?.streamingData?.formats || []).find((f) => f.url);
  const vrProg = (vrData?.streamingData?.formats || []).find((f) => f.url);
  const adaptiveFormats = primary?.streamingData?.adaptiveFormats || [];

  // Map video formats per short-side height (handles both 16:9 landscape and 9:16 portrait Shorts)
  const byHeight = new Map();
  for (const f of adaptiveFormats) {
    if (!f.url || !f.mimeType?.startsWith('video/')) continue;
    const qLabelMatch = String(f.qualityLabel || '').match(/^(\d{3,4})p/);
    const shortSide =
      f.width && f.height ? Math.min(Number(f.width), Number(f.height)) : Number(f.height || 0);
    const h = qLabelMatch ? Number(qLabelMatch[1]) : shortSide;
    if (![2160, 1440, 1080, 720, 480, 360].includes(h)) continue;
    const isMp4 = f.mimeType.startsWith('video/mp4');
    const isAvc = f.mimeType.includes('avc1');
    const score = (isAvc ? 30 : isMp4 ? 20 : 10) + (f.fps >= 50 ? 2 : 0);
    const existing = byHeight.get(h);
    if (!existing || score > existing._score) {
      byHeight.set(h, {
        format_id: String(f.itag),
        quality: `${h}p`,
        label: h >= 2160 ? '4K (2160p)' : `${h}p`,
        ext: isMp4 ? 'mp4' : 'webm',
        filesize: f.contentLength ? Number(f.contentLength) : null,
        url: f.url,
        ua: primaryUa,
        muxed: false,
        default: false,
        _score: score,
      });
    }
  }

  // Ensure 360p progressive MP4 (with audio) is represented nicely
  if (androidProg?.url) {
    byHeight.set(360, {
      format_id: String(androidProg.itag || 18),
      quality: '360p',
      label: '360p (MP4 + Audio)',
      ext: 'mp4',
      filesize: androidProg.contentLength ? Number(androidProg.contentLength) : null,
      url: androidProg.url,
      ua: ANDROID_UA,
      muxed: true,
      default: false,
      _score: 100,
    });
  } else if (vrProg?.url && !byHeight.has(360)) {
    byHeight.set(360, {
      format_id: String(vrProg.itag || 18),
      quality: '360p',
      label: '360p (MP4 + Audio)',
      ext: 'mp4',
      filesize: vrProg.contentLength ? Number(vrProg.contentLength) : null,
      url: vrProg.url,
      ua: VR_UA,
      muxed: true,
      default: false,
      _score: 90,
    });
  }

  const videoFormats = Array.from(byHeight.entries())
    .sort((a, b) => b[0] - a[0])
    .map(([, v]) => {
      const { _score, ...clean } = v;
      return clean;
    });

  // Mark default quality = 1080p if present, else highest <= 1080p
  if (videoFormats.length > 0) {
    const exact1080 = videoFormats.find((v) => v.quality === '1080p');
    const under1080 = videoFormats.find((v) => parseInt(v.quality, 10) <= 1080);
    (exact1080 || under1080 || videoFormats[0]).default = true;
  }

  // Audio formats: prefer ANDROID or IOS adaptive streams, fallback to primary
  const androidAdaptive =
    androidData?.playabilityStatus?.status === 'OK' ? androidData?.streamingData?.adaptiveFormats || [] : [];
  const iosAdaptive =
    iosData?.playabilityStatus?.status === 'OK' ? iosData?.streamingData?.adaptiveFormats || [] : [];
  let audioPool = adaptiveFormats;
  let audioUa = primaryUa;
  if (androidAdaptive.some((f) => f.url && f.mimeType?.startsWith('audio/'))) {
    audioPool = androidAdaptive;
    audioUa = ANDROID_UA;
  } else if (iosAdaptive.some((f) => f.url && f.mimeType?.startsWith('audio/'))) {
    audioPool = iosAdaptive;
    audioUa = IOS_UA;
  }

  const audioFormats = [];
  const audioMp4High = audioPool
    .filter((f) => f.url && f.mimeType?.startsWith('audio/mp4'))
    .sort((a, b) => (b.averageBitrate || 0) - (a.averageBitrate || 0))[0];
  const audioWebmHigh = audioPool
    .filter((f) => f.url && f.mimeType?.startsWith('audio/webm'))
    .sort((a, b) => (b.averageBitrate || 0) - (a.averageBitrate || 0))[0];

  if (audioMp4High) {
    const kbps = Math.round((audioMp4High.averageBitrate || 128000) / 1000);
    audioFormats.push({
      format_id: String(audioMp4High.itag || 140),
      quality: 'Audio M4A',
      label: `Audio M4A (${kbps}k)`,
      ext: 'm4a',
      bitrate: `${kbps}k`,
      filesize: audioMp4High.contentLength ? Number(audioMp4High.contentLength) : null,
      url: audioMp4High.url,
      ua: audioUa,
      default: true,
    });
  }
  if (audioWebmHigh) {
    audioFormats.push({
      format_id: String(audioWebmHigh.itag || 251),
      quality: 'Audio WebM',
      label: 'Audio Opus',
      ext: 'webm',
      bitrate: `${Math.round((audioWebmHigh.averageBitrate || 128000) / 1000)}k`,
      filesize: audioWebmHigh.contentLength ? Number(audioWebmHigh.contentLength) : null,
      url: audioWebmHigh.url,
      ua: audioUa,
      default: !audioMp4High,
    });
  }

  // Subtitles
  const tracks = primary?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  const seenLangs = new Set();
  const subtitles = [];
  for (const t of tracks) {
    const lang = t.languageCode;
    if (!lang || seenLangs.has(lang) || !t.baseUrl) continue;
    seenLangs.add(lang);
    const label = t.name?.simpleText || t.name?.runs?.[0]?.text || lang;
    subtitles.push({
      lang,
      label,
      ext: 'srt',
      url: t.baseUrl,
    });
  }

async function fetchYouTubeSubtitlesFromWatch(videoId) {
  try {
    const res = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return [];
    const html = await res.text();
    const m = html.match(/"captionTracks":(\[.*?\])(?:,"audioTracks"|,"translationLanguages"|,"defaultAudioTrackIndex")/);
    if (!m) return [];
    const tracks = JSON.parse(m[1]);
    const seen = new Set();
    const subs = [];
    for (const t of tracks) {
      const lang = t.languageCode;
      if (!lang || seen.has(lang) || !t.baseUrl) continue;
      seen.add(lang);
      subs.push({
        lang,
        label: t.name?.simpleText || t.name?.runs?.[0]?.text || lang,
        ext: 'srt',
        url: t.baseUrl,
      });
    }
    return subs;
  } catch {
    return [];
  }
}

async function fetchYouTubeCliptoFallback(rawUrl, videoId) {
  const [res, watchSubs] = await Promise.all([
    fetch('https://www.clipto.com/api/youtube', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': BROWSER_UA },
      body: JSON.stringify({ url: `https://www.youtube.com/watch?v=${videoId}` }),
      signal: AbortSignal.timeout(10000),
    }).catch(() => null),
    fetchYouTubeSubtitlesFromWatch(videoId),
  ]);
  if (!res || !res.ok) return null;
  const data = await res.json().catch(() => null);
  if (!data?.success || !Array.isArray(data.medias) || data.medias.length === 0) return null;
  if (/^unknown\s+\w+.*id\b/i.test(String(data.title || ''))) return null;

  const byHeight = new Map();
  for (const m of data.medias) {
    if (m.type !== 'video' || !m.url) continue;
    const qMatch = String(m.quality || '').match(/(\d{3,4})p/);
    const shortSide =
      m.width && m.height ? Math.min(Number(m.width), Number(m.height)) : m.height ? Number(m.height) : null;
    const h = qMatch ? Number(qMatch[1]) : shortSide;
    if (!h || ![2160, 1440, 1080, 720, 480, 360].includes(h)) continue;
    const isMuxed = Boolean(m.is_audio);
    const isMp4 = String(m.quality || '').toLowerCase().includes('mp4') || isMuxed;
    const isAvc = String(m.quality || '').toLowerCase().includes('avc1') || isMuxed;
    const score = (isMuxed ? 100 : 0) + (isAvc ? 30 : isMp4 ? 20 : 10);
    const existing = byHeight.get(h);
    if (!existing || score > existing._score) {
      byHeight.set(h, {
        format_id: `clipto-${h}-${isMuxed ? 'muxed' : 'vid'}`,
        quality: `${h}p`,
        label: isMuxed ? `${h}p (MP4 + Audio)` : h >= 2160 ? '4K (2160p)' : `${h}p`,
        ext: isMp4 ? 'mp4' : 'webm',
        filesize: null,
        url: m.url,
        ua: BROWSER_UA,
        muxed: isMuxed,
        default: false,
        _score: score,
      });
    }
  }

  const videoFormats = Array.from(byHeight.entries())
    .sort((a, b) => b[0] - a[0])
    .map(([, v]) => {
      const { _score, ...clean } = v;
      return clean;
    });
  if (videoFormats.length > 0) {
    const exact1080 = videoFormats.find((v) => v.quality === '1080p');
    const under1080 = videoFormats.find((v) => parseInt(v.quality, 10) <= 1080);
    (exact1080 || under1080 || videoFormats[0]).default = true;
  }

  const audioFormats = [];
  const bestM4a = data.medias.find((m) => m.type === 'audio' && String(m.quality || '').includes('m4a') && !String(m.quality).includes('DRC') && m.url)
    || data.medias.find((m) => m.type === 'audio' && String(m.quality || '').includes('m4a') && m.url);
  const bestOpus = data.medias.find((m) => m.type === 'audio' && String(m.quality || '').includes('opus') && !String(m.quality).includes('DRC') && m.url);
  if (bestM4a) {
    audioFormats.push({
      format_id: 'clipto-m4a',
      quality: 'Audio M4A',
      label: 'Audio M4A (128k)',
      ext: 'm4a',
      bitrate: '128k',
      filesize: null,
      url: bestM4a.url,
      ua: BROWSER_UA,
      default: true,
    });
  }
  if (bestOpus) {
    audioFormats.push({
      format_id: 'clipto-opus',
      quality: 'Audio WebM',
      label: 'Audio Opus',
      ext: 'webm',
      bitrate: '128k',
      filesize: null,
      url: bestOpus.url,
      ua: BROWSER_UA,
      default: !bestM4a,
    });
  }

  if (videoFormats.length === 0 && audioFormats.length === 0) return null;

  const probeUrl = videoFormats[0]?.url || audioFormats[0]?.url;
  if (probeUrl) {
    const probeRes = await safeFetch(probeUrl, {
      headers: { 'User-Agent': BROWSER_UA, Range: 'bytes=0-0' },
      signal: AbortSignal.timeout(4000),
    }).catch(() => null);
    await probeRes?.body?.cancel();
    if (!probeRes || (probeRes.status !== 200 && probeRes.status !== 206)) {
      return null;
    }
  }

  const previewFmtId =
    videoFormats.find((v) => v.muxed)?.format_id ||
    videoFormats.find((v) => v.ext === 'mp4' && parseInt(v.quality, 10) <= 720)?.format_id ||
    videoFormats.find((v) => v.ext === 'mp4')?.format_id ||
    videoFormats[0]?.format_id;
  const previewUrl = previewFmtId
    ? `/api/download?url=${encodeURIComponent(rawUrl)}&media_type=video&format_id=${encodeURIComponent(previewFmtId)}&inline=1`
    : null;

  return {
    status: 'success',
    platform: 'youtube',
    type: 'video',
    title: data.title || `YouTube Video (${videoId})`,
    author: data.author || 'YouTube',
    thumbnail: data.thumbnail || `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`,
    duration: data.duration ? Number(data.duration) : null,
    previewUrl,
    formats: { video: videoFormats, audio: audioFormats },
    photos: [],
    subtitles: watchSubs,
    capabilities: { canTrim: false, canSelectQuality: videoFormats.length > 1, hasSubtitles: watchSubs.length > 0 },
  };
}

  const playStatus = primary?.playabilityStatus?.status;
  if (videoFormats.length === 0 && audioFormats.length === 0) {
    const cliptoResult = await fetchYouTubeCliptoFallback(rawUrl, videoId);
    if (cliptoResult) return cliptoResult;

    const rawReason =
      primary?.playabilityStatus?.reason ||
      (playStatus ? `YouTube status: ${playStatus}` : 'YouTube stream extraction blocked by upstream.');
    if (/sign in|not a bot|login_required/i.test(rawReason) || playStatus === 'LOGIN_REQUIRED') {
      throw new Error(
        'YouTube blocked cloud extraction for this video (bot protection). Try another video or run the local server (run_app.py).'
      );
    }
    throw new Error(rawReason);
  }

  if (subtitles.length === 0) {
    const watchSubs = await fetchYouTubeSubtitlesFromWatch(videoId);
    subtitles.push(...watchSubs);
  }

  // Use same-origin proxy for YouTube preview so googlevideo IP lock works from any phone
  const previewFmtId =
    androidProg?.itag ||
    videoFormats.find((v) => v.muxed)?.format_id ||
    videoFormats.find((v) => v.ext === 'mp4' && parseInt(v.quality, 10) <= 720)?.format_id ||
    videoFormats.find((v) => v.ext === 'mp4')?.format_id ||
    videoFormats[0]?.format_id;
  const previewUrl = previewFmtId
    ? `/api/download?url=${encodeURIComponent(rawUrl)}&media_type=video&format_id=${encodeURIComponent(previewFmtId)}&inline=1`
    : null;

  return {
    status: 'success',
    platform: 'youtube',
    type: 'video',
    title: title || `YouTube Video (${videoId})`,
    author: author || 'YouTube',
    thumbnail,
    duration,
    previewUrl,
    formats: {
      video: videoFormats,
      audio: audioFormats,
    },
    photos: [],
    subtitles,
    capabilities: {
      canTrim: false,
      canSelectQuality: videoFormats.length > 0,
      hasSubtitles: subtitles.length > 0,
    },
    _internal: {
      videoId,
      fallbackThumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      progressiveFallback: androidProg
        ? { url: androidProg.url, ua: ANDROID_UA, ext: 'mp4' }
        : null,
    },
  };
}

async function extractTikTok(rawUrl) {
  const apiRes = await fetch(
    `https://www.tikwm.com/api/?url=${encodeURIComponent(rawUrl)}&hd=1`,
    {
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(12000),
    }
  ).catch(() => null);
  const json = apiRes?.ok ? await apiRes.json().catch(() => null) : null;
  if (json?.code !== 0 || !json?.data) {
    const cliptoTt = await fetchCliptoSocialFallback(rawUrl, 'tiktok');
    if (cliptoTt) return cliptoTt;
    throw new Error(json?.msg || (apiRes ? `TikTok extractor returned HTTP ${apiRes.status}.` : 'Could not extract this TikTok link.'));
  }
  const d = { ...json.data };
  for (const key of ['origin_cover', 'cover', 'music', 'play', 'hdplay']) {
    if (d[key]) d[key] = new URL(d[key], 'https://www.tikwm.com').href;
  }
  const title = (d.title || '').trim() || `TikTok by ${d.author?.nickname || d.author?.unique_id || 'Creator'}`;
  const author = d.author?.nickname || d.author?.unique_id || 'TikTok';
  const thumbnail = d.origin_cover || d.cover || '';
  const duration = d.duration ? Number(d.duration) : null;

  const audioFormats = [];
  if (d.music) {
    audioFormats.push({
      format_id: 'mp3',
      quality: 'Audio MP3',
      label: 'Original Sound (MP3)',
      ext: 'mp3',
      bitrate: '128k',
      url: d.music,
      ua: BROWSER_UA,
      default: true,
    });
  }

  // Photo slideshow / carousel
  if (Array.isArray(d.images) && d.images.length > 0) {
    const photos = d.images.map((imgUrl, idx) => ({
      index: idx,
      url: new URL(imgUrl, 'https://www.tikwm.com').href,
      ext: 'jpg',
      label: `Photo ${idx + 1}`,
    }));
    return {
      status: 'success',
      platform: 'tiktok',
      type: photos.length > 1 ? 'album' : 'photo',
      title,
      author,
      thumbnail: thumbnail || photos[0].url,
      duration,
      previewUrl: null,
      formats: {
        video: [],
        audio: audioFormats,
      },
      photos,
      subtitles: [],
      capabilities: {
        canTrim: false,
        canSelectQuality: false,
        hasSubtitles: false,
      },
    };
  }

  // Watermark-free video streams ONLY (never wmplay)
  const videoFormats = [];
  if (d.hdplay) {
    videoFormats.push({
      format_id: 'hdplay',
      quality: '1080p',
      label: '1080p HD (No Watermark)',
      ext: 'mp4',
      filesize: d.hd_size ? Number(d.hd_size) : null,
      url: d.hdplay,
      ua: BROWSER_UA,
      default: true,
      watermarkFree: true,
    });
  }
  if (d.play && d.play !== d.hdplay) {
    videoFormats.push({
      format_id: 'play',
      quality: '720p',
      label: '720p (No Watermark)',
      ext: 'mp4',
      filesize: d.size ? Number(d.size) : null,
      url: d.play,
      ua: BROWSER_UA,
      default: videoFormats.length === 0,
      watermarkFree: true,
    });
  }

  if (videoFormats.length === 0) {
    throw new Error('No watermark-free video stream found for this TikTok post.');
  }

  return {
    status: 'success',
    platform: 'tiktok',
    type: 'video',
    title,
    author,
    thumbnail,
    duration,
    previewUrl: d.play || d.hdplay,
    formats: {
      video: videoFormats,
      audio: audioFormats,
    },
    photos: [],
    subtitles: [],
    capabilities: {
      canTrim: false,
      canSelectQuality: videoFormats.length > 1,
      hasSubtitles: false,
    },
  };
}

async function extractPinterest(rawUrl) {
  const res = await safeFetch(rawUrl, {
    headers: {
      'User-Agent': BROWSER_UA,
      'Accept-Language': 'en-US,en;q=0.9',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    throw new Error(`Pinterest returned HTTP ${res.status}.`);
  }
  const html = await res.text();
  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  const title = decodeHtmlEntities(titleMatch?.[1] || 'Pinterest Pin').replace(/\s*\|\s*Pinterest.*$/i, '').trim();

  // Check for pin video first
  const mp4Matches = html.match(/https:\/\/v1\.pinimg\.com\/videos\/[^"'\s\\]+\.mp4/g);
  if (mp4Matches && mp4Matches.length > 0) {
    const mp4Url = mp4Matches[0].replace(/\\u002F/g, '/');
    const thumbMatch = html.match(/https:\/\/i\.pinimg\.com\/[^"'\s\\]+\.(?:jpg|jpeg|png|webp)/i);
    return {
      status: 'success',
      platform: 'pinterest',
      type: 'video',
      title,
      author: 'Pinterest',
      thumbnail: thumbMatch ? thumbMatch[0] : '',
      duration: null,
      previewUrl: mp4Url,
      formats: {
        video: [
          {
            format_id: 'best',
            quality: '1080p',
            label: 'Original MP4',
            ext: 'mp4',
            url: mp4Url,
            ua: BROWSER_UA,
            default: true,
          },
        ],
        audio: [],
      },
      photos: [],
      subtitles: [],
      capabilities: {
        canTrim: false,
        canSelectQuality: false,
        hasSubtitles: false,
      },
    };
  }

  // Check for GIF or high-resolution original image
  const origMatches = html.match(/https:\/\/i\.pinimg\.com\/originals\/[^"'\s\\)]+\.(?:gif|jpg|jpeg|png|webp)/gi);
  let bestImg = origMatches?.[0];
  if (!bestImg) {
    const sized = html.match(/https:\/\/i\.pinimg\.com\/(?:736x|564x|474x)\/[^"'\s\\)]+\.(?:gif|jpg|jpeg|png|webp)/i);
    if (sized) {
      bestImg = sized[0].replace(/\/(?:736x|564x|474x)\//, '/originals/');
    }
  }
  if (!bestImg) {
    const ogImg = html.match(/property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
    bestImg = ogImg?.[1];
  }

  if (!bestImg) {
    throw new Error('Could not find downloadable media on this Pinterest pin.');
  }

  const extMatch = bestImg.match(/\.([a-z0-9]{3,4})(?:\?|$)/i);
  const ext = extMatch ? extMatch[1].toLowerCase() : 'jpg';
  return {
    status: 'success',
    platform: 'pinterest',
    type: 'photo',
    title,
    author: 'Pinterest',
    thumbnail: bestImg,
    duration: null,
    previewUrl: null,
    formats: { video: [], audio: [] },
    photos: [{ index: 0, url: bestImg, ext, label: `Original ${ext.toUpperCase()}` }],
    subtitles: [],
    capabilities: { canTrim: false, canSelectQuality: false, hasSubtitles: false },
  };
}

async function extractGeneric(rawUrl) {
  // A successful HEAD has no body, so Open Graph metadata requires a GET.
  const res = await safeFetch(rawUrl, {
    headers: { 'User-Agent': BROWSER_UA },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error('Media source returned HTTP ' + res.status);
  }
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('text/html')) await res.body?.cancel();
  const source = new URL(res.url || rawUrl);
  const host = source.hostname;
  const encodedName = source.pathname.split('/').pop() || host;
  let rawBaseName;
  try {
    rawBaseName = decodeURIComponent(encodedName);
  } catch {
    rawBaseName = encodedName;
  }
  const baseName = rawBaseName.replace(/\.(?:mp4|webm|mp3|m4a|ogg|wav|jpg|jpeg|png|gif|webp)$/i, '') || host;

  if (ct.startsWith('image/')) {
    const ext = ct.split('/')[1]?.split(';')[0]?.replace('jpeg', 'jpg') || 'jpg';
    return {
      status: 'success',
      platform: 'universal',
      type: 'photo',
      title: baseName,
      author: host,
      thumbnail: rawUrl,
      duration: null,
      previewUrl: null,
      formats: { video: [], audio: [] },
      photos: [{ index: 0, url: rawUrl, ext, label: `Original ${ext.toUpperCase()}` }],
      subtitles: [],
      capabilities: { canTrim: false, canSelectQuality: false, hasSubtitles: false },
    };
  }

  if (ct.startsWith('audio/')) {
    const ext = ct.includes('ogg') ? 'ogg' : ct.includes('wav') ? 'wav' :
      ct.includes('webm') ? 'webm' : ct.includes('mp4') ? 'm4a' : 'mp3';
    return {
      status: 'success',
      platform: 'universal',
      type: 'audio',
      title: baseName,
      author: host,
      thumbnail: '',
      duration: null,
      previewUrl: rawUrl,
      formats: {
        video: [],
        audio: [{ format_id: ext, quality: `Audio ${ext.toUpperCase()}`, ext, url: rawUrl, ua: BROWSER_UA, default: true }],
      },
      photos: [],
      subtitles: [],
      capabilities: { canTrim: false, canSelectQuality: false, hasSubtitles: false },
    };
  }

  if (ct.startsWith('video/')) {
    const ext = ct.includes('webm') ? 'webm' : 'mp4';
    return {
      status: 'success',
      platform: 'universal',
      type: 'video',
      title: baseName,
      author: host,
      thumbnail: '',
      duration: null,
      previewUrl: rawUrl,
      formats: {
        video: [{ format_id: 'best', quality: 'Original', ext, url: rawUrl, ua: BROWSER_UA, default: true }],
        audio: [],
      },
      photos: [],
      subtitles: [],
      capabilities: { canTrim: false, canSelectQuality: false, hasSubtitles: false },
    };
  }

  if (ct.includes('text/html')) {
    const html = (await readLimited(res, 4 * 1024 * 1024)).toString('utf8');
    const ogTitle = extractMetaTag(html, 'og:title');
    const mediaTag = (...names) => {
      const address = names.map((name) => extractMetaTag(html, name)).find(Boolean);
      return address ? validatePublicUrl(new URL(address, source).href) : '';
    };
    const ogVideo = mediaTag('og:video:secure_url', 'og:video:url', 'og:video');
    const ogImg = mediaTag('og:image:secure_url', 'og:image:url', 'og:image');
    if (ogVideo) {
      return {
        status: 'success',
        platform: 'universal',
        type: 'video',
        title: ogTitle || host,
        author: host,
        thumbnail: ogImg || '',
        duration: null,
        previewUrl: ogVideo,
        formats: {
          video: [{ format_id: 'best', quality: 'Original', ext: 'mp4', url: ogVideo, ua: BROWSER_UA, default: true }],
          audio: [],
        },
        photos: [],
        subtitles: [],
        capabilities: { canTrim: false, canSelectQuality: false, hasSubtitles: false },
      };
    }
    if (ogImg) {
      return {
        status: 'success',
        platform: 'universal',
        type: 'photo',
        title: ogTitle || host,
        author: host,
        thumbnail: ogImg,
        duration: null,
        previewUrl: null,
        formats: { video: [], audio: [] },
        photos: [{ index: 0, url: ogImg, ext: 'jpg', label: 'Original Image' }],
        subtitles: [],
        capabilities: { canTrim: false, canSelectQuality: false, hasSubtitles: false },
      };
    }
  }

  throw new Error('Could not find direct video, audio, or image media on that URL.');
}

async function fetchCliptoSocialFallback(rawUrl, platform) {
  const res = await fetch('https://www.clipto.com/api/youtube', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': BROWSER_UA },
    body: JSON.stringify({ url: rawUrl }),
    signal: AbortSignal.timeout(10000),
  }).catch(() => null);
  if (!res || !res.ok) return null;
  const data = await res.json().catch(() => null);
  if (!data?.success || !Array.isArray(data.medias) || data.medias.length === 0) return null;
  if (/^unknown\s+\w+.*id\b/i.test(String(data.title || ''))) return null;

  const videos = data.medias.filter((m) => (m.type === 'video' || !m.type) && m.url && !/\.(?:jpg|jpeg|png|webp)(?:\?|$)/i.test(m.url));
  const images = data.medias.filter((m) => m.type === 'image' && m.url);

  if (videos.length > 0) {
    const videoFormats = videos.map((v, idx) => ({
      format_id: `clipto-${idx}`,
      quality: v.quality || (idx === 0 ? 'HD' : 'SD'),
      label: v.quality ? `${String(v.quality).toUpperCase()} (MP4)` : idx === 0 ? 'HD (MP4)' : 'SD (MP4)',
      ext: 'mp4',
      url: v.url,
      ua: BROWSER_UA,
      muxed: true,
      default: idx === 0,
    }));
    return {
      status: 'success',
      platform,
      type: 'video',
      title: data.title || `${platform[0].toUpperCase() + platform.slice(1)} Video`,
      author: data.author || platform[0].toUpperCase() + platform.slice(1),
      thumbnail: data.thumbnail || '',
      duration: data.duration ? Math.round(Number(data.duration) / (Number(data.duration) > 3600 ? 1000 : 1)) : null,
      previewUrl: videoFormats[0].url,
      formats: { video: videoFormats, audio: [] },
      photos: [],
      subtitles: [],
      capabilities: { canTrim: false, canSelectQuality: videoFormats.length > 1, hasSubtitles: false },
    };
  }

  if (images.length > 0) {
    const photos = images.map((img, idx) => ({
      index: idx,
      url: img.url,
      ext: 'jpg',
      label: `Photo ${idx + 1}`,
    }));
    return {
      status: 'success',
      platform,
      type: photos.length > 1 ? 'album' : 'photo',
      title: data.title || `${platform[0].toUpperCase() + platform.slice(1)} Post`,
      author: data.author || platform[0].toUpperCase() + platform.slice(1),
      thumbnail: data.thumbnail || photos[0].url,
      duration: null,
      previewUrl: null,
      formats: { video: [], audio: [] },
      photos,
      subtitles: [],
      capabilities: { canTrim: false, canSelectQuality: false, hasSubtitles: false },
    };
  }

  return null;
}

async function extractFacebook(rawUrl) {
  const normalizedUrl = rawUrl
    .replace(/^https?:\/\/(?:m|mbasic|mobile|touch)\.facebook\.com\b/i, 'https://www.facebook.com')
    .replace(/^https?:\/\/(?:www\.)?fb\.com\b/i, 'https://www.facebook.com');

  const [navRes, botRes] = await Promise.allSettled([
    safeFetch(normalizedUrl, {
      method: 'GET',
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(10000),
    }).then(async (r) => ({ html: r.ok ? await r.text() : '', finalUrl: r.url || normalizedUrl })),
    safeFetch(normalizedUrl, {
      method: 'GET',
      headers: { 'User-Agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)' },
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
    }).then((r) => (r.ok ? r.text() : '')),
  ]);

  const navData = navRes.status === 'fulfilled' ? navRes.value : { html: '', finalUrl: normalizedUrl };
  const navHtml = navData.html || '';
  const finalUrl = navData.finalUrl || normalizedUrl;
  const botHtml = botRes.status === 'fulfilled' ? botRes.value : '';

  const hdRaw =
    navHtml.match(/"browser_native_hd_url":"([^"]+)"/)?.[1] ||
    navHtml.match(/"playable_url_quality_hd":"([^"]+)"/)?.[1];
  const sdRaw =
    navHtml.match(/"browser_native_sd_url":"([^"]+)"/)?.[1] ||
    navHtml.match(/"playable_url":"([^"]+)"/)?.[1];

  const hdUrl = unescapeJsonString(hdRaw);
  const sdUrl = unescapeJsonString(sdRaw);
  const ogVid = extractMetaTag(botHtml, 'og:video:secure_url') || extractMetaTag(botHtml, 'og:video');
  const navOgImg = extractMetaTag(navHtml, 'og:image');
  const botOgImg = extractMetaTag(botHtml, 'og:image');
  const profilePicRaw =
    navHtml.match(/"profilePicLarge":\{"uri":"([^"]+)"\}/)?.[1] ||
    navHtml.match(/"profile_picture":\{"uri":"([^"]+)"\}/)?.[1] ||
    navHtml.match(/"profilePicMedium":\{"uri":"([^"]+)"\}/)?.[1] ||
    navHtml.match(/"profilePic160":\{"uri":"([^"]+)"\}/)?.[1];
  const profilePicUrl = unescapeJsonString(profilePicRaw);
  const isGenericFbImg = (u) => !u || /lookaside\.fbsbx\.com|static\.xx\.fbcdn\.net\/rsrc/i.test(u);
  const ogImg = !isGenericFbImg(navOgImg)
    ? navOgImg
    : !isGenericFbImg(botOgImg)
      ? botOgImg
      : profilePicUrl || navOgImg || botOgImg;

  const fbPostRe = /(?:facebook\.com\/(?:watch|reel|videos|story|permalink|photo|share\/[vr]|.*\/(?:posts|videos|reel))|fb\.watch\/)/i;
  const isFbPostOrVideo = fbPostRe.test(normalizedUrl) || fbPostRe.test(finalUrl);
  const rawTitle = extractMetaTag(botHtml, 'og:title') || extractMetaTag(navHtml, 'og:title');
  const title = rawTitle && rawTitle !== 'Facebook' ? rawTitle : isFbPostOrVideo ? 'Facebook Video' : 'Facebook Profile';

  // For profile URLs, prioritize the profile picture over random videos embedded on the timeline.
  if (!isFbPostOrVideo && ogImg) {
    return {
      status: 'success',
      platform: 'facebook',
      type: 'photo',
      title,
      author: 'Facebook',
      thumbnail: ogImg,
      duration: null,
      previewUrl: null,
      formats: { video: [], audio: [] },
      photos: [{ index: 0, url: ogImg, ext: 'jpg', label: 'Profile Picture' }],
      subtitles: [],
      capabilities: { canTrim: false, canSelectQuality: false, hasSubtitles: false },
    };
  }

  const videoFormats = [];
  if (hdUrl) {
    videoFormats.push({
      format_id: 'hd',
      quality: '1080p',
      label: '1080p HD (MP4)',
      ext: 'mp4',
      url: hdUrl,
      ua: BROWSER_UA,
      default: true,
    });
  }
  if (sdUrl && sdUrl !== hdUrl) {
    videoFormats.push({
      format_id: 'sd',
      quality: '720p',
      label: 'SD (MP4)',
      ext: 'mp4',
      url: sdUrl,
      ua: BROWSER_UA,
      default: videoFormats.length === 0,
    });
  }
  if (videoFormats.length === 0 && ogVid) {
    videoFormats.push({
      format_id: 'best',
      quality: 'Original',
      label: 'Original MP4',
      ext: 'mp4',
      url: ogVid,
      ua: BROWSER_UA,
      default: true,
    });
  }

  if (videoFormats.length > 0) {
    return {
      status: 'success',
      platform: 'facebook',
      type: 'video',
      title,
      author: 'Facebook',
      thumbnail: ogImg,
      duration: null,
      previewUrl: videoFormats[0].url,
      formats: { video: videoFormats, audio: [] },
      photos: [],
      subtitles: [],
      capabilities: { canTrim: false, canSelectQuality: videoFormats.length > 1, hasSubtitles: false },
    };
  }

  if (ogImg) {
    if (isFbPostOrVideo) {
      const cliptoFb = await fetchCliptoSocialFallback(rawUrl, 'facebook');
      if (cliptoFb) return cliptoFb;
    }

    return {
      status: 'success',
      platform: 'facebook',
      type: 'photo',
      title,
      author: 'Facebook',
      thumbnail: ogImg,
      duration: null,
      previewUrl: null,
      formats: { video: [], audio: [] },
      photos: [{ index: 0, url: ogImg, ext: 'jpg', label: isFbPostOrVideo ? 'Original Image' : 'Profile Picture' }],
      subtitles: [],
      capabilities: { canTrim: false, canSelectQuality: false, hasSubtitles: false },
    };
  }

  if (isFbPostOrVideo) {
    const cliptoFb = await fetchCliptoSocialFallback(rawUrl, 'facebook');
    if (cliptoFb) return cliptoFb;
  } else {
    const [waRes, dcRes] = await Promise.allSettled([
      safeFetch(normalizedUrl, {
        method: 'GET',
        headers: { 'User-Agent': 'WhatsApp/2.23.20.0' },
        redirect: 'follow',
        signal: AbortSignal.timeout(8000),
      }).then((r) => (r.ok ? r.text() : '')),
      safeFetch(normalizedUrl, {
        method: 'GET',
        headers: { 'User-Agent': 'Discordbot/2.0' },
        redirect: 'follow',
        signal: AbortSignal.timeout(8000),
      }).then((r) => (r.ok ? r.text() : '')),
    ]);
    const waHtml = waRes.status === 'fulfilled' ? waRes.value : '';
    const dcHtml = dcRes.status === 'fulfilled' ? dcRes.value : '';
    const waOg = extractMetaTag(waHtml, 'og:image');
    const dcOg = extractMetaTag(dcHtml, 'og:image');
    const fbBotOg = !isGenericFbImg(waOg) ? waOg : !isGenericFbImg(dcOg) ? dcOg : waOg || dcOg;
    if (fbBotOg) {
      const botTitle =
        extractMetaTag(waHtml, 'og:title') || extractMetaTag(dcHtml, 'og:title') || title;
      return {
        status: 'success',
        platform: 'facebook',
        type: 'photo',
        title: botTitle && botTitle !== 'Facebook' ? botTitle : 'Facebook Profile',
        author: 'Facebook',
        thumbnail: fbBotOg,
        duration: null,
        previewUrl: null,
        formats: { video: [], audio: [] },
        photos: [{ index: 0, url: fbBotOg, ext: 'jpg', label: 'Profile Picture' }],
        subtitles: [],
        capabilities: { canTrim: false, canSelectQuality: false, hasSubtitles: false },
      };
    }
  }

  throw new Error('Facebook blocked unauthenticated cloud extraction for this link.');
}

async function extractTwitter(rawUrl) {
  let targetUrl = rawUrl;
  let match = targetUrl.match(/(?:x|twitter|fxtwitter|vxtwitter)\.com\/(?:[^/]+)\/status(?:es)?\/(\d+)/i);

  if (!match) {
    const redirRes = await safeFetch(rawUrl, {
      method: 'GET',
      headers: { 'User-Agent': BROWSER_UA },
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
    }).catch(() => null);
    if (redirRes?.url) {
      targetUrl = redirRes.url;
      match = targetUrl.match(/(?:x|twitter|fxtwitter|vxtwitter)\.com\/(?:[^/]+)\/status(?:es)?\/(\d+)/i);
    }
  }

  if (!match) {
    throw new Error('Could not find a valid X / Twitter post ID in this URL.');
  }

  const tweetId = match[1];
  const [fxRes, synRes] = await Promise.allSettled([
    fetch(`https://api.fxtwitter.com/status/${tweetId}`, {
      headers: { 'User-Agent': BROWSER_UA },
      signal: AbortSignal.timeout(9000),
    }).then((r) => (r.ok ? r.json() : null)),
    fetch(`https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}&token=4f3a1`, {
      headers: { 'User-Agent': BROWSER_UA },
      signal: AbortSignal.timeout(8000),
    }).then((r) => (r.ok ? r.json() : null)),
  ]);

  const fxTweet = fxRes.status === 'fulfilled' ? fxRes.value?.tweet : null;
  const synTweet = synRes.status === 'fulfilled' ? synRes.value : null;

  const author =
    fxTweet?.author?.name ||
    (fxTweet?.author?.screen_name ? `@${fxTweet.author.screen_name}` : '') ||
    synTweet?.user?.name ||
    'X / Twitter';
  const rawText = fxTweet?.text || synTweet?.text || '';
  const title = rawText ? rawText.replace(/\s+/g, ' ').trim().slice(0, 140) : `X Post ${tweetId}`;

  // 1. Videos / GIFs from fxtwitter
  const fxVideos = fxTweet?.media?.videos || [];
  if (fxVideos.length > 0) {
    const firstVid = fxVideos[0];
    const variants = (firstVid.variants || [])
      .filter((v) => v.url && (!v.content_type || v.content_type.includes('mp4')))
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));

    const videoFormats = variants.map((v, idx) => {
      const resMatch = v.url.match(/\/vid\/(?:avc1\/)?(\d+)x(\d+)\//);
      const height = resMatch ? Math.min(Number(resMatch[1]), Number(resMatch[2])) : null;
      const qLabel = height ? `${height}p` : idx === 0 ? 'Best MP4' : `Option ${idx + 1}`;
      return {
        format_id: `v${idx}`,
        quality: qLabel,
        label: `${qLabel} (MP4)`,
        ext: 'mp4',
        url: v.url,
        ua: BROWSER_UA,
        default: idx === 0,
      };
    });

    if (videoFormats.length === 0 && firstVid.url) {
      videoFormats.push({
        format_id: 'best',
        quality: 'Original',
        label: 'Original MP4',
        ext: 'mp4',
        url: firstVid.url,
        ua: BROWSER_UA,
        default: true,
      });
    }

    const isGif = firstVid.type === 'gif';
    return {
      status: 'success',
      platform: 'twitter',
      type: isGif ? 'gif' : 'video',
      title,
      author,
      thumbnail: firstVid.thumbnail_url || '',
      duration: firstVid.duration || null,
      previewUrl: videoFormats[0].url,
      formats: { video: videoFormats, audio: [] },
      photos: [],
      subtitles: [],
      capabilities: { canTrim: false, canSelectQuality: videoFormats.length > 1, hasSubtitles: false },
    };
  }

  // 2. Photos from fxtwitter
  const fxPhotos = fxTweet?.media?.photos || [];
  if (fxPhotos.length > 0) {
    const photos = fxPhotos.map((p, idx) => ({
      index: idx,
      url: p.url,
      ext: 'jpg',
      label: `Photo ${idx + 1}`,
    }));
    return {
      status: 'success',
      platform: 'twitter',
      type: photos.length > 1 ? 'album' : 'photo',
      title,
      author,
      thumbnail: photos[0].url,
      duration: null,
      previewUrl: null,
      formats: { video: [], audio: [] },
      photos,
      subtitles: [],
      capabilities: { canTrim: false, canSelectQuality: false, hasSubtitles: false },
    };
  }

  // 3. Fallback to Twitter syndication API
  const synMedia = synTweet?.mediaDetails || [];
  const synVid = synMedia.find((m) => m.type === 'video' || m.type === 'animated_gif');
  if (synVid?.video_info?.variants) {
    const variants = synVid.video_info.variants
      .filter((v) => v.url && v.content_type === 'video/mp4')
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
    if (variants.length > 0) {
      const videoFormats = variants.map((v, idx) => ({
        format_id: `v${idx}`,
        quality: idx === 0 ? 'Best' : `SD ${idx}`,
        label: idx === 0 ? 'Best MP4' : `Option ${idx + 1}`,
        ext: 'mp4',
        url: v.url,
        ua: BROWSER_UA,
        default: idx === 0,
      }));
      return {
        status: 'success',
        platform: 'twitter',
        type: synVid.type === 'animated_gif' ? 'gif' : 'video',
        title,
        author,
        thumbnail: synVid.media_url_https || '',
        duration: null,
        previewUrl: videoFormats[0].url,
        formats: { video: videoFormats, audio: [] },
        photos: [],
        subtitles: [],
        capabilities: { canTrim: false, canSelectQuality: videoFormats.length > 1, hasSubtitles: false },
      };
    }
  }

  const synPhotos = synMedia.filter((m) => m.type === 'photo' && m.media_url_https);
  if (synPhotos.length > 0) {
    const photos = synPhotos.map((p, idx) => ({
      index: idx,
      url: p.media_url_https,
      ext: 'jpg',
      label: `Photo ${idx + 1}`,
    }));
    return {
      status: 'success',
      platform: 'twitter',
      type: photos.length > 1 ? 'album' : 'photo',
      title,
      author,
      thumbnail: photos[0].url,
      duration: null,
      previewUrl: null,
      formats: { video: [], audio: [] },
      photos,
      subtitles: [],
      capabilities: { canTrim: false, canSelectQuality: false, hasSubtitles: false },
    };
  }

  throw new Error('Could not find downloadable video or image in this X / Twitter post.');
}

const IG_RESERVED_PATHS = new Set([
  'reel', 'reels', 'p', 'tv', 'stories', 'explore', 'accounts', 'direct', 'share', 'api', 'about', 'legal', 'developer',
]);

function matchInstagramProfile(url) {
  const m = url.match(/(?:instagram\.com|instagr\.am)\/([A-Za-z0-9._]+)\/?(?:\?.*)?$/i);
  if (!m) return null;
  return IG_RESERVED_PATHS.has(m[1].toLowerCase()) ? null : m[1];
}

async function extractInstagramProfile(username) {
  const igHeaders = {
    'User-Agent':
      'Instagram 275.0.0.27.98 Android (33/13; 420dpi; 1080x2400; samsung; SM-G991B; o1s; exynos2100; en_US; 458229258)',
    'X-IG-App-ID': '936619743392459',
    Accept: 'application/json',
  };

  const [webApiRes, iApiRes, threadsRes, gbotRes, botRes] = await Promise.allSettled([
    fetch(`https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`, {
      headers: igHeaders,
      signal: AbortSignal.timeout(8000),
    }).then((r) => (r.ok ? r.json() : null)),
    fetch(`https://i.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`, {
      headers: igHeaders,
      signal: AbortSignal.timeout(8000),
    }).then((r) => (r.ok ? r.json() : null)),
    fetch(`https://www.threads.net/@${encodeURIComponent(username)}`, {
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
    }).then((r) => (r.ok ? r.text() : '')),
    fetch(`https://www.instagram.com/${encodeURIComponent(username)}/`, {
      headers: { 'User-Agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' },
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
    }).then((r) => (r.ok ? r.text() : '')),
    fetch(`https://www.instagram.com/${encodeURIComponent(username)}/`, {
      headers: { 'User-Agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)' },
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
    }).then((r) => (r.ok ? r.text() : '')),
  ]);

  const apiUser =
    (webApiRes.status === 'fulfilled' && webApiRes.value?.data?.user) ||
    (iApiRes.status === 'fulfilled' && iApiRes.value?.data?.user) ||
    null;
  const threadsHtml = threadsRes.status === 'fulfilled' ? threadsRes.value : '';
  const gbotHtml = gbotRes.status === 'fulfilled' ? gbotRes.value : '';
  const botHtml = botRes.status === 'fulfilled' ? botRes.value : '';

  const isValidIgPic = (u) => Boolean(u && !/rsrc\.php|static\.cdninstagram\.com/i.test(u));
  const hdUrl = apiUser?.profile_pic_url_hd || '';
  const sdUrl = apiUser?.profile_pic_url || '';
  const rawThreadsOg = extractMetaTag(threadsHtml, 'og:image') || '';
  const threadsOgImg = isValidIgPic(rawThreadsOg) ? rawThreadsOg : '';
  const rawIgOg = extractMetaTag(gbotHtml, 'og:image') || extractMetaTag(botHtml, 'og:image') || '';
  const igOgImg = isValidIgPic(rawIgOg) ? rawIgOg : '';
  let bestPic = hdUrl || threadsOgImg || sdUrl || igOgImg;

  let mlTitle = '';
  let mlAuthor = '';
  if (!bestPic) {
    const mlRes = await fetch(
      `https://api.microlink.io/?url=${encodeURIComponent(`https://www.instagram.com/${username}/`)}`,
      { headers: { 'User-Agent': BROWSER_UA }, signal: AbortSignal.timeout(10000) }
    )
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    const mlImg = mlRes?.data?.image?.url || '';
    if (isValidIgPic(mlImg)) {
      bestPic = mlImg;
      mlTitle = mlRes?.data?.title || '';
      mlAuthor = mlRes?.data?.author || '';
    }
  }

  if (!bestPic) {
    throw new Error(`Could not extract profile picture for Instagram user @${username}.`);
  }

  const fullName = apiUser?.full_name?.trim() || mlAuthor?.trim();
  const rawTitle =
    extractMetaTag(botHtml, 'og:title') ||
    extractMetaTag(gbotHtml, 'og:title') ||
    extractMetaTag(threadsHtml, 'og:title') ||
    mlTitle;
  const isGenericTitle = (t) => !t || /^(?:login\b.*instagram|instagram|threads)$/i.test(t.trim());
  const title = fullName
    ? `${fullName} (@${username})`
    : !isGenericTitle(rawTitle)
      ? rawTitle
      : `@${username} Profile Picture`;

  const isHd = Boolean(hdUrl || threadsOgImg);
  return {
    status: 'success',
    platform: 'instagram',
    type: 'photo',
    title,
    author: fullName || `@${username}`,
    thumbnail: bestPic,
    duration: null,
    previewUrl: null,
    formats: { video: [], audio: [] },
    photos: [{ index: 0, url: bestPic, ext: 'jpg', label: isHd ? 'Profile Picture (HD)' : 'Profile Picture' }],
    subtitles: [],
    capabilities: { canTrim: false, canSelectQuality: false, hasSubtitles: false },
  };
}

async function extractInstagram(rawUrl) {
  let targetUrl = rawUrl;
  let match = targetUrl.match(/instagram\.com\/(?:[^/]+\/)?(reel|reels|p|tv)\/([A-Za-z0-9_-]+)/i);
  let profileUsername = !match ? matchInstagramProfile(targetUrl) : null;

  // Resolve /share/... or short redirect URLs
  if (!match && !profileUsername) {
    const redirRes = await safeFetch(rawUrl, {
      method: 'GET',
      headers: { 'User-Agent': BROWSER_UA },
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
    }).catch(() => null);
    if (redirRes?.url) {
      targetUrl = redirRes.url;
      match = targetUrl.match(/instagram\.com\/(?:[^/]+\/)?(reel|reels|p|tv)\/([A-Za-z0-9_-]+)/i);
      if (!match) profileUsername = matchInstagramProfile(targetUrl);
    }
  }

  if (profileUsername) {
    return extractInstagramProfile(profileUsername);
  }

  if (!match) {
    throw new Error('Could not find a valid Instagram post, reel, or profile in this URL.');
  }

  const kind = match[1].toLowerCase() === 'reels' ? 'reel' : match[1].toLowerCase();
  const shortcode = match[2];

  const [vxRes, fbRes, ddRes] = await Promise.allSettled([
    fetch(`https://vxinstagram.com/${kind}/${shortcode}/`, {
      headers: { 'User-Agent': 'TelegramBot (like TwitterBot)' },
      redirect: 'follow',
      signal: AbortSignal.timeout(12000),
    }).then((r) => (r.ok ? r.text() : '')),
    fetch(`https://www.instagram.com/${kind}/${shortcode}/`, {
      headers: { 'User-Agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)' },
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
    }).then((r) => (r.ok ? r.text() : '')),
    fetch(`https://d.ddinstagram.com/${kind}/${shortcode}/`, {
      headers: { 'User-Agent': 'TelegramBot (like TwitterBot)' },
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
    }).then((r) => (r.ok ? r.text() : '')),
  ]);

  const vxHtml = vxRes.status === 'fulfilled' ? vxRes.value : '';
  const fbHtml = fbRes.status === 'fulfilled' ? fbRes.value : '';
  const ddHtml = ddRes.status === 'fulfilled' ? ddRes.value : '';

  const vxVideo = extractMetaTag(vxHtml, 'og:video:secure_url') || extractMetaTag(vxHtml, 'og:video');
  const ddVideo = extractMetaTag(ddHtml, 'og:video:secure_url') || extractMetaTag(ddHtml, 'og:video');
  const fbVideo = extractMetaTag(fbHtml, 'og:video:secure_url') || extractMetaTag(fbHtml, 'og:video');
  let videoUrl = vxVideo || ddVideo || fbVideo;

  const fbImgs = extractMetaTags(fbHtml, 'og:image');
  const vxImgs = extractMetaTags(vxHtml, 'og:image').filter((u) => !/\.mp4(?:\?|$)/i.test(u));
  const ddImgs = extractMetaTags(ddHtml, 'og:image').filter((u) => !/\.mp4(?:\?|$)/i.test(u));
  const allImgs = [...new Set([...(vxImgs.length > 1 ? vxImgs : []), ...fbImgs, ...vxImgs, ...ddImgs])];
  const thumbnail = allImgs[0] || '';

  const rawTitle = extractMetaTag(fbHtml, 'og:title') || extractMetaTag(vxHtml, 'og:title') || extractMetaTag(ddHtml, 'og:title');
  const title = rawTitle && rawTitle !== 'vxinstagram' && rawTitle !== 'Instagram'
    ? rawTitle
    : `Instagram ${kind === 'reel' ? 'Reel' : 'Post'} ${shortcode}`;
  const authorMatch = rawTitle.match(/^(.+?)\s+on Instagram/i);
  const author = authorMatch ? authorMatch[1].trim() : 'Instagram';

  if (videoUrl) {
    // Resolve vxinstagram /offload/ 302 redirect to direct fbcdn.net MP4 if available
    if (videoUrl.includes('vxinstagram.com/offload/')) {
      const headOrGet = await safeFetch(videoUrl, {
        method: 'GET',
        headers: { Range: 'bytes=0-1023' },
        redirect: 'manual',
        signal: AbortSignal.timeout(6000),
      }).catch(() => null);
      const loc = headOrGet?.headers?.get('location');
      if (loc && /^https?:\/\//i.test(loc)) {
        videoUrl = loc;
      }
    }

    return {
      status: 'success',
      platform: 'instagram',
      type: 'video',
      title,
      author,
      thumbnail,
      duration: null,
      previewUrl: videoUrl,
      formats: {
        video: [
          {
            format_id: 'best',
            quality: 'Original',
            label: 'Original MP4',
            ext: 'mp4',
            url: videoUrl,
            ua: BROWSER_UA,
            default: true,
          },
        ],
        audio: [],
      },
      photos: [],
      subtitles: [],
      capabilities: { canTrim: false, canSelectQuality: false, hasSubtitles: false },
    };
  }

  const cliptoIg = await fetchCliptoSocialFallback(`https://www.instagram.com/${kind}/${shortcode}/`, 'instagram');
  if (cliptoIg) return cliptoIg;

  if (allImgs.length > 0) {
    const photoList = (vxImgs.length > 1 ? vxImgs : ddImgs.length > 1 ? ddImgs : [thumbnail]).map((imgUrl, idx) => ({
      index: idx,
      url: imgUrl,
      ext: 'jpg',
      label: `Photo ${idx + 1}`,
    }));
    return {
      status: 'success',
      platform: 'instagram',
      type: photoList.length > 1 ? 'album' : 'photo',
      title,
      author,
      thumbnail,
      duration: null,
      previewUrl: null,
      formats: { video: [], audio: [] },
      photos: photoList,
      subtitles: [],
      capabilities: { canTrim: false, canSelectQuality: false, hasSubtitles: false },
    };
  }

  throw new Error('Instagram blocked unauthenticated cloud extraction for this link.');
}

async function performExtraction(rawUrl) {
  const validUrl = validatePublicUrl(rawUrl);
  const cached = extractCache.get(validUrl);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.data;
  }

  const platform = detectPlatform(validUrl);
  let result;
  if (platform === 'youtube') {
    result = await extractYouTube(validUrl);
  } else if (platform === 'tiktok') {
    result = await extractTikTok(validUrl);
  } else if (platform === 'pinterest') {
    result = await extractPinterest(validUrl);
  } else if (platform === 'instagram') {
    result = await extractInstagram(validUrl);
  } else if (platform === 'facebook') {
    result = await extractFacebook(validUrl);
  } else if (platform === 'twitter') {
    result = await extractTwitter(validUrl);
  } else {
    result = await extractGeneric(validUrl);
  }

  extractCache.set(validUrl, { ts: Date.now(), data: result });
  if (extractCache.size > 50) {
    const firstKey = extractCache.keys().next().value;
    extractCache.delete(firstKey);
  }
  return result;
}

function stripInternal(data) {
  const clean = { ...data, success: true, serverProcessing: false };
  delete clean._internal;
  clean.mediaType = data.mediaType || data.type || 'video';
  clean.items = (data.items || data.photos || []).map((p, idx) => ({
    index: p.index ?? idx,
    url: p.url,
    thumbnail: p.thumbnail || p.url,
    ext: p.ext || 'jpg',
    filename: p.filename || `photo_${String(idx + 1).padStart(2, '0')}.${p.ext || 'jpg'}`,
    label: p.label || `Photo ${idx + 1}`,
  }));
  clean.canDownloadAsZip = clean.items.length > 1;
  clean.formats = {
    video: (data.formats?.video || []).map(({ url, ua, format_id, filesize, default: isDef, ...rest }) => ({
      ...rest,
      formatId: String(rest.formatId || format_id || rest.quality),
      label: rest.label || rest.quality,
      filesizeApprox: rest.filesizeApprox ?? filesize ?? null,
      isDefault: Boolean(rest.isDefault ?? isDef),
    })),
    audio: (data.formats?.audio || []).map(({ url, ua, format_id, filesize, default: isDef, ...rest }) => ({
      ...rest,
      formatId: String(rest.formatId || format_id || rest.ext),
      label: rest.label || rest.quality,
      filesizeApprox: rest.filesizeApprox ?? filesize ?? null,
      isDefault: Boolean(rest.isDefault ?? isDef),
    })),
  };
  clean.subtitles = (data.subtitles || []).map(({ url, ...rest }) => rest);
  return clean;
}

const imageExtensions = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/avif': 'avif', 'image/bmp': 'bmp',
};

function contentType(response) {
  return (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
}

async function sendMedia(req, res, target, options) {
  const { type, baseName, inline } = options;
  const headers = { 'User-Agent': target.ua || BROWSER_UA, 'Accept-Encoding': 'identity' };
  if (req.headers.range) headers.Range = req.headers.range;
  let upstream = await openStream(target.url, headers);
  if (type === 'audio' && upstream.status === 403 && !headers.Range && target.filesize) {
    await upstream.body?.cancel();
    upstream = await openStream(target.url, { ...headers, Range: 'bytes=0-' + (Number(target.filesize) - 1) });
  }
  const range = upstream.headers.get('content-range');
  if (upstream.status === 416) {
    await upstream.body?.cancel();
    if (range) res.setHeader('Content-Range', range);
    return res.status(416).end();
  }
  if (![200, 206].includes(upstream.status) || !upstream.body ||
      /^(?:text\/|image\/(?!gif)|application\/(?:json|xml))/.test(contentType(upstream)) ||
      upstream.headers.get('content-length') === '0' ||
      (upstream.status === 206 && !range)) {
    await upstream.body?.cancel();
    return res.status(502).json({ detail: 'Media source returned an invalid stream. Try another quality.' });
  }
  const ext = target.ext || (type === 'video' ? 'mp4' : 'm4a');
  const mime = { gif: 'image/gif', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg' }[ext]
    || type + '/' + ext;
  res.status(upstream.status);
  setDownloadHeaders(res, baseName + '.' + ext, mime, inline);
  const length = upstream.headers.get('content-length');
  if (length && !upstream.headers.get('content-encoding')) res.setHeader('Content-Length', length);
  if (range) res.setHeader('Content-Range', range);
  if (range || upstream.headers.get('accept-ranges') === 'bytes') res.setHeader('Accept-Ranges', 'bytes');
  return pipeResponse(upstream, res);
}

async function handleDownload(req, res, searchParams) {
  const rawUrl = searchParams.get('url');
  let mediaType = (searchParams.get('media_type') || searchParams.get('mediaType') || 'video').toLowerCase();
  const formatId = searchParams.get('format_id') || searchParams.get('formatId') || '';
  const itemIndex = Number(searchParams.get('item_index') || searchParams.get('itemIndex') || searchParams.get('photoIndex') || 0);
  const subLang = searchParams.get('subtitle_lang') || searchParams.get('subtitleLang') || '';
  const subExt = (searchParams.get('subtitle_ext') || searchParams.get('subtitleExt') || 'srt').toLowerCase();
  const inline = searchParams.get('inline') === '1';

  if (!['audio', 'video', 'thumbnail', 'photo', 'subtitles'].includes(mediaType)) {
    return res.status(422).json({ detail: 'Unsupported media type.' });
  }
  if (!Number.isInteger(itemIndex) || itemIndex < 0) {
    return res.status(422).json({ detail: 'Invalid photo index.' });
  }
  if (searchParams.get('trimStart') || searchParams.get('trimEnd')) {
    return res.status(422).json({ detail: 'Use the browser trimmer for this server.' });
  }
  const info = await performExtraction(rawUrl);
  const baseName = sanitizeFilename(info.title, 'downhere_Media');
  if (mediaType === 'video' && !info.formats?.video?.length && ['hd', 'auto'].includes(formatId)) {
    mediaType = 'photo';
  }

  // 1. Subtitles download
  if (mediaType === 'subtitles') {
    const subs = info.subtitles || [];
    if (subs.length === 0) {
      return res.status(404).json({ detail: 'No subtitles available for this link.' });
    }
    const track = subLang ? subs.find((s) => s.lang === subLang) : subs[0];
    if (!track) return res.status(404).json({ detail: 'Subtitle language not available.' });
    const fmt = subExt === 'vtt' ? 'vtt' : 'srt';
    const subUrl = new URL(track.url);
    subUrl.searchParams.set('fmt', fmt);

    const subRes = await safeFetch(subUrl.toString(), { headers: { 'User-Agent': BROWSER_UA }, signal: AbortSignal.timeout(10000) });
    if (!subRes.ok || contentType(subRes) === 'text/html') {
      await subRes.body?.cancel();
      return res.status(502).json({ detail: 'Unable to retrieve the subtitle track.' });
    }
    let bodyText = (await readLimited(subRes, 4 * 1024 * 1024)).toString('utf8');
    if (bodyText.trimStart().startsWith('<?xml') || bodyText.includes('<timedtext')) {
      bodyText = timedTextXmlToSrt(bodyText);
    }
    if (!bodyText.trim()) return res.status(502).json({ detail: 'The subtitle track is empty.' });
    if (fmt === 'vtt' && !bodyText.trimStart().startsWith('WEBVTT')) {
      bodyText = 'WEBVTT\n\n' + bodyText.replace(/(\d+:\d+:\d+),(\d{3})/g, '$1.$2');
    }
    setDownloadHeaders(res, `${baseName}_${track.lang}.${fmt}`, 'text/plain; charset=utf-8', inline);
    return res.status(200).send(bodyText);
  }

  // 2. Photo or Thumbnail download
  if (mediaType === 'photo' || mediaType === 'thumbnail') {
    const photoList = info.photos?.length ? info.photos : info.items || [];
    let imgUrl = '';
    if (mediaType === 'thumbnail') {
      imgUrl = info.thumbnail || photoList[0]?.url || '';
    } else {
      imgUrl = photoList[itemIndex]?.url || (itemIndex === 0 && !photoList.length ? info.thumbnail : '');
    }
    if (!imgUrl) {
      return res.status(404).json({ detail: 'No downloadable image or thumbnail found.' });
    }

    let imgRes = await safeFetch(imgUrl, { headers: { 'User-Agent': BROWSER_UA }, signal: AbortSignal.timeout(12000) });
    if (!imgRes.ok && info._internal?.fallbackThumbnail && imgUrl !== info._internal.fallbackThumbnail) {
      await imgRes.body?.cancel();
      imgRes = await safeFetch(info._internal.fallbackThumbnail, {
        headers: { 'User-Agent': BROWSER_UA },
        signal: AbortSignal.timeout(12000),
      });
    }
    if (!imgRes.ok) {
      await imgRes.body?.cancel();
      return res.status(502).json({ detail: `Failed to download image (HTTP ${imgRes.status}).` });
    }

    const ct = contentType(imgRes);
    const ext = imageExtensions[ct];
    if (!ext) {
      await imgRes.body?.cancel();
      return res.status(502).json({ detail: 'Source did not return a supported image.' });
    }
    const suffix = mediaType === 'thumbnail' ? '_thumbnail' : itemIndex > 0 ? '_' + (itemIndex + 1) : '';
    const buf = await readLimited(imgRes, MAX_ZIP_ITEM_BYTES);
    setDownloadHeaders(res, baseName + suffix + '.' + ext, ct, inline);
    res.setHeader('Content-Length', String(buf.length));
    return res.status(200).send(buf);
  }

  const formats = info.formats?.[mediaType] || [];
  const chosen = formats.find((f) => f.format_id === formatId ||
    (mediaType === 'video' ? f.quality === formatId : f.ext === formatId));
  const auto = !formatId || ['auto', 'hd', 'best'].includes(formatId);
  let target = chosen || (auto && (formats.find((f) => f.default) || formats[0]));
  if (mediaType === 'video' && formatId === 'auto') {
    target = formats.find((f) => f.muxed === true) || target;
  }
  if (!target?.url) {
    return res.status(404).json({ detail: 'Requested media format is unavailable.' });
  }
  return sendMedia(req, res, target, { type: mediaType, baseName, inline });
}

async function handleZipDownload(req, res, searchParams, bodyObj) {
  let photos = [];
  let albumTitle = 'downhere_Album';

  if (req.method === 'POST' && Array.isArray(bodyObj?.items) && bodyObj.items.length > 0) {
    if (bodyObj.items.length > MAX_ZIP_ITEMS) {
      return res.status(422).json({ detail: `Maximum ${MAX_ZIP_ITEMS} items allowed per ZIP download.` });
    }
    albumTitle = bodyObj.albumTitle || albumTitle;
    photos = bodyObj.items.map((item, idx) => ({
      url: validatePublicUrl(item.url),
      filename: item.filename || `photo_${String(idx + 1).padStart(2, '0')}.jpg`,
      ext: 'jpg',
    }));
  } else {
    const rawUrl = searchParams.get('url');
    const info = await performExtraction(rawUrl);
    albumTitle = info.title || albumTitle;
    photos = info.items || info.photos || [];
    if (photos.length > MAX_ZIP_ITEMS) {
      return res.status(422).json({ detail: 'Select at most ' + MAX_ZIP_ITEMS + ' photos.' });
    }
  }

  if (photos.length === 0) {
    return res.status(404).json({ detail: 'No album photos available to archive.' });
  }

  const baseName = sanitizeFilename(albumTitle, 'downhere_Album');
  const entries = [];
  let totalZipBytes = 0;
  for (let i = 0; i < photos.length; i++) {
    const p = photos[i];
    const r = await safeFetch(p.url, { headers: { 'User-Agent': BROWSER_UA }, signal: AbortSignal.timeout(12000) }).catch(() => null);
    const ext = r && imageExtensions[contentType(r)];
    if (!r?.ok || !ext) {
      await r?.body?.cancel();
      return res.status(502).json({ detail: 'Failed to retrieve all selected images.' });
    }
    const stem = sanitizeFilename(String(p.filename || '').replace(/\.[^.]+$/, ''), baseName + '_' + (i + 1));
    let rawEntryName = stem + '.' + ext;
    let counter = 1;
    while (entries.some((entry) => entry.name.toLowerCase() === rawEntryName.toLowerCase())) {
      rawEntryName = stem + '_' + (++counter) + '.' + ext;
    }
    const buf = await readLimited(r, Math.min(MAX_ZIP_ITEM_BYTES, MAX_ZIP_TOTAL_BYTES - totalZipBytes));
    totalZipBytes += buf.length;
    entries.push({ name: rawEntryName, data: buf });
  }
  if (entries.length === 0) {
    return res.status(502).json({ detail: 'Failed to download album images.' });
  }
  const zipBuf = buildStoreZip(entries);
  setDownloadHeaders(res, `${baseName}.zip`, 'application/zip', false);
  res.setHeader('Content-Length', String(zipBuf.length));
  return res.status(200).send(zipBuf);
}

async function parseJsonBody(req) {
  if (req.body != null) {
    const raw = typeof req.body === 'string' || Buffer.isBuffer(req.body)
      ? req.body.toString() : JSON.stringify(req.body);
    if (Buffer.byteLength(raw) > MAX_JSON_BYTES) throw new Error('Request payload too large.');
    return JSON.parse(raw);
  }
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > MAX_JSON_BYTES) {
      throw new Error('Request payload too large.');
    }
    chunks.push(c);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

async function tryForwardToBackend(req, res, url, rawBodyObj) {
  const backendBase = (process.env.BACKEND_URL || '').trim().replace(/\/$/, '');
  if (!backendBase) return false;

  const targetUrl = `${backendBase}${url.pathname}${url.search}`;
  if (new URL(targetUrl).origin === url.origin) throw new Error('Invalid backend origin.');
  const forwardHeaders = {};
  for (const key of ['content-type', 'accept', 'range', 'user-agent']) {
    if (req.headers[key]) forwardHeaders[key] = req.headers[key];
  }
  const init = {
    method: req.method,
    headers: forwardHeaders,
    redirect: 'error',
  };
  if (req.method !== 'GET' && req.method !== 'HEAD' && rawBodyObj) {
    init.body = JSON.stringify(rawBodyObj);
    init.headers['content-type'] = 'application/json';
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 50000);
  let upstream;
  try {
    upstream = await fetch(targetUrl, { ...init, signal: controller.signal });
  } catch {
    res.status(502).json({ detail: 'Unable to reach the configured backend.' });
    return true;
  } finally {
    clearTimeout(timer);
  }
  res.status(upstream.status);
  upstream.headers.forEach((value, key) => {
    if (['content-encoding', 'transfer-encoding', 'connection'].includes(key)) return;
    if (key === 'content-length' && upstream.headers.has('content-encoding')) return;
    res.setHeader(key, value);
  });
  await pipeResponse(upstream, res);
  return true;
}

export default async function handler(req, res) {
  setCors(req, res);
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const url = new URL(req.url, `https://${req.headers.host || 'downme.vercel.app'}`);
  const path = url.pathname;
  try {
    const bodyObj = req.method !== 'GET' && req.method !== 'HEAD' ? await parseJsonBody(req) : null;

    if (path === '/api/system/update') {
      return res.status(403).json({ detail: 'Run updates on the local server.' });
    }
    if (!['/api/health', '/api/status'].includes(path) && !checkRateLimit(req, res)) return;
    if (await tryForwardToBackend(req, res, url, bodyObj)) return;

    if (path === '/api/health' || path === '/api/status') {
      return res.status(200).json({
        status: 'healthy',
        service: 'downhere',
        mode: 'vercel-cloud',
      });
    }

    if (path === '/api/extract') {
      const rawUrl = req.method === 'POST' ? bodyObj?.url : url.searchParams.get('url');
      if (!rawUrl || !String(rawUrl).trim()) {
        return res.status(422).json({ detail: 'URL is required.' });
      }
      const data = await performExtraction(rawUrl);
      return res.status(200).json(stripInternal(data));
    }

    if (path === '/api/download') {
      return await handleDownload(req, res, url.searchParams);
    }

    if (path === '/api/download/zip') {
      return await handleZipDownload(req, res, url.searchParams, bodyObj);
    }

    return res.status(404).json({ detail: `Endpoint not found: ${path}` });
  } catch (err) {
    if (res.headersSent || res.destroyed) {
      if (!res.destroyed) res.destroy(err);
      return;
    }
    if (err instanceof SyntaxError) return res.status(400).json({ detail: 'Invalid JSON response or request.' });
    if (err.message === 'Request payload too large.') return res.status(413).json({ detail: err.message });
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return res.status(504).json({ detail: 'Media source timed out. Please retry.' });
    }
    if (err.message === 'fetch failed') {
      return res.status(502).json({ detail: 'Unable to connect to the source. Please retry.' });
    }
    const msg = err?.message || 'Unexpected cloud extraction error.';
    const status = /invalid url|only http|public domain|not permitted|required/i.test(msg) ? 422 : 400;
    return res.status(status).json({ detail: msg });
  }
}
