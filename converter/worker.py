#!/usr/bin/env python3
from __future__ import annotations

import json
import os
import shutil
import subprocess
import time
from pathlib import Path

ROOT = Path(os.environ.get("CONVERTER_JOBS_DIR", "/jobs"))
TIMEOUT_SECONDS = int(os.environ.get("CONVERTER_TIMEOUT_SECONDS", "120"))
MAX_SOURCE_BYTES = int(os.environ.get("CONVERTER_MAX_SOURCE_BYTES", str(32 * 1024 * 1024)))
MAX_OUTPUT_BYTES = int(os.environ.get("CONVERTER_MAX_OUTPUT_BYTES", str(17 * 1024 * 1024)))
FORMATS = {"fb2", "mobi", "azw3", "docx", "rtf", "txt", "html", "pdf"}


def atomic_json(path: Path, payload: dict) -> None:
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    os.replace(temp, path)


def safe_text(value: object, limit: int) -> str:
    text = " ".join(str(value or "").split())
    return "".join(char for char in text if ord(char) >= 32 and ord(char) != 127)[:limit]


def inspect_pdf(source_path: Path) -> None:
    info = subprocess.run(
        ["/usr/bin/pdfinfo", str(source_path)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        timeout=20,
        check=False,
        text=True,
    )
    details = info.stdout.lower()
    if info.returncode != 0:
        raise ValueError("PDF is malformed or password-protected")
    if "encrypted:" in details and "yes" in details.split("encrypted:", 1)[1].splitlines()[0]:
        raise ValueError("DRM or password-protected files cannot be converted")
    text = subprocess.run(
        ["/usr/bin/pdftotext", "-f", "1", "-l", "10", "-enc", "UTF-8", str(source_path), "-"],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=30,
        check=False,
        text=True,
    )
    readable = "".join(char for char in text.stdout if char.isalnum())
    if text.returncode != 0 or len(readable) < 200:
        raise ValueError("PDF has no usable text layer; send the original PDF instead")


def convert(request_path: Path) -> None:
    claimed = request_path.with_suffix(".working")
    try:
        os.replace(request_path, claimed)
    except FileNotFoundError:
        return
    job_dir = claimed.parent
    result_path = job_dir / "result.json"
    output_path = job_dir / "output.epub"
    try:
        request = json.loads(claimed.read_text(encoding="utf-8"))
        source_format = str(request.get("sourceFormat", "")).lower()
        if source_format not in FORMATS:
            raise ValueError("unsupported source format")
        source_path = job_dir / f"input.{source_format}"
        if not source_path.is_file() or source_path.is_symlink():
            raise ValueError("input file is missing")
        source_size = source_path.stat().st_size
        if source_size <= 0 or source_size > MAX_SOURCE_BYTES:
            raise ValueError("input file size is outside the allowed range")
        if source_format == "pdf":
            inspect_pdf(source_path)

        title = safe_text(request.get("title"), 300)
        author = safe_text(request.get("author"), 200)
        language = safe_text(request.get("language"), 20)
        command = [
            "/opt/calibre/ebook-convert",
            str(source_path),
            str(output_path),
            "--output-profile", "generic_eink",
            "--epub-version", "2",
            "--epub-max-image-size", "1600x1600",
            "--disable-font-rescaling",
        ]
        if title:
            command.extend(["--title", title])
        if author:
            command.extend(["--authors", author])
        if language:
            command.extend(["--language", language])

        env = {
            "HOME": "/work/home",
            "TMPDIR": "/work/tmp",
            "CALIBRE_CONFIG_DIRECTORY": "/work/config",
            "PATH": "/opt/calibre:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            "LANG": "C.UTF-8",
        }
        for directory in (Path(env["HOME"]), Path(env["TMPDIR"]), Path(env["CALIBRE_CONFIG_DIRECTORY"])):
            directory.mkdir(parents=True, exist_ok=True)
        completed = subprocess.run(
            command,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=TIMEOUT_SECONDS,
            check=False,
            env=env,
            text=True,
        )
        if completed.returncode != 0:
            tail = safe_text(completed.stdout[-2000:], 2000)
            lowered = tail.lower()
            if "drm" in lowered or "encrypted" in lowered or "password" in lowered:
                raise ValueError("DRM or password-protected files cannot be converted")
            raise RuntimeError("ebook-convert failed")
        if not output_path.is_file() or output_path.is_symlink():
            raise RuntimeError("converter did not create an EPUB")
        output_size = output_path.stat().st_size
        if output_size <= 0 or output_size > MAX_OUTPUT_BYTES:
            raise ValueError("converted EPUB is outside the delivery size limit")
        with output_path.open("rb") as handle:
            if handle.read(2) != b"PK":
                raise RuntimeError("converter output is not an EPUB archive")
        atomic_json(result_path, {"status": "ok", "size": output_size})
    except subprocess.TimeoutExpired:
        output_path.unlink(missing_ok=True)
        atomic_json(result_path, {"status": "error", "code": "timeout", "message": "Конвертация превысила лимит времени"})
    except Exception as error:
        output_path.unlink(missing_ok=True)
        message = safe_text(error, 500) or "conversion failed"
        atomic_json(result_path, {"status": "error", "code": "conversion", "message": message})
    finally:
        claimed.unlink(missing_ok=True)
        shutil.rmtree("/work/home", ignore_errors=True)
        shutil.rmtree("/work/tmp", ignore_errors=True)
        shutil.rmtree("/work/config", ignore_errors=True)


def main() -> None:
    ROOT.mkdir(parents=True, exist_ok=True)
    print("converter-worker started", flush=True)
    while True:
        found = False
        for request in sorted(ROOT.glob("*/request.json")):
            found = True
            convert(request)
        if not found:
            time.sleep(0.25)


if __name__ == "__main__":
    main()
