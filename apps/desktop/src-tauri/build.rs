fn main() {
    let attributes = tauri_build::Attributes::new()
        .app_manifest(tauri_build::AppManifest::new().commands(&["execute_batch"]));
    let attributes = if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("PROFILE").as_deref() == Ok("debug")
    {
        attributes.plugin(
            "argus-overlay",
            tauri_build::InlinedPlugin::new()
                .commands(&[
                    "argus_overlay_status",
                    "argus_overlay_start",
                    "argus_overlay_update",
                    "argus_overlay_crop",
                    "argus_overlay_stop",
                ])
                .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands),
        )
    } else {
        attributes
    };
    tauri_build::try_build(attributes).expect("生成应用权限清单失败");
}
