"""Real FFmpeg checks using a short, locally generated silent video."""

import asyncio
import json
import subprocess
import threading
import unittest
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from fastapi import Request

from server.config import system_paths
from server.extractors.base import StreamTarget
from server.services.download import download_response
from server.services.ffmpeg import FFmpegError, ffmpeg_service


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass


class MediaProcessingTests(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        temp = TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.root = Path(temp.name)
        subprocess.run([
            system_paths.ffmpeg_path, "-v", "error", "-f", "lavfi", "-i", "color=size=160x90:rate=10",
            "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo", "-t", "4", "-c:v", "libx264",
            "-c:a", "aac", "-movflags", "+faststart", str(cls.root / "clip.mp4"),
        ], check=True)
        subprocess.run([
            system_paths.ffmpeg_path, "-v", "error", "-i", str(cls.root / "clip.mp4"),
            "-frames:v", "1", str(cls.root / "cover.jpg"),
        ], check=True)
        source = ThreadingHTTPServer(("127.0.0.1", 0), partial(QuietHandler, directory=temp.name))
        cls.addClassCleanup(source.server_close)
        cls.addClassCleanup(source.shutdown)
        threading.Thread(target=source.serve_forever, daemon=True).start()
        cls.url = f"http://127.0.0.1:{source.server_port}/clip.mp4"

    async def probe(self, stream, name):
        output = self.root / name
        with output.open("wb") as dest:
            async for chunk in stream:
                dest.write(chunk)
        report = await asyncio.to_thread(subprocess.check_output, [
            system_paths.ffprobe_path or "ffprobe", "-v", "error", "-show_streams", "-show_format",
            "-of", "json", str(output),
        ])
        return json.loads(report)

    async def test_audio_only_trim_respects_bitrate_and_removes_video(self):
        stream = ffmpeg_service.stream_audio_transcode(
            self.url, bitrate=128, trim_start="1", trim_end="3", embed_cover=False,
        )
        report = await self.probe(stream, "trim.mp3")
        self.assertEqual([s["codec_name"] for s in report["streams"]], ["mp3"])
        self.assertEqual(int(report["streams"][0]["bit_rate"]), 128000)
        self.assertAlmostEqual(float(report["format"]["duration"]), 2, delta=0.1)

    async def test_cover_and_arabic_metadata_survive_streaming(self):
        for ext in ("mp3", "m4a"):
            with self.subTest(ext=ext):
                stream = ffmpeg_service.stream_audio_transcode(
                    self.url, ext=ext, title="مقطع", thumbnail_url=self.url.replace("clip.mp4", "cover.jpg"),
                )
                report = await self.probe(stream, "cover." + ext)
                self.assertEqual(report["format"]["tags"]["title"], "مقطع")
                self.assertEqual(report["streams"][1]["disposition"]["attached_pic"], 1)
                self.assertAlmostEqual(float(report["format"]["duration"]), 4, delta=0.1)

    async def test_webm_trim_returns_an_mp4_with_matching_headers(self):
        await asyncio.to_thread(subprocess.run, [
            system_paths.ffmpeg_path, "-v", "error", "-i", str(self.root / "clip.mp4"),
            "-c:v", "libvpx", "-deadline", "realtime", "-c:a", "libopus", str(self.root / "clip.webm"),
        ], check=True)
        source = self.url.replace("clip.mp4", "clip.webm")
        target = StreamTarget(mediaType="video", title="clip", author="test", ext="webm",
                              directUrl=source, videoUrl=source)
        request = Request({"type": "http", "headers": [], "query_string": b""})
        trim = {"trim_start": "1", "trim_end": "3"}
        # The test fixture runs on loopback. Network policy remains enabled in production.
        with patch("server.services.download.validate_url_ssrf") as validate:
            response = await download_response(target, request, trim, False)
        validate.assert_called_once_with(source)
        report = await self.probe(response.body_iterator, "trimmed.mp4")
        self.assertEqual(response.headers["content-type"], "video/mp4")
        self.assertIn("clip.mp4", response.headers["content-disposition"])
        self.assertIn("mp4", report["format"]["format_name"].split(","))
        self.assertEqual([s["codec_name"] for s in report["streams"]], ["h264", "aac"])
        self.assertAlmostEqual(float(report["format"]["duration"]), 2, delta=0.3)

    async def test_dash_merge_keeps_both_tracks(self):
        stream = ffmpeg_service.stream_dash_merge(
            self.url, self.url, trim_start="1", trim_end="3", accurate_reencode=True,
        )
        report = await self.probe(stream, "merged.mp4")
        self.assertEqual([s["codec_type"] for s in report["streams"]], ["video", "audio"])
        self.assertAlmostEqual(float(report["format"]["duration"]), 2, delta=0.3)

    async def test_missing_media_raises_instead_of_completing_an_empty_download(self):
        with self.assertLogs("downme.ffmpeg"), self.assertRaises(FFmpegError):
            await anext(ffmpeg_service.stream_video_cut(self.url + ".missing"))
