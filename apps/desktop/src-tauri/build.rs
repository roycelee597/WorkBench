use std::{fs::File, io::Read};

fn disk_service_digest() -> Option<String> {
    let package = File::open("bundled/argus.wbpkg").ok()?;
    let mut archive = zip::ZipArchive::new(package).ok()?;
    let mut digest = String::new();
    archive
        .by_name("service/sha256.txt")
        .ok()?
        .take(65)
        .read_to_string(&mut digest)
        .ok()?;
    (digest.len() == 64
        && digest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
    .then_some(digest)
}

fn main() {
    // 当前宿主只提升与构建时官方包一致的服务。未打包时纯单测仍可运行。
    println!("cargo:rerun-if-changed=bundled/argus.wbpkg");
    if let Some(digest) = disk_service_digest() {
        println!("cargo:rustc-env=WB_DISK_SERVICE_SHA256={digest}");
    }
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&["execute_batch"])),
    )
    .expect("生成应用权限清单失败");
}
