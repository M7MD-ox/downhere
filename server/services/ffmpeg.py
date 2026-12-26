"""FFmpeg 8.1.2 Real-time Streaming, Transcoding and Trimming Engine.

Pipelines implemented:
- 1080p DASH Video + Audio Stream Merger (-movflags frag_keyframe+empty_moov)
- High-fidelity Audio Transcoder (up to 320kbps MP3 or M4A/AAC) with embedded cover art & ID3v2 tags
- Server-side Video & Audio Trimmer (fast copy mode & accurate re-encode mode)
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncGenerator
from contextlib import aclosing, suppress
from pathlib import Path
from tempfile import TemporaryDirectory

from server.config import system_paths

logger = logging.getLogger("downme.ffmpeg")

CHUNK_SIZE = 64 * 1024  # 64 KB streaming chunks


class FFmpegError(RuntimeError):
    """The encoder failed before or during a download."""


class FFmpegService:
    def __init__(self, ffmpeg_bin: str | None = None):
        self.ffmpeg_bin = ffmpeg_bin or system_paths.ffmpeg_path

    async def _execute_ffmpeg_stream(
        self,
        args: list[str],
        output: Path | None = None,
    ) -> AsyncGenerator[bytes, None]:
        """Spawn FFmpeg subprocess and yield binary chunks from stdout directly to client."""
        cmd = [self.ffmpeg_bin, "-hide_banner", "-loglevel", "error"] + args
        proc = await asyncio.create_subprocess_exec(
            *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            stdin=asyncio.subprocess.DEVNULL,
        )
        assert proc.stdout is not None and proc.stderr is not None
        stderr_task = asyncio.create_task(self._drain_errors(proc.stderr))
        try:
            timeout = 300 if output else 60
            while chunk := await asyncio.wait_for(proc.stdout.read(CHUNK_SIZE), timeout=timeout):
                yield chunk
            if await proc.wait() != 0:
                logger.warning("FFmpeg failed (%s): %s", proc.returncode, await stderr_task)
                raise FFmpegError("Media processing failed")
            if output:
                with output.open("rb") as file:
                    while chunk := await asyncio.to_thread(file.read, CHUNK_SIZE):
                        yield chunk
        finally:
            if proc.returncode is None:
                with suppress(ProcessLookupError):
                    proc.kill()
                # Drain pending output so a full pipe cannot block subprocess cleanup.
                await proc.stdout.read()
                await proc.wait()
            await stderr_task

    @staticmethod
    async def _drain_errors(stderr: asyncio.StreamReader) -> str:
        tail = b""
        while chunk := await stderr.read(CHUNK_SIZE):
            tail = (tail + chunk)[-2048:]
        return tail.decode(errors="replace")

    def _build_base_args(self) -> list[str]:
        return [
            "-protocol_whitelist", "http,https,tcp,tls,crypto",
            "-rw_timeout", "15000000",
            "-user_agent", (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/128.0.0.0 Safari/537.36"
            ),
            "-reconnect", "1",
            "-reconnect_streamed", "1",
            "-reconnect_delay_max", "5",
        ]

    async def stream_dash_merge(
        self,
        video_url: str,
        audio_url: str,
        trim_start: str | None = None,
        trim_end: str | None = None,
        accurate_reencode: bool = False,
    ) -> AsyncGenerator[bytes, None]:
        """Merge separate DASH video and audio streams into a fragmented MP4 stream."""
        args: list[str] = self._build_base_args()

        if trim_start:
            args.extend(["-ss", trim_start])
        if trim_end:
            args.extend(["-to", trim_end])
        args.extend(["-i", video_url])
        args.extend(self._build_base_args())

        if trim_start:
            args.extend(["-ss", trim_start])
        if trim_end:
            args.extend(["-to", trim_end])
        args.extend(["-i", audio_url, "-map", "0:v:0", "-map", "1:a:0"])

        if accurate_reencode:
            args.extend([
                "-c:v", "libx264",
                "-preset", "fast",
                "-crf", "22",
                "-c:a", "aac",
                "-b:a", "192k",
                "-avoid_negative_ts", "make_zero",
            ])
        else:
            args.extend([
                "-c:v", "copy",
                "-c:a", "aac",
            ])

        args.extend([
            "-movflags", "frag_keyframe+empty_moov",
            "-f", "mp4",
            "pipe:1",
        ])

        async with aclosing(self._execute_ffmpeg_stream(args)) as stream:
            async for chunk in stream:
                yield chunk

    async def stream_video_cut(
        self,
        video_url: str,
        trim_start: str | None = None,
        trim_end: str | None = None,
        accurate_reencode: bool = False,
    ) -> AsyncGenerator[bytes, None]:
        """Stream or trim a single progressive MP4 video."""
        args: list[str] = self._build_base_args()

        if trim_start:
            args.extend(["-ss", trim_start])
        if trim_end:
            args.extend(["-to", trim_end])
        args.extend(["-i", video_url])

        if accurate_reencode:
            args.extend([
                "-c:v", "libx264",
                "-preset", "fast",
                "-crf", "22",
                "-c:a", "aac",
                "-b:a", "192k",
                "-avoid_negative_ts", "make_zero",
            ])
        else:
            args.extend([
                "-c", "copy",
            ])

        args.extend([
            "-movflags", "frag_keyframe+empty_moov",
            "-f", "mp4",
            "pipe:1",
        ])

        async with aclosing(self._execute_ffmpeg_stream(args)) as stream:
            async for chunk in stream:
                yield chunk

    async def stream_audio_transcode(
        self,
        audio_url: str,
        ext: str = "mp3",
        bitrate: int = 320,
        title: str | None = None,
        author: str | None = None,
        thumbnail_url: str | None = None,
        embed_cover: bool = True,
        trim_start: str | None = None,
        trim_end: str | None = None,
    ) -> AsyncGenerator[bytes, None]:
        """Transcode audio stream to high quality MP3 (libmp3lame) or Apple M4A/AAC with cover art."""
        args: list[str] = self._build_base_args()

        if trim_start:
            args.extend(["-ss", trim_start])
        if trim_end:
            args.extend(["-to", trim_end])
        args.extend(["-i", audio_url])

        if embed_cover and thumbnail_url:
            args.extend(self._build_base_args())
            args.extend([
                "-i", thumbnail_url, "-map", "0:a:0", "-map", "1:v:0", "-c:v", "mjpeg",
                "-disposition:v:0", "attached_pic",
                "-metadata:s:v", "title=Album cover", "-metadata:s:v", "comment=Cover (front)",
            ])
        else:
            args.extend(["-map", "0:a:0", "-vn"])

        if title:
            args.extend(["-metadata", f"title={title}"])
        if author:
            args.extend(["-metadata", f"artist={author}"])
        args.extend(["-b:a", f"{bitrate}k"])
        if ext == "mp3":
            args.extend(["-c:a", "libmp3lame", "-id3v2_version", "3", "-f", "mp3"])
        else:
            args.extend(["-c:a", "aac", "-f", "mp4"])

        if embed_cover and thumbnail_url:
            # FFmpeg must seek back to finalize ID3 artwork size and MP4 cover atoms.
            with TemporaryDirectory(prefix="downme-") as directory:
                output = Path(directory) / ("audio.mp3" if ext == "mp3" else "audio.m4a")
                async with aclosing(self._execute_ffmpeg_stream([*args, str(output)], output)) as stream:
                    async for chunk in stream:
                        yield chunk
            return

        if ext != "mp3":
            args.extend(["-movflags", "frag_keyframe+empty_moov"])
        async with aclosing(self._execute_ffmpeg_stream([*args, "pipe:1"])) as stream:
            async for chunk in stream:
                yield chunk


ffmpeg_service = FFmpegService()
