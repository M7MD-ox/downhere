"""Update the extractor package in the current DownMe installation."""

import asyncio
import logging
import shutil
import subprocess
import sys
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

from pydantic import BaseModel

from server.config import settings

logger = logging.getLogger("downme.updater")


class UpdateResponse(BaseModel):
    success: bool
    previousVersion: str
    currentVersion: str
    message: str


def _update_command() -> list[str]:
    uv = shutil.which("uv")
    if not uv:
        return [sys.executable, "-m", "pip", "install", "-U", "yt-dlp"]
    # Keep the lockfile in sync so the next uv run retains the upgrade.
    root = settings.base_dir
    if (root / "uv.lock").is_file() and Path(sys.prefix).resolve() == (root / ".venv").resolve():
        return [uv, "sync", "--inexact", "--no-install-project", "--upgrade-package", "yt-dlp"]
    return [uv, "pip", "install", "--python", sys.executable, "-U", "yt-dlp"]


class UpdaterService:
    def __init__(self):
        self._lock = asyncio.Lock()

    @staticmethod
    def get_current_version() -> str:
        try:
            return version("yt-dlp")
        except PackageNotFoundError:
            return "unknown"

    async def update_ytdlp(self) -> UpdateResponse:
        async with self._lock:
            previous = self.get_current_version()
            try:
                await asyncio.to_thread(
                    subprocess.run, _update_command(), cwd=settings.base_dir,
                    capture_output=True, timeout=60, check=True,
                )
            except (OSError, subprocess.SubprocessError) as exc:
                logger.warning("Extractor update failed: %s", exc)
                return UpdateResponse(
                    success=False, previousVersion=previous, currentVersion=self.get_current_version(),
                    message="Update failed. Check the server logs and retry.",
                )
            current = self.get_current_version()
            if current == "unknown":
                message = "Could not verify the installed version."
            elif current == previous:
                message = "yt-dlp is up to date."
            else:
                message = f"yt-dlp updated to {current}. Restart DownMe to use the new version."
            return UpdateResponse(
                success=current != "unknown", previousVersion=previous, currentVersion=current,
                message=message,
            )


updater_service = UpdaterService()


if __name__ == "__main__":
    result = asyncio.run(updater_service.update_ytdlp())
    print(result.message)
    raise SystemExit(0 if result.success else 1)
