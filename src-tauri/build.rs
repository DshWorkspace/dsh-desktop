fn main() {
    // 自定义命令也受 capability 约束，不能给同一窗口里的远程页面开放权限。
    let manifest = tauri_build::AppManifest::new().commands(&[
        "status",
        "inspect_address",
        "connect",
        "back",
        "clear_login",
        "tab_action",
        "menu_region",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("无法生成桌面资源");
}
