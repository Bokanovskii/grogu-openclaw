#!/usr/bin/env python3
"""Stage the cold-release media selected by a reviewed guest build record."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile


def stage(installer, installer_sha, build_dir, build_sha, media, root_image, destination):
    source = installer.read_bytes()
    if hashlib.sha256(source).hexdigest() != installer_sha:
        raise ValueError("Paired installer source does not match the reviewed pin.")
    owner = {"__name__": "_reviewed_installer", "__file__": str(installer)}
    exec(compile(source, installer, "exec"), owner)
    info = build_dir.lstat()
    if build_dir.resolve(strict=True) != build_dir or not stat.S_ISDIR(info.st_mode):
        raise ValueError("Use the canonical private guest build directory.")
    fd = os.open(build_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        owner["inspect"](fd, info.st_uid, 0o700, True)
        data, build = owner["read_guest_build"](fd, info.st_uid)
    finally:
        os.close(fd)
    if hashlib.sha256(data).hexdigest() != build_sha:
        raise ValueError("Guest build record does not match the reviewed seal.")
    previous = owner["installed_guest_pins"]()
    if build["predecessorControlSha256"] != previous["control.iso"]:
        raise ValueError("Guest build record does not name the installed predecessor.")
    pins = build["pins"]
    changed = owner["guest_media_changes"](previous, pins)

    parent = destination.parent.lstat()
    if parent.st_uid != owner["ROOT"] or not stat.S_ISDIR(parent.st_mode) or stat.S_IMODE(parent.st_mode) != 0o700:
        raise ValueError("Cold staging requires a private installer-owned destination parent.")
    if destination.exists() or destination.is_symlink():
        raise FileExistsError(destination)
    with tempfile.TemporaryDirectory(prefix=".cold-inputs-", dir=destination.parent) as scratch:
        output = Path(scratch) / "input"
        output.mkdir(mode=0o700)
        for name in sorted(changed | {"root.img"}):
            artifact = root_image if name == "root.img" else media / name
            if artifact.is_symlink() or not artifact.is_file():
                raise ValueError(f"Cold release input is not a regular file: {name}")
            staged = output / name
            if sys.platform == "darwin":
                subprocess.run(["/bin/cp", "-c", artifact.absolute(), staged.absolute()], check=True)
            else:
                shutil.copyfile(artifact, staged)
            info = staged.lstat()
            if (info.st_uid, info.st_gid) != (parent.st_uid, parent.st_gid):
                os.chown(staged, parent.st_uid, parent.st_gid, follow_symlinks=False)
            staged.chmod(0o600)
            with staged.open("rb") as file:
                owner["inspect"](file.fileno(), parent.st_uid, 0o600)
                digest = owner["digest"](file.fileno(), owner["LIMITS"][name])
            if digest != pins[name]:
                raise ValueError(f"Cold release input failed its source pin: {name}")
        fd = os.open(output, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            owner["write_new"](fd, owner["GUEST_BUILD"], data)
            owner["write_new"](fd, owner["GUEST_PREDECESSOR"], json.dumps(previous).encode())
        finally:
            os.close(fd)
        os.rename(output, destination)


if __name__ == "__main__":
    if len(sys.argv) != 8:
        raise SystemExit(
            "Usage: member-worker-stage-cold-inputs.py INSTALLER INSTALLER_SHA "
            "PRIVATE_GUEST_BUILD_DIR GUEST_BUILD_SHA PROOF_MEDIA RECOVERY_ROOT NEW_PRIVATE_DESTINATION"
        )
    _, installer, installer_sha, build_dir, build_sha, media, root_image, destination = sys.argv
    stage(Path(installer), installer_sha, Path(build_dir), build_sha, Path(media), Path(root_image),
          Path(destination))
