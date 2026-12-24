"""Daily n8n volume backup. Run under flock using n8n.cron (UTC)."""
import os
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile

ROOT = Path.home() / "respaldos"
REMOTE = "r2:homelab-respaldos"
PATTERN = "n8n-" + "[0-9]" * 4 + "-" + "[0-9]" * 2 + "-" + "[0-9]" * 2 + ".tar.gz"
RESERVE = 3 * 1024**3
BLOCK = 1024**2


def rclone(*args):
    subprocess.run(["/usr/bin/rclone", *args], check=True, stderr=subprocess.DEVNULL)


def copies():
    return sorted(p for p in ROOT.glob(PATTERN) if p.is_file() and not p.is_symlink())


def verify(paths):
    # One-way download comparison. Unrelated objects and subfolders are out of scope.
    includes = [arg for p in paths for arg in ("--include", "/" + p.name)]
    rclone("check", "--download", "--one-way", "--max-depth", "1", *includes, ROOT, REMOTE)


def make_room(needed):
    if shutil.disk_usage(ROOT).free >= RESERVE + needed:
        return
    previous = copies()
    if len(previous) >= 2:
        verify([previous[0]])
        previous[0].unlink()
    if shutil.disk_usage(ROOT).free < RESERVE + BLOCK:
        raise RuntimeError("Insufficient space above the 3 GiB reserve")


def create(target):
    previous = copies()
    # Use yesterday's size to avoid pausing a live tar stream for a long R2 check.
    make_room(max(BLOCK, previous[-1].stat().st_size) if previous else BLOCK)
    # The attached stdout carries the archive. Never duplicate it in Docker logs.
    cmd = ["/usr/bin/docker", "run", "--rm", "--log-driver", "none",
           "--user", f"{os.getuid()}:{os.getgid()}",
           "-v", "n8n_data:/data:ro", "alpine", "tar", "czf", "-", "-C", "/data", "."]
    tmp = NamedTemporaryFile(dir=ROOT, prefix=".n8n-", delete=False)
    partial = Path(tmp.name)
    try:
        with tmp:
            with subprocess.Popen(cmd, stdout=subprocess.PIPE) as proc:
                while chunk := proc.stdout.read(BLOCK):
                    make_room(BLOCK)
                    tmp.write(chunk)
                if proc.wait():
                    raise RuntimeError("Volume backup failed")
            tmp.flush()
            os.fsync(tmp.fileno())
        subprocess.run(["/usr/bin/tar", "tzf", partial, "./database.sqlite", "./config"],
                       stdout=subprocess.DEVNULL, check=True)
        os.link(partial, target)  # Atomic, never overwrite an existing day.
    finally:
        partial.unlink()


def main():
    os.umask(0o077)
    today = datetime.now(timezone.utc).date()
    target = ROOT / f"n8n-{today}.tar.gz"
    if target.is_symlink() or (target.exists() and not target.is_file()):
        raise RuntimeError("Invalid backup destination")
    if not target.exists():
        create(target)
    # A retry reuses the completed archive and catches up on missed uploads.
    pending = copies()
    for path in pending:
        rclone("copyto", "--immutable", path, f"{REMOTE}/{path.name}")
    verify([target, *pending[:-2]])
    for path in pending[:-2]:
        path.unlink()
    rclone("delete", "--min-age", "30d", "--max-depth", "1", "--include", "/" + PATTERN, REMOTE)


if __name__ == "__main__":
    main()
