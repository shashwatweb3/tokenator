use std::{borrow::Cow, env, fs, path::Path};

/// Set TOKENATOR_RELEASE_WASM=1 after scripts/wasm-hashes.sh --check to test the
/// size-optimized launchpad. Refuse missing or stale artifacts without fallback.
pub fn launchpad() -> Cow<'static, [u8]> {
    match env::var("TOKENATOR_RELEASE_WASM") {
        Err(env::VarError::NotPresent) => return Cow::Borrowed(launchpad::WASM_BINARY),
        Ok(value) if value == "1" => {}
        _ => panic!("TOKENATOR_RELEASE_WASM must be 1 or unset"),
    }
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let bytes = fs::read(root.join("target/deploy/launchpad.opt.wasm")).expect("release launchpad");
    let manifest = fs::read_to_string(root.join("wasm-hashes.txt")).expect("release manifest");
    assert!(matches_manifest(&bytes, &manifest), "release launchpad code ID mismatch");
    Cow::Owned(bytes)
}

pub fn matches_manifest(bytes: &[u8], manifest: &str) -> bool {
    let mut ids = manifest.lines().filter_map(|line| {
        line.strip_prefix("# code id (blake2b-256) 0x")?.strip_suffix("  launchpad.opt.wasm")
    });
    let actual = gear_core::ids::hash(bytes).map(|b| format!("{b:02x}")).concat();
    ids.next() == Some(actual.as_str()) && ids.next().is_none()
}
