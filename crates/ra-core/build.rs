use std::process::Command;

fn git(args: &[&str]) -> String {
    let result = Command::new("git").args(args).output().expect("run git for build provenance");
    assert!(result.status.success(), "cannot resolve Git build provenance: {:?}", args);
    String::from_utf8(result.stdout).expect("Git output is UTF-8").trim().to_owned()
}

fn main() {
    let commit = git(&["rev-parse", "--verify", "HEAD^{commit}"]);
    for file in ["HEAD", "packed-refs"] {
        let path = git(&["rev-parse", "--path-format=absolute", "--git-path", file]);
        if std::path::Path::new(&path).exists() {
            println!("cargo:rerun-if-changed={path}");
        }
    }
    let head = git(&["rev-parse", "--symbolic-full-name", "HEAD"]);
    if head.starts_with("refs/") {
        let reference = git(&["rev-parse", "--path-format=absolute", "--git-path", &head]);
        println!("cargo:rerun-if-changed={reference}");
    }
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rustc-env=RA_CORE_BUILD_COMMIT={commit}");
    println!("cargo:rerun-if-env-changed=RA_CORE_RELEASE_MANIFEST_SHA256");
    if let Ok(hash) = std::env::var("RA_CORE_RELEASE_MANIFEST_SHA256") {
        assert!(hash.len() == 64 && hash.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)),
            "invalid release manifest SHA-256");
        println!("cargo:rustc-env=RA_CORE_RELEASE_MANIFEST_SHA256={hash}");
    }
}
