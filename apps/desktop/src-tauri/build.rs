fn main() {
    let attributes = tauri_build::Attributes::new()
        .app_manifest(tauri_build::AppManifest::new().commands(&["execute_batch"]));
    let attributes = if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("PROFILE").as_deref() == Ok("debug")
    {
        attributes.plugin(
            "argus-embed",
            tauri_build::InlinedPlugin::new()
                .commands(&[
                    "argus_embed_status",
                    "argus_embed_start",
                    "argus_embed_update",
                    "argus_embed_stop",
                ])
                .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands),
        )
    } else {
        attributes
    };
    tauri_build::try_build(attributes).expect("生成应用权限清单失败");
}
