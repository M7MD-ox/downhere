"""DownMe Milestone M4 Full-Stack Integration Verification Suite.

Tests FastAPI unified serving, static assets, Content-Type headers,
SPA fallback, security barriers, and API endpoint integration.
"""

from __future__ import annotations

import asyncio
import io
import socket
import subprocess
import zipfile
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

from server.main import app
from server.services.updater_service import updater_service

client = TestClient(app)


def public_dns(host, *args, **kwargs):
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0))]


async def sample_source(transport, request):
    path = request.url.path
    if path == "/resource/PinResource/get/":
        return httpx.Response(200, json={"resource_response": {"data": {
            "images": {"orig": {"url": "https://cdn.example.org/cover.jpg"}},
            "videos": {"video_list": {"V_720P": {"url": "https://cdn.example.org/pin.mp4", "height": 720}}},
        }}})
    if path == "/api/":
        return httpx.Response(200, json={"code": 0, "data": {
            "images": ["https://cdn.example.org/image/jpeg", "https://cdn.example.org/image/png"]
        }})
    if path == "/unavailable.jpg":
        return httpx.Response(200 if request.method == "HEAD" else 404, headers={"Content-Type": "image/jpeg"})
    if path.endswith(("jpeg", ".jpg")):
        return httpx.Response(200, headers={"Content-Type": "image/jpeg"}, content=b"\xff\xd8\xff\xd9")
    if path.endswith("png"):
        return httpx.Response(200, headers={"Content-Type": "image/png"}, content=b"\x89PNG")
    if path.endswith(".mp4") and request.headers.get("Range") == "bytes=2-4":
        return httpx.Response(206, headers={"Content-Type": "video/mp4", "Content-Range": "bytes 2-4/6"},
                              content=b"cde")
    if path.endswith(".mp4"):
        return httpx.Response(200, headers={"Content-Type": "video/mp4"}, content=b"abcdef")
    if path == "/missing":
        return httpx.Response(404)
    return httpx.Response(200, headers={"Content-Type": "text/html"}, text="No media")


def offline_source(test):
    return patch("socket.getaddrinfo", public_dns)(
        patch.object(httpx.AsyncHTTPTransport, "handle_async_request", sample_source)(test)
    )


def test_root_and_index_html():
    """Verify / and /index.html serve src/index.html with UTF-8 HTML header."""
    for path in ["/", "/index.html"]:
        resp = client.get(path)
        assert resp.status_code == 200, f"Failed for {path}"
        assert "text/html" in resp.headers.get("content-type", "")
        content = resp.text

        # 1. Title & Meta
        assert "downhere" in content
        assert "apple-mobile-web-app-capable" in content

        # 2. Font Preloads
        assert "/fonts/thmanyahsans-Regular.otf" in content
        assert "/fonts/thmanyahsans-Bold.otf" in content
        assert "/fonts/thmanyahsans-Medium.otf" in content

        # 3. All 8 Required ES Modules Loaded
        required_scripts = [
            "/js/api.js",
            "/js/preview.js",
            "/js/trimmer.js",
            "/js/dragdrop.js",
            "/js/share-target.js",
            "/js/clipboard.js",
            "/js/app.js",
        ]
        for script in required_scripts:
            assert f'src="{script}"' in content, f"Missing script tag for {script}"

        # 4. Service Worker Registration
        assert "navigator.serviceWorker.register('/sw.js'" in client.get("/js/app.js").text

        # 5. Core DOM IDs
        required_ids = [
            "url-input",
            "extract-btn",
            "clipboard-banner",
            "clipboard-download-btn",
            "drag-drop-overlay",
            "media-preview-card",
            "trimmer-container",
            "album-gallery-container",
        ]
        for dom_id in required_ids:
            assert f'id="{dom_id}"' in content, f"Missing DOM element id '{dom_id}'"


def test_manifest_webmanifest():
    """Verify /manifest.webmanifest serves with application/manifest+json and valid schema."""
    resp = client.get("/manifest.webmanifest")
    assert resp.status_code == 200
    assert "application/manifest+json" in resp.headers.get("content-type", "")

    manifest = resp.json()
    assert manifest.get("name") == "downhere — Media Downloader"
    assert manifest.get("display") == "standalone"
    assert "share_target" in manifest
    assert manifest["share_target"]["action"] == "/"
    assert manifest["share_target"]["params"]["url"] == "url"
    assert len(manifest.get("icons", [])) >= 4


def test_service_worker():
    """Verify /sw.js serves application/javascript with Service-Worker-Allowed: /."""
    resp = client.get("/sw.js")
    assert resp.status_code == 200
    assert "application/javascript" in resp.headers.get("content-type", "")
    assert resp.headers.get("service-worker-allowed") == "/"

    sw_text = resp.text
    assert "CACHE_NAME" in sw_text
    assert "/fonts/thmanyahsans-Regular.otf" in sw_text
    assert "/offline.html" in sw_text


def test_offline_fallback_html():
    """Verify /offline.html serves valid HTML with auto-reconnect listeners."""
    resp = client.get("/offline.html")
    assert resp.status_code == 200
    assert "text/html" in resp.headers.get("content-type", "")
    content = resp.text
    assert "Offline" in content
    assert "thmanyahsans" in content
    assert "addEventListener('online'" in content


def test_thmanyah_fonts_mime_types():
    """Verify all 5 local Thmanyah font weights serve with font/otf."""
    weights = ["Light", "Regular", "Medium", "Bold", "Black"]
    for weight in weights:
        path = f"/fonts/thmanyahsans-{weight}.otf"
        resp = client.get(path)
        assert resp.status_code == 200, f"Font missing: {path}"
        assert resp.headers.get("content-type") == "font/otf", f"Incorrect MIME for {path}"
        assert len(resp.content) > 200000, f"Font file abnormally small: {path}"


def test_css_stylesheets():
    """Verify all 3 CSS stylesheets serve with text/css."""
    sheets = ["apple-theme.css", "thmanyah-typography.css", "components.css"]
    for sheet in sheets:
        path = f"/css/{sheet}"
        resp = client.get(path)
        assert resp.status_code == 200, f"CSS missing: {path}"
        assert "text/css" in resp.headers.get("content-type", "")


def test_js_modules():
    """Verify all JavaScript modules serve with application/javascript."""
    modules = [
        "app.js",
        "api.js",
        "preview.js",
        "trimmer.js",
        "dragdrop.js",
        "health.js",
        "clipboard.js",
        "share-target.js",
    ]
    for mod in modules:
        path = f"/js/{mod}"
        resp = client.get(path)
        assert resp.status_code == 200, f"JS missing: {path}"
        assert "application/javascript" in resp.headers.get("content-type", "")


def test_icons_and_apple_shortcut():
    """Verify PWA icons, favicon, and iOS Apple Shortcut definition."""
    assert client.get("/icons/icon-192x192.png").headers.get("content-type") == "image/png"
    assert client.get("/icons/icon-512x512.png").headers.get("content-type") == "image/png"
    assert "image/svg+xml" in client.get("/icons/favicon.svg").headers.get("content-type", "")

    sc_resp = client.get("/shortcuts/DownMe.shortcut")
    assert sc_resp.status_code == 200
    assert sc_resp.headers.get("content-type") == "application/octet-stream"
    assert b"WFWorkflowActions" in sc_resp.content


def test_spa_client_side_routing_fallback():
    """Verify arbitrary client SPA routes fallback to src/index.html with 200 OK."""
    spa_routes = ["/watch", "/feed", "/pwa/install", "/shared-link"]
    for route in spa_routes:
        resp = client.get(route)
        assert resp.status_code == 200
        assert "text/html" in resp.headers.get("content-type", "")
        assert "downhere" in resp.text


def test_api_404_isolation():
    """Verify unknown API routes return structured 404 JSON, NOT HTML."""
    resp = client.get("/api/unknown_endpoint")
    assert resp.status_code == 404
    assert resp.headers.get("content-type") == "application/json"
    assert resp.json() == {"detail": "API route not found"}


@offline_source
def test_api_health():
    """Verify /api/health returns operational status and 4 platform probes."""
    resp = client.get("/api/health")
    assert resp.status_code == 200
    assert resp.headers.get("content-type") == "application/json"
    data = resp.json()
    assert data["status"] in ("healthy", "operational")
    assert "platforms" in data
    for platform in ["youtube", "facebook", "tiktok", "pinterest"]:
        assert platform in data["platforms"]
        assert data["platforms"][platform]["status"] in ("operational", "degraded", "healthy")


def test_api_system_update():
    """Verify /api/system/update endpoint returns valid yt-dlp status."""
    resp = client.post("/api/system/update", json={"checkOnly": True})
    assert resp.status_code == 200
    assert resp.headers.get("content-type") == "application/json"
    data = resp.json()
    assert data.get("success") is True
    assert "currentVersion" in data


@offline_source
@patch("yt_dlp.YoutubeDL.YoutubeDL.extract_info", lambda *args, **kwargs: {})
def test_api_extract_validation():
    """Verify /api/extract validates input and rejects invalid URLs with 400."""
    empty_resp = client.post("/api/extract", json={"url": "   "})
    assert empty_resp.status_code == 400

    unsupported_resp = client.post("/api/extract", json={"url": "https://example.com/not-media"})
    assert unsupported_resp.status_code == 400


@offline_source
@patch("yt_dlp.YoutubeDL.YoutubeDL.extract_info", lambda *args, **kwargs: {"id": "sample", "formats": [
    {"url": "https://cdn.example.org/sample.mp4", "vcodec": "h264", "acodec": "aac", "ext": "mp4"}
]})
def test_api_download_thumbnail():
    """Verify /api/download retrieves thumbnails with valid image/jpeg headers."""
    yt_url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
    resp = client.get("/api/download", params={
        "url": yt_url,
        "formatId": "thumbnail",
        "mediaType": "thumbnail"
    })
    assert resp.status_code == 200
    assert resp.headers.get("content-type") == "image/jpeg"
    assert "Content-Disposition" in resp.headers
    assert resp.content[:2] == b"\xff\xd8"  # JPEG Magic Bytes


@offline_source
def test_api_download_zip():
    """Verify /api/download/zip streams a valid in-memory zip archive."""
    payload = {
        "albumTitle": "Test_Album",
        "items": [
            {"index": 1, "url": "https://httpbin.org/image/jpeg", "filename": "test1.jpg"},
            {"index": 2, "url": "https://httpbin.org/image/png", "filename": "test2.png"}
        ]
    }
    resp = client.post("/api/download/zip", json=payload)
    assert resp.status_code == 200
    assert resp.headers.get("content-type") == "application/zip"
    assert 'filename="Test_Album.zip"' in resp.headers.get("Content-Disposition", "")

    # Validate ZIP integrity
    zip_buffer = io.BytesIO(resp.content)
    with zipfile.ZipFile(zip_buffer, "r") as zf:
        namelist = zf.namelist()
        assert "test1.jpg" in namelist
        assert "test2.png" in namelist


@offline_source
def test_album_index_downloads_selected_image_and_rejects_unknown_index():
    """Album selection and image MIME type must agree."""
    params = {"url": "https://www.tiktok.com/@test/photo/123", "mediaType": "photo",
              "formatId": "original", "itemIndex": 1, "inline": 1}
    response = client.get("/api/download", params=params)
    assert response.status_code == 200
    assert response.content == b"\x89PNG"
    assert response.headers["content-disposition"].startswith("inline;")
    assert response.headers["content-type"] == "image/png"
    assert client.get("/api/download", params={**params, "itemIndex": 2}).status_code == 404


@offline_source
def test_original_video_range_returns_the_selected_bytes():
    """An original video must support seeking without being mistaken for a photo."""
    url = "https://cdn.example.org/clip.mp4"
    extracted = client.post("/api/extract", json={"url": url}).json()
    assert extracted["serverProcessing"]
    params = {"url": url, "formatId": extracted["formats"]["video"][0]["formatId"]}
    response = client.get("/api/download", params=params, headers={"Range": "bytes=2-4"})
    assert response.status_code == 206 and response.content == b"cde"
    assert response.headers["content-range"] == "bytes 2-4/6"
    assert 'filename="clip.mp4"' in response.headers["content-disposition"]


@offline_source
def test_incomplete_album_is_not_served_as_success():
    """A missing image must not result in a partial ZIP."""
    items = [{"index": i, "url": f"https://cdn.example.org/{path}"}
             for i, path in enumerate(["image/jpeg", "missing"])]
    response = client.post("/api/download/zip", json={"items": items})
    assert response.status_code == 502 and "detail" in response.json()


@offline_source
def test_missing_qualities_do_not_silently_download_a_different_format():
    url = "https://cdn.example.org/original.mp4"
    assert client.get("/api/download", params={"url": url}).content == b"abcdef"
    for kind, fmt in (("video", "1080p"), ("audio", "mp3-512")):
        result = client.get("/api/download", params={"url": url, "mediaType": kind, "formatId": fmt})
        assert result.status_code == 404


def test_invalid_trim_times_are_rejected_before_extraction():
    """Non-finite, malformed and empty trim intervals cannot start a download."""
    for end in ("NaN", "Inf", "1:60", "0", "12:60:00", "1e300"):
        response = client.get("/api/download", params={"url": "https://example.org/clip.mp4", "trimEnd": end})
        assert response.status_code == 400
        assert any(word in response.json()["detail"].lower() for word in ("trim", "timecode"))


@offline_source
def test_missing_image_fails_before_stream_headers_are_sent():
    """A failed image fetch must return JSON instead of a successful empty stream."""
    params = {"url": "https://cdn.example.org/unavailable.jpg", "mediaType": "photo"}
    response = client.get("/api/download", params=params)
    assert response.status_code == 404 and response.json()["detail"]


@offline_source
@patch("yt_dlp.YoutubeDL.YoutubeDL.extract_info", lambda *args, **kwargs: {})
def test_pin_resource_video_has_a_usable_preview_and_thumbnail():
    """Pinterest resource fallback must expose URLs instead of thumbnail objects."""
    response = client.post("/api/extract", json={"url": "https://www.pinterest.com/pin/123/"})
    assert response.status_code == 200
    assert response.json()["thumbnail"] == "https://cdn.example.org/cover.jpg"
    assert response.json()["previewUrl"] == "https://cdn.example.org/pin.mp4"


@patch("socket.getaddrinfo", public_dns)
def test_photo_download_recovers_from_one_connection_drop():
    attempts = 0

    async def unreliable_source(transport, request):
        nonlocal attempts
        if request.method == "GET":
            attempts += 1
            if attempts == 1:
                raise httpx.ReadError("Connection dropped", request=request)
        return await sample_source(transport, request)

    with patch.object(httpx.AsyncHTTPTransport, "handle_async_request", unreliable_source):
        response = client.get("/api/download", params={
            "url": "https://cdn.example.org/retry.png", "mediaType": "photo",
        })
    assert response.status_code == 200
    assert response.content == b"\x89PNG"
    assert attempts == 2


@offline_source
def test_download_filenames_preserve_the_extension_and_fit_windows():
    from urllib.parse import unquote

    for name in ("CON.other", "صورة" * 100, "عربي.png"):
        response = client.get("/api/download", params={
            "url": "https://cdn.example.org/title.png", "mediaType": "photo", "filename": name,
        })
        assert response.status_code == 200
        filename = unquote(response.headers["content-disposition"].split("UTF-8''")[1])
        assert len(filename.encode()) <= 180
        assert filename.endswith(".png") and filename.count(".png") == 1
        assert not filename.startswith("CON.")


def test_update_errors_and_version_changes_are_reported():
    with patch("server.services.updater_service.subprocess.run", side_effect=subprocess.TimeoutExpired("uv", 60)):
        failed = asyncio.run(updater_service.update_ytdlp())
    assert not failed.success
    with patch("server.services.updater_service.subprocess.run") as install, patch.object(
        updater_service, "get_current_version", side_effect=["1.0", "2.0"]
    ):
        updated = asyncio.run(updater_service.update_ytdlp())
    install.assert_called_once()
    assert updated.success and updated.previousVersion == "1.0" and updated.currentVersion == "2.0"


@patch.object(updater_service, "update_ytdlp")
def test_remote_updates_are_rejected(update):
    """An anonymous request cannot modify the installed packages."""
    assert client.post("/api/system/update").status_code == 403
    update.assert_not_called()


if __name__ == "__main__":
    import unittest

    suite = unittest.TestSuite(
        unittest.FunctionTestCase(fn)
        for name, fn in sorted(globals().items())
        if name.startswith("test_") and callable(fn)
    )
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    raise SystemExit(0 if result.wasSuccessful() and result.testsRun else 1)
