"""Open upstream media before committing a successful HTTP response."""

import asyncio
from contextlib import aclosing

import httpx
from fastapi import HTTPException
from fastapi.responses import Response, StreamingResponse

from server.extractors.base import StreamTarget
from server.services.ffmpeg import FFmpegError, ffmpeg_service
from server.utils.remote import IMAGE_TYPES, media_client, validate_url_ssrf
from server.utils.sanitizer import build_content_disposition, sanitize_filename


def _disposition(title, ext, inline):
    return build_content_disposition(sanitize_filename(title, ext), "inline" if inline else "attachment")


class MediaResponse(StreamingResponse):
    """Always close the input, even if the client disconnects during a send."""

    def __init__(self, stream, **kwargs):
        self.stream = stream
        super().__init__(stream, **kwargs)

    async def __call__(self, scope, receive, send):
        async with aclosing(self.stream):
            await super().__call__(scope, receive, send)


async def _fetch_chunks(target, byte_range, headers):
    # Only restart before any bytes have been exposed to the downloader.
    for attempt in range(2):
        started = False
        try:
            async with aclosing(_read_source(target, byte_range, headers)) as source:
                async for chunk in source:
                    started = True
                    yield chunk
            return
        except httpx.TransportError:
            if started or attempt:
                raise
            headers.clear()
            headers["X-Content-Type-Options"] = "nosniff"


async def _read_source(target, byte_range, headers):
    request_headers = {"User-Agent": "Mozilla/5.0", "Accept-Encoding": "identity"}
    if byte_range and target.mediaType in ("video", "audio"):
        request_headers["Range"] = byte_range
    async with media_client(follow_redirects=True, timeout=30, headers=request_headers) as client:
        url = target.directUrl
        fallback = url.replace("maxresdefault.jpg", "hqdefault.jpg").replace("maxresdefault.webp", "hqdefault.jpg")
        candidates = [url, fallback] if target.mediaType == "photo" and fallback != url else [url]
        for candidate in candidates:
            async with client.stream("GET", candidate) as upstream:
                if upstream.status_code == 404 and candidate != candidates[-1]:
                    continue
                _check_response(upstream, target, headers)
                async for chunk in upstream.aiter_bytes():
                    yield chunk
                return


def _check_response(upstream, target, headers):
    if upstream.status_code == 416:
        byte_range = upstream.headers.get("content-range")
        raise HTTPException(416, "Requested range not available",
                            headers={"Content-Range": byte_range} if byte_range else None)
    if upstream.status_code not in (200, 206):
        raise HTTPException(404 if upstream.status_code == 404 else 502, "Could not retrieve the media")
    mime = upstream.headers.get("content-type", "").split(";")[0].strip().lower()
    if target.mediaType == "photo":
        if mime not in IMAGE_TYPES:
            raise HTTPException(502, "Source did not return a supported image")
        headers["Content-Type"] = mime
        target.ext = IMAGE_TYPES[mime]
    elif mime in ("text/html", "application/json"):
        raise HTTPException(502, "Source did not return the requested media")
    elif target.mediaType == "subtitles":
        headers["Content-Type"] = "text/plain; charset=utf-8"
    elif mime.startswith(target.mediaType + "/"):
        headers["Content-Type"] = mime
    elif mime not in ("", "application/octet-stream", "binary/octet-stream"):
        raise HTTPException(502, "Unexpected media content type")
    if "content-encoding" not in upstream.headers and "content-length" in upstream.headers:
        headers["Content-Length"] = upstream.headers["content-length"]
    if upstream.status_code == 206:
        if "content-range" not in upstream.headers:
            raise HTTPException(502, "Incomplete range response")
        headers["Content-Range"] = upstream.headers["content-range"]
    if upstream.status_code == 206 or upstream.headers.get("accept-ranges") == "bytes":
        headers["Accept-Ranges"] = "bytes"


async def _encode(target, trim, cover):
    for url in {target.audioUrl, target.videoUrl, target.directUrl} - {None}:
        await asyncio.to_thread(validate_url_ssrf, url)
    if target.mediaType == "audio":
        async with aclosing(_audio_chunks(target, trim, cover)) as audio:
            async for chunk in audio:
                yield chunk
        return
    trim = {**trim, "accurate_reencode": any(trim.values())}
    if target.isDashMerge:
        stream = ffmpeg_service.stream_dash_merge(target.videoUrl, target.audioUrl, **trim)
    else:
        stream = ffmpeg_service.stream_video_cut(target.videoUrl, **trim)
    async with aclosing(stream):
        async for chunk in stream:
            yield chunk


async def _audio_chunks(target, trim, cover):
    thumbnail = target.thumbnailUrl if cover else None
    if thumbnail:
        try:
            await asyncio.to_thread(validate_url_ssrf, thumbnail)
        except ValueError:
            thumbnail = None
    for with_cover in ([True, False] if thumbnail else [False]):
        stream = ffmpeg_service.stream_audio_transcode(
            audio_url=target.audioUrl or target.directUrl, ext=target.ext,
            bitrate=target.targetBitrate or 192, title=target.title, author=target.author,
            thumbnail_url=thumbnail, embed_cover=with_cover, **trim,
        )
        started = False
        try:
            async with aclosing(stream):
                async for chunk in stream:
                    started = True
                    yield chunk
            return
        except FFmpegError:
            if started or not with_cover:
                raise


async def _with_first_chunk(stream, first):
    async with aclosing(stream):
        yield first
        async for chunk in stream:
            yield chunk


async def download_response(target: StreamTarget, request, trim, cover) -> Response:
    headers = {"X-Content-Type-Options": "nosniff"}
    direct = target.directUrl and not any(trim.values()) and not target.needsTranscode
    if direct or target.mediaType in ("photo", "subtitles"):
        stream = _fetch_chunks(target, request.headers.get("range"), headers)
    else:
        # FFmpeg writes MP4 video and either MP3 or AAC in an M4A container.
        if target.mediaType == "video":
            target.ext = "mp4"
        elif target.ext != "mp3":
            target.ext = "m4a"
        stream = _encode(target, trim, cover)
    try:
        first = await anext(stream)
    except (StopAsyncIteration, FFmpegError, httpx.HTTPError, httpx.InvalidURL) as exc:
        raise HTTPException(502, "Could not read media from the source. Try another format.") from exc
    except (asyncio.TimeoutError, TimeoutError) as exc:
        raise HTTPException(504, "Media processing timed out") from exc
    except OSError as exc:
        raise HTTPException(503, "FFmpeg could not be started") from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    inline = request.query_params.get("inline") in ("1", "true")
    headers["Content-Disposition"] = _disposition(target.title, target.ext, inline)
    mime = "video/mp4" if target.mediaType == "video" else ("audio/mpeg" if target.ext == "mp3" else "audio/mp4")
    return MediaResponse(_with_first_chunk(stream, first), headers=headers, media_type=mime,
                         status_code=206 if "Content-Range" in headers else 200)
