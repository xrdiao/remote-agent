use sha2::{Digest,Sha256};
use std::{fs,path::PathBuf};
fn main(){
    if std::env::var_os("CARGO_FEATURE_NODE").is_some(){napi_build::setup();}
    let root=PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap());
    let mut paths=vec!["Cargo.toml".to_string(),"Cargo.lock".into(),"build.rs".into()];
    for entry in fs::read_dir(root.join("src")).unwrap(){
        let entry=entry.unwrap();
        if entry.file_type().unwrap().is_file(){paths.push(format!("src/{}",entry.file_name().to_str().unwrap()));}
    }
    paths.sort();
    let mut hash=Sha256::new();
    for name in paths{
        println!("cargo:rerun-if-changed={name}");
        let bytes=fs::read(root.join(&name)).unwrap();
        hash.update(name.as_bytes());hash.update([0]);hash.update((bytes.len() as u64).to_be_bytes());hash.update(bytes);
    }
    println!("cargo:rustc-env=RA_HUB_SOURCE_SHA256={:x}",hash.finalize());
}
