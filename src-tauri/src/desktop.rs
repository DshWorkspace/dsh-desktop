use crate::{browser, endpoint, placement};
use serde::Serialize;
use std::{fs, path::PathBuf, sync::Mutex};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, State, Webview, WebviewUrl, WindowEvent,
    menu::{MenuBuilder, SubmenuBuilder},
    webview::{NewWindowResponse, WebviewBuilder},
    window::WindowBuilder,
};
use url::Url;

const MANAGER: &str = "connection";
const PAGE: &str = "workspace";
const LOAD_ERROR: &str = "无法打开页面，请检查 DSH Web 是否已启动，以及地址是否正确。";

pub struct Desktop {
    dir: PathBuf,
    connection: Mutex<Connection>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Connection {
    address: String,
    connected: bool,
    saved: bool,
    busy: Option<Operation>,
    available: bool,
    error: Option<String>,
    ask_clear: bool,
}

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Operation {
    Connect,
    Clear,
}

impl Connection {
    fn new(saved: Option<Url>) -> Self {
        Self {
            address: saved.as_ref().map_or(endpoint::DEFAULT, Url::as_str).into(),
            connected: false,
            saved: saved.is_some(),
            busy: None,
            available: true,
            error: None,
            ask_clear: false,
        }
    }
}

fn workspace(app: &AppHandle) -> Webview {
    app.get_webview(PAGE).expect("主页面已初始化")
}

/// 同一窗口内只显示一张页面。进入管理页不会销毁 DSH 的输入框和插件状态。
fn display(app: &AppHandle, manager: bool) {
    let (front, rear) = if manager {
        (MANAGER, PAGE)
    } else {
        (PAGE, MANAGER)
    };
    if let Some(view) = app.get_webview(rear) {
        let _ = view.hide();
    }
    if let Some(view) = app.get_webview(front) {
        let _ = view.show();
        let _ = view.set_focus();
    }
    let _ = app.emit_to(MANAGER, "connection-state", status(app.state()));
}

#[tauri::command]
fn status(desktop: State<Desktop>) -> Connection {
    desktop.connection.lock().unwrap().clone()
}

#[tauri::command]
fn inspect_address(address: String) -> Result<endpoint::Destination, &'static str> {
    endpoint::parse(&address).map(|url| endpoint::destination(&url))
}

#[tauri::command]
fn connect(app: AppHandle, address: String, confirmed: bool) -> Result<(), &'static str> {
    let target = endpoint::parse(&address)?;
    let state = status(app.state());
    if !state.available || state.busy.is_some() {
        return Err("正在处理连接。");
    }
    if !confirmed && (state.connected || endpoint::destination(&target).insecure) {
        return Err("请先确认连接。");
    }
    load(&app, target);
    Ok(())
}

fn load(app: &AppHandle, target: Url) {
    {
        let desktop = app.state::<Desktop>();
        let mut state = desktop.connection.lock().unwrap();
        state.address = endpoint::home(&target).to_string();
        state.connected = false;
        state.busy = Some(Operation::Connect);
        state.ask_clear = false;
        state.error = None;
    }
    display(app, true);
    if workspace(app).navigate(target).is_err() {
        failed(app, LOAD_ERROR.into());
    }
}

#[tauri::command]
fn back(app: AppHandle) {
    let state = status(app.state());
    if state.busy == Some(Operation::Connect) {
        let desktop = app.state::<Desktop>();
        desktop.connection.lock().unwrap().busy = None;
        let _ = workspace(&app).navigate(Url::parse("about:blank").unwrap());
        display(&app, true);
    } else if state.connected {
        display(&app, false);
    }
}

/// 必须先卸载当前文档，避免活跃页面在清除完成前后重新写入 Cookie 和站点数据。
#[tauri::command]
fn clear_login(app: AppHandle) -> Result<(), &'static str> {
    let desktop = app.state::<Desktop>();
    {
        let mut state = desktop.connection.lock().unwrap();
        if !state.available || state.busy.is_some() {
            return Err("正在处理连接。");
        }
        state.connected = false;
        state.busy = Some(Operation::Clear);
        state.error = None;
        state.ask_clear = true;
    }
    display(&app, true);
    if workspace(&app)
        .navigate(Url::parse("about:blank").unwrap())
        .is_err()
    {
        cleared(&app, false);
    }
    Ok(())
}

pub fn cleared(app: &AppHandle, success: bool) {
    let desktop = app.state::<Desktop>();
    let path = desktop.dir.join("connection.txt");
    if success && (!path.exists() || fs::remove_file(path).is_ok()) {
        *desktop.connection.lock().unwrap() = Connection::new(None);
        display(app, true);
    } else {
        failed(app, "清除未完成，请重试。".into());
    }
}

pub fn allow_blank(app: &AppHandle) -> bool {
    let state = status(app.state());
    !state.connected && state.busy != Some(Operation::Connect)
}

pub fn clearing(app: &AppHandle) -> bool {
    status(app.state()).busy == Some(Operation::Clear)
}

pub fn owns(app: &AppHandle, url: &Url) -> bool {
    let state = status(app.state());
    (state.connected || state.busy == Some(Operation::Connect))
        && endpoint::web_url(url)
        && Url::parse(&state.address).is_ok_and(|entry| entry.origin() == url.origin())
}

pub fn failed(app: &AppHandle, message: String) {
    {
        let desktop = app.state::<Desktop>();
        let mut state = desktop.connection.lock().unwrap();
        state.busy = None;
        state.connected = false;
        state.ask_clear = false;
        state.error = Some(message);
    }
    display(app, true);
}

/// WebView2 对 401 也可能报告失败，但 DSH 在该响应中直接提供登录与配对 UI。
pub fn completed(app: &AppHandle, success: bool, code: i32) {
    if code != 401 && (!success || code >= 400) {
        let error = if code >= 400 {
            format!("服务返回 HTTP {code}，请检查地址后重试。")
        } else {
            LOAD_ERROR.into()
        };
        failed(app, error);
        return;
    }
    let desktop = app.state::<Desktop>();
    let mut state = desktop.connection.lock().unwrap();
    if state.busy != Some(Operation::Connect) {
        return;
    }
    state.busy = None;
    state.connected = true;
    let saved = fs::write(desktop.dir.join("connection.txt"), &state.address);
    state.saved |= saved.is_ok();
    if saved.is_err() {
        state.error = Some("无法保存地址，当前连接仍然可用。".into());
    }
    drop(state);
    display(app, saved.is_err());
}

fn menu_action(app: &AppHandle, item: &str) {
    let desktop = app.state::<Desktop>();
    let state = status(app.state());
    match item {
        "exit" => {
            let _ = app.get_window("main").unwrap().close();
        }
        "manage" | "clear" if state.available && state.busy.is_none() => {
            desktop.connection.lock().unwrap().ask_clear = item == "clear";
            display(app, true);
        }
        "refresh" if state.connected => {
            display(app, false);
            let _ = workspace(app).reload();
        }
        _ => {}
    }
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let dir = std::env::var_os("DSH_DESKTOP_TEST_DIR")
        .map(PathBuf::from)
        .unwrap_or(app.path().app_local_data_dir()?);
    fs::create_dir_all(&dir)?;
    let saved = fs::read_to_string(dir.join("connection.txt"))
        .ok()
        .and_then(|text| endpoint::parse(&text).ok())
        .map(|url| endpoint::home(&url));
    app.manage(Desktop {
        dir: dir.clone(),
        connection: Mutex::new(Connection::new(saved.clone())),
    });

    let menu = SubmenuBuilder::new(app, "连接")
        .text("manage", "管理连接…")
        .text("refresh", "刷新页面")
        .separator()
        .text("clear", "清除登录…")
        .separator()
        .text("exit", "退出")
        .build()?;
    let window = WindowBuilder::new(app, "main")
        .title("DSH Desktop")
        .inner_size(1180., 800.)
        .min_inner_size(480., 460.)
        .center()
        .visible(false)
        .menu(MenuBuilder::new(app).item(&menu).build()?)
        .build()?;
    let origin = PhysicalPosition::new(0, 0);
    let size = window.inner_size()?;
    let profile = dir.join("webview");
    // 在 setup 内创建两个子视图，避免在 WebView2 的导航回调里同步创建新控件。
    let page = window.add_child(
        WebviewBuilder::new(PAGE, WebviewUrl::External(Url::parse("about:blank")?))
            .auto_resize()
            .data_directory(profile.clone())
            .disable_drag_drop_handler(),
        origin,
        size,
    )?;
    page.hide()?;
    window.add_child(
        WebviewBuilder::new(MANAGER, WebviewUrl::App("index.html".into()))
            .data_directory(profile)
            .auto_resize()
            .on_navigation(|url| {
                url.scheme() == "http"
                    && url.host_str() == Some("tauri.localhost")
                    && url.port().is_none()
            })
            .on_new_window(|_, _| NewWindowResponse::Deny),
        origin,
        size,
    )?;
    let handle = app.handle().clone();
    page.with_webview(move |view| {
        if browser::install(&handle, view).is_err() {
            // 未安装导航边界时不能继续接受 URL。
            handle
                .state::<Desktop>()
                .connection
                .lock()
                .unwrap()
                .available = false;
            failed(
                &handle,
                "无法初始化浏览器组件，请更新 WebView2 并重启应用。".into(),
            );
        } else if let Some(url) = saved {
            load(&handle, url);
        }
    })?;
    placement::restore(&window, &dir.join("window.json"))?;
    Ok(())
}

pub fn run() {
    let mut context = tauri::generate_context!();
    // 隔离验证使用独立的单实例标识和数据目录，不把启动请求转给日常窗口。
    if std::env::var_os("DSH_DESKTOP_TEST_DIR").is_some() {
        context.config_mut().identifier.push_str(".test");
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .invoke_handler(tauri::generate_handler![
            status,
            inspect_address,
            connect,
            back,
            clear_login
        ])
        .setup(setup)
        .on_menu_event(|app, event| menu_action(app, event.id().as_ref()))
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::CloseRequested { .. }) {
                placement::save(window, &window.state::<Desktop>().dir.join("window.json"));
            }
        })
        .run(context)
        .expect("无法启动 DSH Desktop");
}
