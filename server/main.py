"""DownMe FastAPI Application & Route Dispatcher.

Handles:
- POST /api/extract
- GET  /api/download
- POST /api/download/zip
- GET  /api/health
- POST /api/system/update
- Static file serving on / (PWA client & Thmanyah fonts)
"""

from __future__ import annotations

import asyncio
import logging
import mimetypes
import re
from pathlib import Path

import httpx
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel, Field
from yt_dlp.utils import DownloadError

from server.config import settings
from server.extractors import get_extractor
from server.extractors.base import ExtractionResponse
from server.services.download import download_response
from server.services.health_service import health_service
from server.services.updater_service import updater_service
from server.services.zip_service import ZipAlbumRequest, zip_service
from server.utils.remote import MAX_URL_LENGTH
from server.utils.sanitizer import build_content_disposition, sanitize_filename

# Explicitly register modern web & font MIME types in Python registry
mimetypes.add_type("font/otf", ".otf")
mimetypes.add_type("font/ttf", ".ttf")
mimetypes.add_type("font/woff", ".woff")
mimetypes.add_type("font/woff2", ".woff2")
mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/javascript", ".mjs")

# MIME mapping for FileResponse overrides
MIME_MAP = {
    ".otf": "font/otf",
    ".ttf": "font/ttf",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".webmanifest": "application/manifest+json",
    ".js": "application/javascript",
    ".mjs": "application/javascript",
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".shortcut": "application/octet-stream",
}


def create_static_file_response(path: Path) -> FileResponse:
    """Build a FileResponse with strict MIME type and PWA headers."""
    suffix = path.suffix.lower()
    media_type = MIME_MAP.get(suffix) or mimetypes.guess_type(str(path))[0] or "application/octet-stream"
    headers: dict[str, str] = {}
    if path.name == "sw.js":
        headers["Service-Worker-Allowed"] = "/"
        headers["Cache-Control"] = "no-cache"
    return FileResponse(path, media_type=media_type, headers=headers if headers else None)


# Logging setup
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)

app = FastAPI(
    title="DownMe Media Extraction API",
    description="Apple-minimalist media extraction and streaming service",
    version="1.0.0",
)

# CORS middleware
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    expose_headers=["Content-Disposition", "Content-Length", "Content-Range"],
    allow_methods=["*"],
    allow_headers=["*"],
)


# Request schemas
class ExtractRequest(BaseModel):
    url: str = Field(max_length=MAX_URL_LENGTH)


def parse_trim_timestamp(val: str) -> float:
    """Accept seconds, MM:SS or HH:MM:SS, with optional fractional seconds."""
    parts = val.strip().split(":")
    if not re.fullmatch(r"(?:[0-9]{1,8}:){0,2}[0-9]{1,8}(?:\.[0-9]{1,6})?", val.strip()):
        raise ValueError("Invalid trim time. Use seconds, MM:SS or HH:MM:SS.")
    if any(float(part) >= 60 for part in parts[1:]):
        raise ValueError("Invalid minute or second in timecode")
    return sum(float(part) * 60 ** index for index, part in enumerate(reversed(parts)))


def _trim_options(start, end):
    try:
        start_sec = parse_trim_timestamp(start) if start and start.strip() else None
        end_sec = parse_trim_timestamp(end) if end and end.strip() else None
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    if end_sec is not None and end_sec <= (start_sec or 0):
        raise HTTPException(400, "trimEnd must be greater than trimStart")
    return {
        "trim_start": f"{start_sec:.6f}" if start_sec else None,
        "trim_end": f"{end_sec:.6f}" if end_sec is not None else None,
    }


async def _resolve_media(url, *selection):
    clean_url = url.strip()
    if not clean_url or "\x00" in url:
        raise HTTPException(400, "A valid media URL is required")
    try:
        extractor = get_extractor(clean_url)
        operation = (extractor.get_stream_target(clean_url, *selection)
                     if selection else extractor.extract_cached(clean_url))
        return await asyncio.wait_for(operation, timeout=50)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(404, str(exc)) from exc
    except asyncio.TimeoutError as exc:
        raise HTTPException(504, "Extraction timed out. Please retry.") from exc
    except (DownloadError, httpx.HTTPError, httpx.InvalidURL) as exc:
        raise HTTPException(502, "The source is unavailable or requires sign-in.") from exc


@app.post("/api/extract", response_model=ExtractionResponse)
async def extract_media(req: ExtractRequest):
    return await _resolve_media(req.url)


@app.get("/api/download")
async def download_media(
    request: Request,
    url: str = Query(..., max_length=MAX_URL_LENGTH),
    formatId: str = "auto",
    mediaType: str = "video",
    trimStart: str | None = None,
    trimEnd: str | None = None,
    embedCover: bool = True,
    filename: str | None = Query(None, max_length=512),
    itemIndex: int | None = Query(None, ge=0),
    photoIndex: int = Query(0, ge=0),
    subtitleLang: str | None = None,
):
    trim = _trim_options(trimStart, trimEnd)
    if mediaType not in ("audio", "video", "thumbnail", "photo", "subtitles"):
        raise HTTPException(400, "Unsupported media type")
    if mediaType == "subtitles" and subtitleLang:
        formatId = subtitleLang
    index = itemIndex if itemIndex is not None else photoIndex
    target = await _resolve_media(url, formatId, mediaType, index)
    if filename:
        target.title = filename
    return await download_response(target, request, trim, embedCover)


@app.post("/api/download/zip")
async def download_album_zip(req: ZipAlbumRequest):
    """Only deliver archives containing all selected images."""
    try:
        zip_bytes = await zip_service.build_album_zip_bytes(req.items)
    except FileNotFoundError as exc:
        raise HTTPException(404, "An album image was empty") from exc
    except httpx.HTTPError as exc:
        raise HTTPException(502, "Failed to retrieve all selected images") from exc
    except (ValueError, httpx.InvalidURL) as exc:
        raise HTTPException(400, str(exc)) from exc
    filename = sanitize_filename(req.albumTitle, ext="zip", default_name="album.zip")
    return Response(zip_bytes, media_type="application/zip",
                    headers={"Content-Disposition": build_content_disposition(filename)})


@app.get("/api/health")
async def get_health():
    """Live platform probe and engine latency monitor."""
    return await health_service.check_health()


class UpdateRequest(BaseModel):
    checkOnly: bool = False


@app.post("/api/system/update")
async def trigger_update(request: Request, options: UpdateRequest | None = None):
    if options and options.checkOnly:
        version = updater_service.get_current_version()
        return {"success": version != "unknown", "currentVersion": version}
    local = {"127.0.0.1", "::1", "localhost"}
    if not request.client or request.client.host not in local or request.url.hostname not in local:
        raise HTTPException(403, "Run updates on the local server")
    origin = request.headers.get("origin")
    if origin and origin != str(request.base_url).rstrip("/"):
        raise HTTPException(403, "Updates require a same-origin request")
    return await updater_service.update_ytdlp()


# Root SPA route
@app.get("/", response_class=FileResponse)
@app.head("/")
async def serve_root():
    """Serve the primary SPA index.html on root /."""
    src_index = settings.src_dir / "index.html"
    if src_index.is_file():
        return create_static_file_response(src_index)
    public_index = settings.public_dir / "index.html"
    if public_index.is_file():
        return create_static_file_response(public_index)
    return JSONResponse(
        status_code=200,
        content={"service": "DownMe Backend Service", "status": "running"},
    )


# Static file fallback / SPA client serving
@app.api_route("/{full_path:path}", methods=["GET", "HEAD"])
async def serve_static_or_spa(full_path: str):
    """Serve PWA client, Thmanyah font assets, icons, or SPA index.html."""
    if full_path.startswith("api/"):
        raise HTTPException(status_code=404, detail="API route not found")

    clean_path = full_path.strip("/")
    if not clean_path or clean_path == "index.html":
        src_index = settings.src_dir / "index.html"
        if src_index.is_file():
            return create_static_file_response(src_index)

    if clean_path == "shortcuts/DownMe.shortcut":
        clean_path = "shortcuts/downhere.shortcut"

    for root in (settings.public_dir, settings.src_dir):
        try:
            asset = (root / clean_path).resolve()
            if asset.is_relative_to(root.resolve()) and asset.is_file():
                return create_static_file_response(asset)
        except (OSError, ValueError, RuntimeError) as exc:
            raise HTTPException(400, "Invalid asset path") from exc

    if clean_path.startswith(("js/", "css/", "fonts/", "icons/", "shortcuts/")):
        raise HTTPException(404, "Static asset not found")

    # 3. SPA fallback to src/index.html or public/index.html
    src_index = settings.src_dir / "index.html"
    if src_index.is_file():
        return create_static_file_response(src_index)

    public_index = settings.public_dir / "index.html"
    if public_index.is_file():
        return create_static_file_response(public_index)

    return JSONResponse(
        status_code=200,
        content={"service": "DownMe Backend Service", "status": "running"},
    )
