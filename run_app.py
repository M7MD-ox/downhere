#!/usr/bin/env python3
"""DownMe Unified Application Runner.

Launch DownMe personal media downloader and PWA with a single command:
    uv run python run_app.py
    or
    npm start
"""

import asyncio
import sys
import webbrowser

import uvicorn

from server.config import settings, system_paths


def browser_url(host: str, port: int) -> str:
    if host in ("0.0.0.0", "::"):
        host = "localhost"
    if ":" in host:
        host = f"[{host}]"
    return f"http://{host}:{port}"


class BrowserServer(uvicorn.Server):
    """Open the local app only after Uvicorn has successfully bound its socket."""

    async def startup(self, sockets=None):
        await super().startup(sockets)
        if self.started:
            port = self.servers[0].sockets[0].getsockname()[1]
            url = browser_url(self.config.host, port)
            try:
                opened = await asyncio.to_thread(webbrowser.open, url)
            except (OSError, webbrowser.Error):
                opened = False
            if not opened:
                print(f"Open {url} in your browser.", flush=True)


def print_banner():
    banner = f"""
======================================================================
  DownMe - Personal Media Downloader & PWA
  Unified Full-Stack Server
======================================================================
  Server Address:    {browser_url(settings.host, settings.port)}
  Local Network:     http://{settings.host}:{settings.port}
  API Docs (Swagger):http://localhost:{settings.port}/docs
  FastAPI Backend:   server/main.py
  Static PWA Client: src/ (Index, CSS, JS) & public/ (Fonts, Icons)
----------------------------------------------------------------------
  Runtime Environment:
    Python:          {sys.version.split()[0]}
    Node.js:         {system_paths.node_version}
    FFmpeg:          {system_paths.ffmpeg_version}
    yt-dlp:          {system_paths.yt_dlp_version}
======================================================================
"""
    print(banner, flush=True)


def main():
    print_banner()
    if "--open" in sys.argv[1:]:
        config = uvicorn.Config("server.main:app", host=settings.host, port=settings.port)
        BrowserServer(config).run()
        return
    uvicorn.run(
        "server.main:app",
        host=settings.host,
        port=settings.port,
        reload=settings.debug,
        log_level="info",
    )


if __name__ == "__main__":
    main()
