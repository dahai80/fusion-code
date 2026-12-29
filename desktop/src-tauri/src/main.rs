#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// Fusion Code desktop shell: a native macOS window over the local web
// workbench (web/server, default port 11482). The web app detects desktop
// mode via the ?desktop=1 query param and enables the macOS design layer.
// If the local server is not yet up when the window loads, reload once
// start.sh has finished booting it.
//
// TODO(desktop-v2): dock badge + permission-wait notifications via
// tauri-plugin-notification, driven by the workbench WS stream.

#[tauri::command]
fn server_url() -> String {
    std::env::var("FUSION_CODE_WEB_URL").unwrap_or_else(|_| "http://127.0.0.1:11482".to_string())
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![server_url])
        .run(tauri::generate_context!())
        .expect("error while running fusion-code-desktop");
}
