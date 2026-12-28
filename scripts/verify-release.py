"""Check the entire release directory against this checkout, including Gear code IDs."""
import hashlib
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / "contracts/launchpad"
PROGRAMS = ("launchpad.opt.wasm", "tokenator_vft.opt.wasm", "classic_factory.opt.wasm")


def verify(directory):
    files = set(PROGRAMS) | {"wasm-hashes.txt", "Cargo.lock.sha256"}
    if directory.is_symlink() or {p.name for p in directory.iterdir()} != files:
        raise ValueError("unexpected release inventory")
    for name in files:
        path = directory / name
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"invalid asset {name}")

    manifest = (ROOT / "wasm-hashes.txt").read_bytes()
    if (directory / "wasm-hashes.txt").read_bytes() != manifest:
        raise ValueError("manifest differs from source")
    ids, hashes = [], []
    for name in PROGRAMS:
        data = (directory / name).read_bytes()
        code = hashlib.blake2b(data, digest_size=32).hexdigest()
        ids.append(f"# code id (blake2b-256) 0x{code}  {name}")
        hashes.append(f"{hashlib.sha256(data).hexdigest()}  {name}")
    lock = hashlib.sha256((ROOT / "Cargo.lock").read_bytes()).hexdigest() + "  Cargo.lock"
    if (directory / "Cargo.lock.sha256").read_bytes() != (lock + "\n").encode():
        raise ValueError("wrong Cargo.lock checksum")
    header, _, body = manifest.partition(b"\n")
    if not header.startswith(b"# sha256 ") or body != ("\n".join(ids + hashes + [lock]) + "\n").encode():
        raise ValueError("invalid release digests, code IDs or manifest structure")


if __name__ == "__main__":
    verify(Path(sys.argv[1]))
