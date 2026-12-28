"""Exercise release refusal on disposable copies of the exact candidate."""
import runpy
import shutil
import sys
import tempfile
from pathlib import Path

verify = runpy.run_path(str(Path(__file__).with_name("verify-release.py")))["verify"]
source = Path(sys.argv[1])
verify(source)


def must_refuse(directory, reason):
    try:
        verify(directory)
    except ValueError:
        print("rejected", reason)
        return
    raise RuntimeError(f"accepted {reason}")


with tempfile.TemporaryDirectory() as tmp:
    stage = Path(tmp) / "assets"
    shutil.copytree(source, stage)
    for asset in sorted(stage.iterdir()):
        original = asset.read_bytes()
        asset.unlink()
        must_refuse(stage, f"missing {asset.name}")
        asset.symlink_to((source / asset.name).resolve())
        must_refuse(stage, f"linked {asset.name}")
        asset.unlink()
        asset.write_bytes(original + b"x")
        must_refuse(stage, f"modified {asset.name}")
        asset.write_bytes(original)
    (stage / "extra").touch()
    must_refuse(stage, "extra file")
    (stage / "extra").unlink()

    # Even identical source and release manifests must have all IDs and digests.
    verify.__globals__["ROOT"] = Path(tmp)
    shutil.copyfile(Path(__file__).resolve().parents[1] / "contracts/launchpad/Cargo.lock",
                    Path(tmp) / "Cargo.lock")
    manifest = stage / "wasm-hashes.txt"
    lines = manifest.read_bytes().splitlines(keepends=True)
    for reason, altered in [
        ("missing hash", lines[:-2] + lines[-1:]),
        ("duplicate hash", lines + lines[-1:]),
        ("swapped IDs", [lines[0], lines[2], lines[1]] + lines[3:]),
    ]:
        manifest.write_bytes(b"".join(altered))
        shutil.copyfile(manifest, Path(tmp) / manifest.name)
        must_refuse(stage, reason)
