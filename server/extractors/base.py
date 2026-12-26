"""Base Extractor Protocol, Regex Matchers & Media Data Models."""

from __future__ import annotations

import asyncio
import re
import time
from abc import ABC, abstractmethod
from collections import OrderedDict
from typing import Any
from weakref import WeakValueDictionary

import httpx
from pydantic import BaseModel, Field

from server.config import settings
from server.utils.remote import media_client, validate_url_ssrf

# URL Detection Regular Expressions
URL_PATTERNS = {
    "youtube": re.compile(
        r"^https?://(?:(?:www|m|music)\.)?(?:youtube(?:-nocookie)?\.com/(?:watch\?(?:[^#]*&)?v=|shorts/|live/|embed/|v/)|youtu\.be/)[\w-]{11}(?:[/?&#]|$)",
        re.IGNORECASE,
    ),
    "facebook": re.compile(
        r"^(https?://)?(www\.|m\.|fb\.)?(facebook\.com/(watch/?\?v=|reel/|.+?/videos/|share/v/)|fb\.watch/)",
        re.IGNORECASE,
    ),
    "tiktok": re.compile(
        r"^(https?://)?(www\.|vm\.|vt\.)?(tiktok\.com/(@[\w.-]+/(video|photo)/\d+|t/[\w-]+)|[a-z0-9]+\.tiktok\.com/)",
        re.IGNORECASE,
    ),
    "pinterest": re.compile(
        r"^(https?://)?(www\.|[a-z]{2}\.)?(pinterest\.(?:[a-z]{2,3}|com?\.[a-z]{2})/pin/(\d+)|pin\.it/[a-zA-Z0-9]+)",
        re.IGNORECASE,
    ),
}


class VideoFormat(BaseModel):
    formatId: str
    label: str
    ext: str = "mp4"
    resolution: str | None = None
    filesizeApprox: int | None = None
    isDefault: bool = False
    progressive: bool = Field(default=True, exclude=True)
    rawVideoUrl: str | None = Field(default=None, exclude=True)
    rawAudioUrl: str | None = Field(default=None, exclude=True)


class AudioFormat(BaseModel):
    formatId: str
    label: str
    bitrate: int
    ext: str = "mp3"
    hasCoverArt: bool = True
    rawAudioUrl: str | None = Field(default=None, exclude=True)


class Subtitle(BaseModel):
    lang: str
    label: str
    ext: str = "srt"
    url: str | None = Field(default=None, exclude=True)


class AlbumItem(BaseModel):
    index: int
    url: str
    width: int | None = None
    height: int | None = None
    ext: str = "jpg"
    filename: str | None = None


class ExtractionResponse(BaseModel):
    success: bool = True
    serverProcessing: bool = True
    platform: str
    id: str
    title: str
    author: str
    duration: int | None = None
    thumbnail: str | None = None
    previewUrl: str | None = None
    mediaType: str = "video"  # "video" | "audio" | "photo" | "album"
    formats: dict[str, Any] = Field(default_factory=lambda: {"video": [], "audio": []})
    subtitles: list[Subtitle] | None = None
    items: list[AlbumItem] | None = None
    canDownloadAsZip: bool = False
    # Internal cache map for stream resolutions
    directStreams: dict[str, Any] = Field(default_factory=dict, exclude=True)


class StreamTarget(BaseModel):
    mediaType: str  # "video" | "audio" | "photo"
    title: str
    author: str
    thumbnailUrl: str | None = None
    videoUrl: str | None = None
    audioUrl: str | None = None
    directUrl: str | None = None
    ext: str = "mp4"
    isDashMerge: bool = False
    needsTranscode: bool = False
    targetBitrate: int | None = None


class BaseExtractor(ABC):
    """Abstract base class for all platform extractors."""

    platform_name: str

    def __init__(self):
        self._cache: OrderedDict[str, tuple[float, ExtractionResponse]] = OrderedDict()
        self._locks: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()

    async def extract_cached(self, url: str) -> ExtractionResponse:
        # A preview and several range requests often arrive together for one URL.
        async with self._locks.setdefault(url, asyncio.Lock()):
            cached = self._cache.get(url)
            if cached and cached[0] > time.monotonic():
                return cached[1]
            self._cache.pop(url, None)
            await asyncio.to_thread(validate_url_ssrf, url)
            media = await self.extract(url)
            if not (media.items or media.formats.get("video") or media.formats.get("audio")
                    or (media.mediaType == "photo" and media.thumbnail)):
                raise ValueError("No downloadable media was found")
            if settings.cache_ttl_seconds > 0:
                self._cache[url] = (time.monotonic() + settings.cache_ttl_seconds, media)
                if len(self._cache) > 50:
                    self._cache.popitem(last=False)
            return media

    @abstractmethod
    def can_handle(self, url: str) -> bool:
        """Check if URL matches this platform's pattern."""

    async def resolve_url(self, url: str) -> str:
        """Resolve shortlinks (pin.it, fb.watch, vm.tiktok.com) to their canonical URLs."""
        try:
            async with media_client(
                follow_redirects=True,
                timeout=10.0,
                headers={
                    "User-Agent": (
                        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                        "AppleWebKit/537.36 (KHTML, like Gecko) "
                        "Chrome/128.0.0.0 Safari/537.36"
                    )
                },
            ) as client:
                resp = await client.head(url)
                return str(resp.url)
        except httpx.HTTPError:
            return url

    @abstractmethod
    async def extract(self, url: str) -> ExtractionResponse:
        """Extract media metadata and stream options."""

    async def get_stream_target(
        self, url: str, format_id: str, media_type: str, item_index: int = 0,
    ) -> StreamTarget:
        media = await self.extract_cached(url)
        if media_type in ("photo", "thumbnail") or (
            media_type == "video" and format_id in ("auto", "hd") and media.mediaType in ("photo", "album")
        ):
            return _photo_target(media, media_type, item_index)
        if media_type == "subtitles":
            tracks = media.subtitles or []
            track = next((t for t in tracks if t.lang == format_id), None)
            if not track or not track.url:
                raise FileNotFoundError("Subtitle language not found")
            return StreamTarget(mediaType="subtitles", title=media.title, author=media.author,
                                directUrl=track.url, ext=track.ext)
        if media_type == "audio":
            return _audio_target(media, format_id)
        return _video_target(media, format_id)


def _photo_target(media: ExtractionResponse, media_type: str, index: int) -> StreamTarget:
    photo_url = media.thumbnail
    ext = "jpg"
    if media_type != "thumbnail":
        if index < 0 or index >= (len(media.items) if media.items else 1):
            raise FileNotFoundError("Photo index is out of range")
        if media.items:
            photo_url = media.items[index].url
            ext = media.items[index].ext
        elif media.mediaType == "photo":
            photo_url = media.directStreams.get("direct_photo_url") or photo_url
            ext = media.directStreams.get("photo_ext", ext)
    if not photo_url:
        raise FileNotFoundError("Image not available")
    return StreamTarget(mediaType="photo", title=media.title, author=media.author,
                        directUrl=photo_url, ext=ext)


def _audio_target(media: ExtractionResponse, format_id: str) -> StreamTarget:
    source = media.directStreams.get("best_audio_url")
    if not source and media.formats.get("video"):
        source = media.formats["video"][0].rawVideoUrl
    if not source:
        raise FileNotFoundError("Audio stream not available")
    original = next((a for a in media.formats.get("audio", []) if a.formatId in ("original", "audio-original")), None)
    if format_id in ("original", "audio-original") and original:
        return StreamTarget(mediaType="audio", title=media.title, author=media.author,
                            directUrl=original.rawAudioUrl or source, ext=original.ext)
    is_aac = format_id in ("m4a", "aac", "m4a-aac")
    bitrates = {"mp3-128": 128, "mp3-192": 192, "mp3-320": 320, "mp3": 320}
    if not is_aac and format_id not in bitrates and format_id not in ("auto", "best"):
        raise FileNotFoundError("Audio format not available")
    bitrate = bitrates.get(format_id, 320)
    return StreamTarget(mediaType="audio", title=media.title, author=media.author,
                        audioUrl=source, thumbnailUrl=media.thumbnail, needsTranscode=True,
                        ext="m4a" if is_aac else "mp3", targetBitrate=160 if is_aac else bitrate)


def _video_target(media: ExtractionResponse, format_id: str) -> StreamTarget:
    videos = media.formats.get("video") or []
    selected = next((v for v in videos if v.formatId == format_id), None)
    if not selected and videos and format_id in ("auto", "hd", "best"):
        selected = next((v for v in videos if v.isDefault), videos[0])
    if not selected or not selected.rawVideoUrl:
        raise FileNotFoundError("Video format not available")
    merge = bool(selected.rawAudioUrl and selected.rawAudioUrl != selected.rawVideoUrl)
    return StreamTarget(mediaType="video", title=media.title, author=media.author,
                        videoUrl=selected.rawVideoUrl, audioUrl=selected.rawAudioUrl,
                        ext=selected.ext, isDashMerge=merge,
                        directUrl=selected.rawVideoUrl if selected.progressive and not merge else None)


_QUALITY_LABELS = {
    2160: "2160p 4K",
    1440: "1440p 2K",
    1080: "1080p Full HD",
    720: "720p HD",
    480: "480p SD",
}


def build_real_video_formats(
    video_candidates: list[dict[str, Any]],
    best_audio_url: str | None = None,
    check_muxed: bool = False,
) -> list[VideoFormat]:
    """Build deduplicated VideoFormat list from only the resolutions actually present."""
    by_tier: dict[int, list[dict[str, Any]]] = {}
    unsized: list[dict[str, Any]] = []

    for f in video_candidates:
        if not f.get("url"):
            continue
        w = f.get("width") or 0
        h = f.get("height") or 0
        tier = min(w, h) if (w and h) else h
        if tier and tier > 0:
            by_tier.setdefault(int(tier), []).append(f)
        else:
            unsized.append(f)

    video_formats: list[VideoFormat] = []
    for tier in sorted(by_tier.keys(), reverse=True):
        best = max(
            by_tier[tier],
            key=lambda f: (
                1 if f.get("ext") == "mp4" else 0,
                1 if (check_muxed and f.get("acodec") not in (None, "none")) else 0,
                f.get("tbr") or f.get("filesize") or f.get("filesize_approx") or 0,
            ),
        )
        w = best.get("width")
        h = best.get("height")
        has_muxed = check_muxed and (best.get("acodec") not in (None, "none"))
        video_formats.append(
            VideoFormat(
                formatId=f"{tier}p",
                label=_QUALITY_LABELS.get(tier, f"{tier}p"),
                ext="mp4",
                resolution=f"{w}x{h}" if (w and h) else None,
                filesizeApprox=best.get("filesize") or best.get("filesize_approx"),
                isDefault=False,
                progressive=best.get("protocol", "https") in ("https", "http") and best.get("ext") == "mp4",
                rawVideoUrl=best.get("url"),
                rawAudioUrl=None if has_muxed else best_audio_url,
            )
        )

    if not video_formats and unsized:
        best = max(unsized, key=lambda f: f.get("tbr") or f.get("filesize") or 0)
        has_muxed = check_muxed and (best.get("acodec") not in (None, "none"))
        video_formats.append(
            VideoFormat(
                formatId="best",
                label="Original Quality (MP4)",
                ext="mp4",
                filesizeApprox=best.get("filesize") or best.get("filesize_approx"),
                isDefault=True,
                progressive=best.get("protocol", "https") in ("https", "http") and best.get("ext") == "mp4",
                rawVideoUrl=best.get("url"),
                rawAudioUrl=None if has_muxed else best_audio_url,
            )
        )

    # Default to 1080p if available, else highest resolution <= 1080p, else first
    default_idx = next((i for i, vf in enumerate(video_formats) if vf.formatId == "1080p"), None)
    if default_idx is None and video_formats:
        under_1080 = next(
            (i for i, vf in enumerate(video_formats) if vf.formatId.endswith("p") and vf.formatId[:-1].isdigit() and int(vf.formatId[:-1]) <= 1080),
            0,
        )
        default_idx = under_1080
    if default_idx is not None and video_formats:
        video_formats[default_idx].isDefault = True

    return video_formats
