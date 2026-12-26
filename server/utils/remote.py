"""Shared validation for media URLs, including each HTTP redirect."""

import asyncio
import ipaddress
import socket
from urllib.parse import urlsplit

import httpx

MAX_URL_LENGTH = 8192
IMAGE_TYPES = {
    "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
    "image/gif": "gif", "image/avif": "avif", "image/bmp": "bmp",
}


def validate_url_ssrf(url: str) -> None:
    if len(url) > MAX_URL_LENGTH or "\\" in url or any(ord(c) < 32 for c in url):
        raise ValueError("Invalid media URL")
    parsed = urlsplit(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("A public HTTP or HTTPS URL is required")
    if parsed.username is not None or parsed.password is not None or parsed.port == 0:
        raise ValueError("Invalid media URL")
    try:
        addresses = socket.getaddrinfo(parsed.hostname, None, type=socket.SOCK_STREAM)
    except (OSError, UnicodeError) as exc:
        raise ValueError("Cannot resolve media hostname") from exc
    if not addresses:
        raise ValueError("Cannot resolve media hostname")
    for address in addresses:
        ip = ipaddress.ip_address(address[4][0])
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
            ip = ip.ipv4_mapped
        if not ip.is_global or ip.is_multicast or ip.is_reserved:
            raise ValueError("Local or private network addresses are not permitted")


async def _validate_request(request: httpx.Request) -> None:
    await asyncio.to_thread(validate_url_ssrf, str(request.url))


def media_client(**options) -> httpx.AsyncClient:
    return httpx.AsyncClient(event_hooks={"request": [_validate_request]}, **options)
