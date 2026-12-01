#!/usr/bin/env python3
"""Check the fork release channel and activate an approved Linux x64 build."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile
import time

HOME = Path.home()
USERDATA = HOME / ".t3/userdata"
VERSIONS = HOME / ".t3/runtime/versions"
STATE = HOME / ".local/state/t3-fork-update"
KEYS = HOME / ".config/t3-fork-update"
REPO = "pudding240611/t3code"
ASSET = "t3-linux-x64.cms"
VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+-fork\.([1-9][0-9]*)")
LEGACY_VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+-fork\.g[0-9a-f]{7,40}")
DESCRIPTOR = "http://127.0.0.1:3773/.well-known/t3/environment"


def read(path, default=None):
    if not path.exists():
        return default
    return json.loads(path.read_bytes())


def save(path, value):
    if read(path) == value:
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        out.write(json.dumps(value).encode() + b"\n")
        out.flush()
        os.fsync(out.fileno())
    os.replace(out.name, path)


def curl(*args):
    return subprocess.check_output(["curl", "-fsSL", "--connect-timeout", "10", *args])


def latest(releases):
    published = {}
    for release in releases:
        match = re.fullmatch(r"nas-dev-([1-9][0-9]*)", release["tag_name"])
        if match and not release["draft"]:
            published[int(match[1])] = release
    if not published:
        return None
    build = max(published)
    release = published[build]
    tag = release["tag_name"]
    version = release["name"] or ""
    parsed = VERSION.fullmatch(version)
    if not parsed or int(parsed[1]) != build:
        raise ValueError(f"Invalid release name for {tag}")
    url = f"https://github.com/{REPO}/releases/download/{tag}/{ASSET}"
    assets = [asset for asset in release["assets"] if asset["name"] == ASSET]
    if len(assets) != 1 or assets[0]["browser_download_url"] != url:
        raise ValueError(f"Invalid release asset for {tag}")
    asset = assets[0]
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", asset.get("digest") or ""):
        raise ValueError(f"No SHA-256 for {tag}")
    return dict(buildId=build, version=version, url=url, digest=asset["digest"][7:],
                size=asset["size"])


def check_feed(force):
    cache = STATE / "feed.json"
    last_fetch = STATE / "last-fetch"
    if not force and last_fetch.exists() and 0 <= time.time() - last_fetch.stat().st_mtime < 300:
        # After a failed check, never act on stale remote metadata.
        if not cache.exists() or last_fetch.stat().st_mtime_ns > cache.stat().st_mtime_ns:
            raise ConnectionError("Release check failed. The timer will retry in five minutes.")
        return read(cache)["candidate"]
    last_fetch.touch()
    releases = json.loads(curl("--max-time", "30", "--proto", "=https",
                               f"https://api.github.com/repos/{REPO}/releases?per_page=100"))
    candidate = latest(releases)
    save(cache, {"checkedAt": int(time.time()), "candidate": candidate})
    return candidate


def running_agents():
    db = USERDATA / "statev2.sqlite"
    with sqlite3.connect(f"{db.as_uri()}?mode=ro", uri=True) as conn:
        return conn.execute("""
            SELECT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs r
                JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
                WHERE t.archived_at IS NULL AND t.deleted_at IS NULL
                  AND r.status IN ('queued','preparing','starting','running','waiting')
            )
        """).fetchone()[0]


def stage(candidate):
    version = candidate["version"]
    release = VERSIONS / version
    digest_file = ".fork-asset-sha256"
    if release.exists():
        if (release / digest_file).read_text().strip() != candidate["digest"]:
            raise ValueError(f"Another runtime already exists for {version}")
        return
    with tempfile.TemporaryDirectory(dir=VERSIONS, prefix=".fork-update-") as tmp:
        work = Path(tmp)
        encrypted = work / "bundle.cms"
        archive = work / "bundle.tar.gz"
        curl("--max-time", "900", "--retry", "2", "--proto", "=https",
             "--proto-redir", "=https", "-o", encrypted, candidate["url"])
        with encrypted.open("rb") as source:
            if hashlib.file_digest(source, "sha256").hexdigest() != candidate["digest"]:
                raise ValueError("Encrypted bundle SHA-256 mismatch")
        subprocess.run(["openssl", "cms", "-decrypt", "-binary", "-inform", "DER",
                        "-recip", KEYS / "recipient.pem", "-inkey", KEYS / "recipient.key",
                        "-in", encrypted, "-out", archive], check=True)
        stem = f"t3-{version}-linux-x64"
        with tarfile.open(archive, "r:gz") as bundle:
            def member_filter(member, destination):
                if Path(member.name).parts[:1] != (stem,):
                    raise ValueError("Unexpected archive root")
                return tarfile.data_filter(member, destination)
            bundle.extractall(work, filter=member_filter)
        runtime = work / stem
        if (subprocess.check_output([runtime / "t3", "--version"], text=True)
                .strip().split()[-1] != f"v{version}"):
            raise ValueError("Staged binary does not match release version")
        (runtime / digest_file).write_text(candidate["digest"] + "\n")
        (runtime / ".install-complete").write_text(version + "\n")
        runtime.rename(release)


def prune_snapshots(directory):
    complete = sorted(path for path in directory.iterdir()
                      if re.fullmatch(r"[0-9]{8}T[0-9]{6}Z[.][0-9A-Za-z]{8}", path.name)
                      and not path.is_symlink() and (path / ".activation-success").is_file())
    for path in complete[:-2]:
        shutil.rmtree(path)


def preference(build):
    path = USERDATA / "settings.json"
    if not path.exists():
        return None
    raw = path.read_text()
    try:
        settings = json.loads(raw)
    except json.JSONDecodeError:
        # Match the server's lenient JSON decoder for hand-edited comments and trailing commas.
        string = r'("(?:[^"\\]|\\.)*")'
        clean = re.sub(string + r"|//[^\r\n]*|/\*[\s\S]*?\*/",
                       lambda m: m[1] or " ", raw)
        clean = re.sub(string + r"|(,)(\s*[]}])", lambda m: m[1] or m[3], clean)
        settings = json.loads(clean)
    requested = settings.get("forkRequestedBuildId")
    if type(requested) is int and requested == build:
        return "manual"
    if settings.get("forkAutomaticUpdates") is True:
        return "auto"
    return None


def update(explicit):
    live = json.loads(curl("--noproxy", "*", "--max-time", "5", DESCRIPTOR))
    version = live["serverVersion"]
    installed = VERSION.fullmatch(version)
    if not installed and not LEGACY_VERSION.fullmatch(version):
        raise ValueError("Current service is outside the fork channel")
    installed_id = int(installed[1]) if installed else 0
    status = dict(currentVersion=version, version=version, buildId=installed_id,
                  environmentId=live["environmentId"], phase="current")
    status_file = VERSIONS / version / "client/fork-update.json"
    candidate = check_feed(explicit is not None)
    if explicit is not None and (not candidate or explicit != candidate["buildId"]):
        raise ValueError("Requested build does not match the newest published build")
    ledger = STATE / "attempt.json"
    previous = read(ledger, {})
    if not candidate or candidate["buildId"] <= max(installed_id, previous.get("completed", 0)):
        save(status_file, status)
        return
    build = candidate["buildId"]
    status.update(buildId=build, version=candidate["version"], phase="ready")
    intent = "cli" if explicit is not None else preference(build)
    failed = previous.get("build") == build
    retry = intent == "cli" or (intent == "manual" and previous.get("intent") == "auto")
    if failed and not retry:
        save(status_file, dict(status, phase="failed"))
        return
    save(status_file, status)
    if not intent or (intent == "auto" and running_agents()):
        return
    journal = {**previous, "build": build, "intent": intent}
    save(ledger, journal)
    save(status_file, dict(status, phase="installing"))
    try:
        # Reserve space for the encrypted and plain archive, runtime, and two data copies
        # (a failed trial can require both the snapshot and a restored working copy).
        data_bytes = int(subprocess.check_output(["du", "-sb", USERDATA]).split()[0])
        if shutil.disk_usage(VERSIONS).free < 2 * data_bytes + 2 * candidate["size"] + (2 << 30):
            raise ValueError("Insufficient disk space to stage and roll back the update")
        stage(candidate)
        # A download can take minutes. Recheck authorization and activity before cutover.
        if explicit is None:
            intent = preference(build)
            if not intent or (intent == "auto" and running_agents()):
                save(ledger, previous)
                save(status_file, status)
                return
        activate = Path(__file__).with_name("activate-nas-dev.sh")
        snapshots = STATE / "snapshots"
        snapshots.mkdir(mode=0o700, exist_ok=True)
        subprocess.run(["bash", activate, candidate["version"]], check=True,
                       env={**os.environ, "T3_DEPLOY_SNAPSHOT_ROOT": str(snapshots),
                            "T3_EXPECT_PREVIOUS_VERSION": version})
    except (OSError, ValueError, subprocess.CalledProcessError, sqlite3.Error, tarfile.TarError):
        save(status_file, dict(status, phase="failed"))
        raise
    save(ledger, {"completed": build})
    save(VERSIONS / candidate["version"] / "client/fork-update.json",
         dict(status, currentVersion=candidate["version"], phase="current"))
    prune_snapshots(snapshots)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--install-build", type=int, metavar="BUILD",
                        help="install this exact channel build now or retry a failed install")
    args = parser.parse_args()
    os.umask(0o077)
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (STATE / "update.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        update(args.install_build)
