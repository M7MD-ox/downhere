"""In-Memory Streaming ZIP Archive Service.

Downloads multi-photo albums (from TikTok, Pinterest, etc.) in-memory
and streams a fully standard, uncorrupted ZIP archive directly to the client.
"""

from __future__ import annotations

import asyncio
import io
import zipfile
from pathlib import Path

from pydantic import BaseModel, Field

from server.utils.remote import IMAGE_TYPES, MAX_URL_LENGTH, media_client
from server.utils.sanitizer import sanitize_filename

CHUNK_SIZE = 64 * 1024
MAX_ITEMS = 25
MAX_ITEM_BYTES = 15 * 1024 * 1024
MAX_TOTAL_BYTES = 45 * 1024 * 1024


def sanitize_zip_entry_filename(raw_filename: str | None, index: int) -> str:
    """Sanitize client-supplied ZIP entry filenames to prevent Zip Slip path traversal."""
    default_name = f"photo_{index:02d}.jpg"
    if not raw_filename or not raw_filename.strip():
        return default_name

    # Normalize backslashes to forward slashes and take filename component only
    norm = raw_filename.replace("\\", "/")
    pure_name = Path(norm).name

    # Remove any traversal segments and illegal directory delimiters
    pure_name = pure_name.replace("..", "").replace("/", "").replace("\\", "").strip(". ")
    clean = sanitize_filename(pure_name, default_name=default_name)
    clean = clean.replace("..", "").replace("/", "").replace("\\", "").strip(". ")
    return clean or default_name


class ZipAlbumItem(BaseModel):
    index: int
    url: str = Field(max_length=MAX_URL_LENGTH)
    filename: str | None = Field(None, max_length=512)


class ZipAlbumRequest(BaseModel):
    albumTitle: str = Field("album", max_length=1024)
    items: list[ZipAlbumItem] = Field(max_length=MAX_ITEMS)


class ZipService:
    def __init__(self, max_concurrent: int = 5):
        self.semaphore = asyncio.Semaphore(max_concurrent)

    async def _fetch_item_bytes(self, client, item, remaining) -> tuple[str, bytes]:
        async with self.semaphore, client.stream("GET", item.url, timeout=20.0) as resp:
            resp.raise_for_status()
            if resp.status_code != 200:
                raise ValueError("Incomplete image response")
            ext = IMAGE_TYPES.get(resp.headers.get("content-type", "").split(";")[0].lower())
            if not ext:
                raise ValueError("Expected a supported image for every album entry")
            filename = sanitize_zip_entry_filename(item.filename, item.index)
            filename = sanitize_filename(Path(filename).stem, ext=ext)
            content = bytearray()
            async for chunk in resp.aiter_bytes(CHUNK_SIZE):
                if len(content) + len(chunk) > MAX_ITEM_BYTES or len(chunk) > remaining[0]:
                    raise ValueError("Album exceeds the image or ZIP size limit")
                remaining[0] -= len(chunk)
                content.extend(chunk)
            if not content:
                raise FileNotFoundError("Empty image")
            return filename, bytes(content)

    async def build_album_zip_bytes(self, items: list[ZipAlbumItem]) -> bytes:
        if not items or len(items) > MAX_ITEMS:
            raise ValueError(f"Select between 1 and {MAX_ITEMS} images")
        remaining = [MAX_TOTAL_BYTES]
        async with media_client(headers={"User-Agent": "Mozilla/5.0"}, follow_redirects=True) as client:
            tasks = [asyncio.create_task(self._fetch_item_bytes(client, entry, remaining)) for entry in items]
            try:
                downloaded = await asyncio.gather(*tasks)
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
        return self._pack(downloaded)

    @staticmethod
    def _pack(downloaded: list[tuple[str, bytes]]) -> bytes:
        zip_buffer = io.BytesIO()
        used = set()
        with zipfile.ZipFile(zip_buffer, mode="w", compression=zipfile.ZIP_STORED) as archive:
            for filename, content in downloaded:
                candidate = filename
                counter = 1
                while candidate.casefold() in used:
                    counter += 1
                    candidate = f"{Path(filename).stem}_{counter}{Path(filename).suffix}"
                used.add(candidate.casefold())
                archive.writestr(candidate, content)
        return zip_buffer.getvalue()


zip_service = ZipService()

