"""Universal Fallback Platform Extractor (yt-dlp + Direct Media).

Supports 1,800+ platforms supported by yt-dlp (Instagram, Twitter/X, Vimeo,
SoundCloud, Reddit, Twitch, Dailymotion, Threads, etc.) as well as direct
media/file URLs (.mp4, .mp3, .jpg, .png, .gif, .webp).
"""

from __future__ import annotations

import asyncio
import re
from typing import Any
from urllib.parse import unquote, urlparse

import httpx
import yt_dlp

from server.config import settings, system_paths
from server.extractors.base import (
    AudioFormat,
    BaseExtractor,
    ExtractionResponse,
    Subtitle,
    VideoFormat,
    build_real_video_formats,
)
from server.utils.remote import IMAGE_TYPES, media_client

HTTP_URL_RE = re.compile(r"^https?://[^\s/$.?#].[^\s]*$", re.IGNORECASE)


class UniversalExtractor(BaseExtractor):
    platform_name = "universal"

    def can_handle(self, url: str) -> bool:
        return bool(HTTP_URL_RE.match(url.strip()))

    def _get_ydl_opts(self) -> dict[str, Any]:
        opts: dict[str, Any] = {
            "quiet": True,
            "no_warnings": True,
            "skip_download": True,
            "extract_flat": False,
            "noplaylist": True,
            "socket_timeout": 20,
        }
        if system_paths.node_path:
            opts["js_runtimes"] = {"node": {}}
        if settings.cookies_file:
            opts["cookiefile"] = settings.cookies_file
        return opts

    def _extract_sync(self, url: str) -> dict[str, Any]:
        with yt_dlp.YoutubeDL(self._get_ydl_opts()) as ydl:
            return ydl.extract_info(url, download=False) or {}

    def _detect_platform_label(self, info: dict[str, Any], url: str) -> str:
        key = str(info.get("extractor_key") or info.get("extractor") or "").lower()
        if "instagram" in key:
            return "instagram"
        if "twitter" in key or "x.com" in url.lower():
            return "twitter"
        if "soundcloud" in key:
            return "soundcloud"
        if "vimeo" in key:
            return "vimeo"
        if "reddit" in key:
            return "reddit"
        if "twitch" in key:
            return "twitch"
        if key and key != "generic":
            return key.split(":")[0]
        host = (urlparse(url).hostname or "web").replace("www.", "")
        return host.split(".")[0] or "web"

    async def _probe_direct_media(self, url: str) -> ExtractionResponse | None:
        """Inspect the source headers without loading an entire media file."""
        try:
            async with media_client(
                follow_redirects=True,
                timeout=10.0,
                headers={"User-Agent": "Mozilla/5.0"},
            ) as client:
                resp = await client.head(url)
                if resp.status_code in (403, 405, 501):
                    async with client.stream("GET", url) as probe:
                        resp = probe
                if resp.status_code >= 400:
                    return None
                ctype = (resp.headers.get("content-type") or "").lower()
                clen_raw = resp.headers.get("content-length")
                clen = int(clen_raw) if clen_raw and clen_raw.isdigit() else None
        except httpx.HTTPError:
            return None

        parsed = urlparse(url)
        path_name = unquote(parsed.path.rstrip("/").split("/")[-1]) or "media_file"
        ext = path_name.split(".")[-1].lower() if "." in path_name else ""
        host = (parsed.hostname or "web").replace("www.", "")
        title = path_name.rsplit(".", 1)[0] or host

        if ctype.startswith("video/"):
            ext = {"video/mp4": "mp4", "video/webm": "webm"}.get(ctype.split(";")[0], ext or "mp4")
            vf = VideoFormat(
                formatId="original",
                label=f"Original Video ({ext.upper()})",
                ext=ext,
                filesizeApprox=clen,
                isDefault=True,
                rawVideoUrl=url,
            )
            return ExtractionResponse(
                success=True,
                platform=host.split(".")[0] or "web",
                id=path_name,
                title=title,
                author=host,
                previewUrl=url,
                mediaType="video",
                formats={"video": [vf], "audio": []},
                directStreams={"original": {"video_url": url, "audio_url": None}, "title": path_name, "author": host},
            )

        if ctype.startswith("audio/"):
            ext = {"audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/ogg": "ogg", "audio/wav": "wav"}.get(ctype.split(";")[0], ext or "mp3")
            af = AudioFormat(
                formatId="original",
                label=f"Original Audio ({ext.upper()})",
                bitrate=192,
                ext=ext,
                hasCoverArt=False,
                rawAudioUrl=url,
            )
            return ExtractionResponse(
                success=True,
                platform=host.split(".")[0] or "web",
                id=path_name,
                title=title,
                author=host,
                mediaType="audio",
                formats={"video": [], "audio": [af]},
                directStreams={"best_audio_url": url, "title": path_name, "author": host},
            )

        if ctype.startswith("image/"):
            ext = IMAGE_TYPES.get(ctype.split(";")[0].strip())
            if not ext:
                raise ValueError("Unsupported image format")
            return ExtractionResponse(
                success=True,
                platform=host.split(".")[0] or "web",
                id=path_name,
                title=title,
                author=host,
                thumbnail=url,
                mediaType="photo",
                formats={"video": [], "audio": []},
                directStreams={"direct_photo_url": url, "photo_ext": ext, "title": path_name, "author": host},
            )

        return None

    async def extract(self, url: str) -> ExtractionResponse:
        clean_url = url.strip()

        if urlparse(clean_url).path.lower().endswith((".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif", ".mp4", ".mp3", ".m4a", ".webm", ".wav", ".ogg")):
            direct = await self._probe_direct_media(clean_url)
            if direct:
                return direct

        info: dict[str, Any] = {}
        yt_error: Exception | None = None
        try:
            info = await asyncio.to_thread(self._extract_sync, clean_url)
        except yt_dlp.utils.DownloadError as exc:
            yt_error = exc

        if not info:
            direct = await self._probe_direct_media(clean_url)
            if direct:
                return direct
            raise ValueError("No downloadable media found at this URL.") from yt_error

        # If yt-dlp returned a playlist/carousel wrapper, unwrap first item
        if info.get("_type") == "playlist" and info.get("entries"):
            entries = [e for e in info["entries"] if e]
            if entries:
                info = entries[0]

        platform_label = self._detect_platform_label(info, clean_url)
        video_id = str(info.get("id") or "media")
        title = str(info.get("title") or f"{platform_label.capitalize()} Media")
        author = str(info.get("uploader") or info.get("channel") or info.get("artist") or platform_label.capitalize())
        duration = int(info.get("duration") or 0)
        thumbnail_url = info.get("thumbnail")

        # Handle direct image/media URLs matched as GenericIE (including unknown_video)
        raw_ext = str(info.get("ext") or "").lower()
        if raw_ext in ("jpg", "jpeg", "png", "webp", "gif", "bmp", "avif"):
            photo_ext = "jpg" if raw_ext == "jpeg" else raw_ext
            photo_url = info.get("url") or clean_url
            return ExtractionResponse(
                success=True,
                platform=platform_label,
                id=video_id,
                title=title,
                author=author,
                thumbnail=photo_url,
                mediaType="photo",
                formats={"video": [], "audio": []},
                directStreams={"direct_photo_url": photo_url, "photo_ext": photo_ext, "title": title, "author": author},
            )

        if raw_ext == "unknown_video" or (not info.get("formats") and info.get("extractor_key") == "Generic"):
            direct = await self._probe_direct_media(clean_url)
            if direct:
                return direct

        if not thumbnail_url and info.get("thumbnails"):
            thumbs = [t for t in info["thumbnails"] if t.get("url")]
            if thumbs:
                thumbnail_url = thumbs[-1]["url"]

        all_formats = info.get("formats") or []
        direct_url = info.get("url")

        # Identify best audio
        best_audio = None
        audio_candidates = [
            f for f in all_formats
            if f.get("url") and f.get("acodec") != "none" and (f.get("vcodec") == "none" or not f.get("vcodec"))
        ]
        if audio_candidates:
            best_audio = max(audio_candidates, key=lambda f: (f.get("abr") or 0))
        elif all_formats:
            with_audio = [f for f in all_formats if f.get("url") and f.get("acodec") != "none"]
            if with_audio:
                best_audio = max(with_audio, key=lambda f: (f.get("abr") or 0))

        # Build Video Formats from only actual available resolutions
        video_candidates = [f for f in all_formats if f.get("vcodec") != "none" and f.get("url")]
        video_formats = build_real_video_formats(
            video_candidates,
            best_audio_url=best_audio.get("url") if best_audio else None,
            check_muxed=True,
        )
        if not video_formats and direct_url and info.get("ext") in ("mp4", "mov", "webm", "mkv"):
            video_formats.append(
                VideoFormat(
                    formatId="best",
                    label="Original Quality (MP4)",
                    ext="mp4",
                    isDefault=True,
                    progressive=info.get("ext") == "mp4" and info.get("protocol", "https") in ("http", "https"),
                    rawVideoUrl=direct_url,
                )
            )

        # Audio formats
        audio_source_url = (best_audio.get("url") if best_audio else None) or (
            direct_url if not video_formats else None
        )
        audio_formats: list[AudioFormat] = []
        if audio_source_url or video_formats:
            fallback_src = audio_source_url or (video_formats[0].rawVideoUrl if video_formats else None)
            audio_formats = [
                AudioFormat(
                    formatId="mp3-320",
                    label="MP3 High Quality (320 kbps)",
                    bitrate=320,
                    ext="mp3",
                    hasCoverArt=bool(thumbnail_url),
                    rawAudioUrl=fallback_src,
                ),
                AudioFormat(
                    formatId="mp3-192",
                    label="MP3 Standard (192 kbps)",
                    bitrate=192,
                    ext="mp3",
                    hasCoverArt=bool(thumbnail_url),
                    rawAudioUrl=fallback_src,
                ),
                AudioFormat(
                    formatId="m4a-aac",
                    label="M4A / AAC (Apple Native)",
                    bitrate=160,
                    ext="m4a",
                    hasCoverArt=bool(thumbnail_url),
                    rawAudioUrl=fallback_src,
                ),
            ]

        # Subtitles
        subtitles_list: list[Subtitle] = []
        raw_subs = info.get("subtitles") or {}
        for lang_code, formats in raw_subs.items():
            if not isinstance(formats, list):
                continue
            srt_vtt = next((sf for sf in formats if sf.get("ext") in ("srt", "vtt")), None)
            if srt_vtt and srt_vtt.get("url"):
                subtitles_list.append(
                    Subtitle(
                        lang=lang_code,
                        label=lang_code.upper(),
                        ext=srt_vtt.get("ext", "srt"),
                        url=srt_vtt.get("url"),
                    )
                )

        direct_streams: dict[str, Any] = {
            "title": title,
            "author": author,
            "thumbnail": thumbnail_url,
            "best_audio_url": audio_source_url or (video_formats[0].rawVideoUrl if video_formats else None),
        }
        for vf in video_formats:
            direct_streams[vf.formatId] = {
                "video_url": vf.rawVideoUrl,
                "audio_url": vf.rawAudioUrl,
            }

        muxed_mp4s = [
            f for f in all_formats
            if f.get("url") and f.get("vcodec") != "none" and f.get("acodec") != "none" and f.get("ext") == "mp4"
        ]
        preview_url = (
            max(muxed_mp4s, key=lambda f: f.get("height") or 0).get("url")
            if muxed_mp4s
            else (video_formats[0].rawVideoUrl if video_formats and not video_formats[0].rawAudioUrl else None)
        )

        media_type = "video" if video_formats else "audio"

        return ExtractionResponse(
            success=True,
            platform=platform_label,
            id=video_id,
            title=title,
            author=author,
            duration=duration,
            thumbnail=thumbnail_url,
            previewUrl=preview_url,
            mediaType=media_type,
            formats={"video": video_formats, "audio": audio_formats},
            subtitles=subtitles_list if subtitles_list else None,
            items=None,
            canDownloadAsZip=False,
            directStreams=direct_streams,
        )
