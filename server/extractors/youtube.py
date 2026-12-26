"""YouTube Platform Extractor.

Extracts multi-resolution video streams (defaulting to 1080p),
high-fidelity audio streams (MP3/M4A), max resolution thumbnails (JPG),
and subtitles (.srt/.vtt) using in-memory yt-dlp with Node.js challenge solving.
"""

from __future__ import annotations

import asyncio
from typing import Any

import yt_dlp

from server.config import settings, system_paths
from server.extractors.base import (
    URL_PATTERNS,
    AudioFormat,
    BaseExtractor,
    ExtractionResponse,
    Subtitle,
    build_real_video_formats,
)


class YouTubeExtractor(BaseExtractor):
    platform_name = "youtube"

    def can_handle(self, url: str) -> bool:
        return bool(URL_PATTERNS["youtube"].search(url))

    def _get_ydl_opts(self) -> dict[str, Any]:
        opts: dict[str, Any] = {
            "quiet": True,
            "no_warnings": True,
            "skip_download": True,
            "extract_flat": False,
            "noplaylist": True,
            "socket_timeout": 15,
        }
        if system_paths.node_path:
            opts["js_runtimes"] = {"node": {}}
        if settings.cookies_file:
            opts["cookiefile"] = settings.cookies_file
        return opts

    def _extract_sync(self, url: str) -> dict[str, Any]:
        with yt_dlp.YoutubeDL(self._get_ydl_opts()) as ydl:
            return ydl.extract_info(url, download=False) or {}

    async def extract(self, url: str) -> ExtractionResponse:
        resolved_url = await self.resolve_url(url)
        info = await asyncio.to_thread(self._extract_sync, resolved_url)

        if not info:
            raise ValueError(f"Could not extract info from YouTube URL: {url}")

        video_id = str(info.get("id") or "")
        title = str(info.get("title") or "YouTube Video")
        author = str(info.get("uploader") or info.get("channel") or "YouTube Creator")
        duration = int(info.get("duration") or 0)

        # 1. Thumbnails: Find highest resolution JPG thumbnail (maxresdefault with fallback to hqdefault)
        thumbnail_url = None
        thumbnails = info.get("thumbnails") or []
        # Filter for JPG/JPEG thumbnails
        jpg_thumbs = [t for t in thumbnails if t.get("url") and ".webp" not in t["url"].lower()]

        for t in reversed(jpg_thumbs):
            if "maxresdefault.jpg" in t["url"]:
                thumbnail_url = t["url"]
                break

        if not thumbnail_url and jpg_thumbs:
            best_thumb = max(
                jpg_thumbs,
                key=lambda x: (x.get("width") or 0) * (x.get("height") or 0),
            )
            thumbnail_url = best_thumb.get("url")

        if not thumbnail_url:
            thumbnail_url = f"https://i.ytimg.com/vi/{video_id}/maxresdefault.jpg" if video_id else None

        # 2. Formats: Separate video and audio streams
        all_formats = info.get("formats") or []

        # Find best audio stream
        best_audio = None
        audio_candidates = [
            f for f in all_formats
            if f.get("url") and f.get("acodec") != "none" and (f.get("vcodec") == "none" or not f.get("vcodec"))
        ]
        if audio_candidates:
            # Sort by audio bitrate (abr)
            best_audio = max(audio_candidates, key=lambda f: (f.get("abr") or 0))
        elif all_formats:
            # Fallback to any format containing audio
            with_audio = [f for f in all_formats if f.get("url") and f.get("acodec") != "none"]
            if with_audio:
                best_audio = max(with_audio, key=lambda f: (f.get("abr") or 0))

        # Build Video Formats list from only actual available resolutions
        video_candidates = [f for f in all_formats if f.get("vcodec") != "none"]
        video_formats = build_real_video_formats(
            video_candidates,
            best_audio_url=best_audio.get("url") if best_audio else None,
            check_muxed=True,
        )

        if not video_formats and not best_audio:
            raise ValueError("No downloadable YouTube stream found")

        # Build Audio Formats
        audio_formats: list[AudioFormat] = [
            AudioFormat(
                formatId="mp3-320",
                label="MP3 High Quality (320 kbps)",
                bitrate=320,
                ext="mp3",
                hasCoverArt=True,
                rawAudioUrl=best_audio.get("url") if best_audio else None,
            ),
            AudioFormat(
                formatId="mp3-192",
                label="MP3 Standard (192 kbps)",
                bitrate=192,
                ext="mp3",
                hasCoverArt=True,
                rawAudioUrl=best_audio.get("url") if best_audio else None,
            ),
            AudioFormat(
                formatId="m4a-aac",
                label="M4A / AAC (Apple Native)",
                bitrate=160,
                ext="m4a",
                hasCoverArt=True,
                rawAudioUrl=best_audio.get("url") if best_audio else None,
            ),
        ]

        # 3. Subtitles
        subtitles_list: list[Subtitle] = []
        raw_subs = info.get("subtitles") or {}
        raw_auto = info.get("automatic_captions") or {}

        # Combine manual and auto subtitles (prioritizing manual)
        combined_subs: dict[str, Any] = {**raw_auto, **raw_subs}
        for lang_code, formats in combined_subs.items():
            if not isinstance(formats, list):
                continue
            # Look for srt or vtt
            srt_vtt = next(
                (sf for sf in formats if sf.get("ext") in ("srt", "vtt")),
                None,
            )
            if srt_vtt and srt_vtt.get("url"):
                lang_label = lang_code.upper()
                if lang_code == "en":
                    lang_label = "English"
                elif lang_code == "ar":
                    lang_label = "Arabic (العربية)"
                subtitles_list.append(
                    Subtitle(
                        lang=lang_code,
                        label=lang_label,
                        ext=srt_vtt.get("ext", "srt"),
                        url=srt_vtt.get("url"),
                    )
                )

        # Pick best muxed progressive MP4 for instant in-app preview & trim preview
        progressive_mp4s = [
            f for f in all_formats
            if f.get("url") and f.get("vcodec") != "none" and f.get("acodec") != "none" and f.get("ext") == "mp4"
        ]
        preview_url = (
            max(progressive_mp4s, key=lambda f: f.get("height") or 0).get("url")
            if progressive_mp4s
            else (video_formats[0].rawVideoUrl if video_formats and not video_formats[0].rawAudioUrl else None)
        )

        # Store direct URLs in hidden directStreams map for instant retrieval during download
        direct_streams: dict[str, Any] = {
            "title": title,
            "author": author,
            "thumbnail": thumbnail_url,
            "preview_url": preview_url,
            "best_audio_url": best_audio.get("url") if best_audio else None,
        }
        for vf in video_formats:
            direct_streams[vf.formatId] = {
                "video_url": vf.rawVideoUrl,
                "audio_url": vf.rawAudioUrl,
            }

        return ExtractionResponse(
            success=True,
            platform="youtube",
            id=video_id,
            title=title,
            author=author,
            duration=duration,
            thumbnail=thumbnail_url,
            previewUrl=preview_url,
            mediaType="video" if video_formats else "audio",
            formats={"video": video_formats, "audio": audio_formats if best_audio else []},
            subtitles=subtitles_list if subtitles_list else None,
            items=None,
            canDownloadAsZip=False,
            directStreams=direct_streams,
        )
