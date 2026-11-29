#!/usr/bin/env python3
"""Validate and reproducibly package the offline Otzaria plugin (stdlib only)."""
import argparse
import hashlib
import json
import os
import re
import shutil
import zipfile
from html.parser import HTMLParser
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1]


class LocalResources(HTMLParser):
    def __init__(self):
        super().__init__()
        self.paths = set()

    def handle_starttag(self, tag, attrs):
        for key, value in attrs:
            if key not in ("src", "href") or not value:
                continue
            if value.startswith(("#", "data:", "http:", "https:", "mailto:")):
                continue
            self.paths.add(value.split("?", 1)[0].split("#", 1)[0])


def validate():
    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    if manifest.get("id") != "book-catalog":
        raise ValueError("Unexpected plugin ID")
    version = manifest.get("version", "")
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?", version):
        raise ValueError("Invalid plugin version")
    files = json.loads((ROOT / "plugin-files.json").read_text(encoding="utf-8"))
    if not isinstance(files, list) or not files or len(set(files)) != len(files):
        raise ValueError("Plugin file list must contain unique paths")
    for name in files:
        path = PurePosixPath(name)
        if path.is_absolute() or ".." in path.parts or str(path) != name:
            raise ValueError(f"Unsafe plugin path: {name}")
        if not (ROOT / name).is_file() or (ROOT / name).is_symlink():
            raise ValueError(f"Missing or linked plugin file: {name}")
    required = {"manifest.json", "THIRD_PARTY_LICENSES.txt", "excel-worker.js", "excel-stream-writer.js", "xlsx.full.min.js"}
    for entry in (manifest["entrypoint"], manifest["contributes"]["background"]["entrypoint"]):
        required.add(entry)
        parser = LocalResources()
        parser.feed((ROOT / entry).read_text(encoding="utf-8"))
        required.update(str(PurePosixPath(entry).parent / path) for path in parser.paths)
    # Classic scripts, lazy factories and worker resources use local .js names.
    # Validate references in every shipped script, including background loaders.
    for name in files:
        if name.endswith(".js") and name != "xlsx.full.min.js":
            source_text = (ROOT / name).read_text(encoding="utf-8")
            required.update(re.findall(r"['\"]([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.js)['\"]", source_text))
    missing = required.difference(files)
    if missing:
        raise ValueError(f"Runtime resources omitted from package: {sorted(missing)}")
    source = (ROOT / "script.js").read_text(encoding="utf-8")
    match = re.search(r"const PLUGIN_RELEASE_VERSION\s*=\s*['\"]([^'\"]+)['\"]", source)
    if not match or match.group(1) != version:
        raise ValueError("manifest.json and PLUGIN_RELEASE_VERSION disagree")
    return version, files


def build(output_dir):
    version, files = validate()
    output_dir.mkdir(parents=True, exist_ok=True)
    package = output_dir / f"book-catalog-{version}.otzplugin"
    temporary = package.with_suffix(".tmp")
    try:
        with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
            for name in files:
                info = zipfile.ZipInfo(name, date_time=(2020, 1, 1, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                info.create_system = 3
                info.external_attr = 0o100644 << 16
                archive.writestr(info, (ROOT / name).read_bytes(), compresslevel=9)
        with zipfile.ZipFile(temporary) as archive:
            if archive.testzip() is not None or archive.namelist() != files:
                raise ValueError("Package integrity check failed")
            for name in files:
                if archive.read(name) != (ROOT / name).read_bytes():
                    raise ValueError(f"Package content mismatch: {name}")
        temporary.replace(package)
    finally:
        temporary.unlink(missing_ok=True)
    zip_copy = package.with_suffix(".zip")
    shutil.copyfile(package, zip_copy)
    digest = hashlib.sha256(package.read_bytes()).hexdigest()
    checksum = output_dir / f"book-catalog-{version}.sha256"
    checksum.write_text(f"{digest}  {package.name}\n{digest}  {zip_copy.name}\n", encoding="utf-8")
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            output.write(f"version={version}\n")
    print(f"Built {package.name}: {len(files)} files, {package.stat().st_size:,} bytes")
    print(f"SHA-256: {digest}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, default=ROOT / "dist")
    args = parser.parse_args()
    build(args.output_dir.resolve())
