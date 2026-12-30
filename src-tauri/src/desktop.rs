mod pages;
use crate::{
    browser, endpoint, layout, placement,
    tabs::{Action, Tabs},
};
use pages::{close_page, create_page, discard_pages, display, read_appearance};
pub use pages::{metadata, owns, popup};
use serde::Serialize;
use std::{fs, path::PathBuf, sync::Mutex};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, State, WebviewUrl, WindowEvent,
    webview::{NewWindowResponse, WebviewBuilder},
    window::WindowBuilder,
};
use url::Url;

const MANAGER: &str = "connection";
pub const LOAD_ERROR: &str = "无法打开页面，请检查 DSH Web 是否已启动，以及地址是否正确。";

pub struct Desktop {
    dir: PathBuf,
    session: Mutex<Session>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    address: String,
    saved: bool,
    managing: bool,
    busy: Option<Operation>,
    error: Option<String>,
    ask_clear: bool,
    tabs: Tabs,
    bar_height: u32,
    #[serde(skip)]
    visible: Option<u32>,
}

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Operation {
    Connect,
    Clear,
}

impl Session {
    fn new(saved: Option<&Url>) -> Self {
        Self {
            address: saved.map_or(endpoint::DEFAULT, Url::as_str).into(),
            saved: saved.is_some(),
            managing: true,
            busy: None,
            error: None,
            ask_clear: false,
            tabs: Tabs::default(),
            bar_height: layout::BAR_HEIGHT,
            visible: None,
        }
    }

    fn display_page(&self) -> Option<u32> {
        if self.managing {
            return None;
        }
        self.tabs
            .current()
            .filter(|t| !t.loading && t.error.is_none())
            .map(|t| t.id)
    }
}

pub fn label(id: u32) -> String {
    format!("page-{id}")
}

pub fn has_tab(app: &AppHandle, id: u32) -> bool {
    let desktop = app.state::<Desktop>();
    let state = desktop.session.lock().unwrap();
    !state.managing && state.tabs.get(id).is_some()
}

#[tauri::command]
fn status(desktop: State<Desktop>) -> Session {
    desktop.session.lock().unwrap().clone()
}

fn notify(app: &AppHandle) {
    let _ = app.emit_to(MANAGER, "connection-state", status(app.state()));
}

#[tauri::command]
fn inspect_address(address: String) -> Result<endpoint::Destination, &'static str> {
    endpoint::parse(&address).map(|url| endpoint::destination(&url))
}

#[tauri::command]
fn connect(app: AppHandle, address: String, confirmed: bool) -> Result<(), &'static str> {
    let target = endpoint::parse(&address)?;
    let state = status(app.state());
    if state.busy.is_some() {
        return Err("正在处理连接。");
    }
    if !confirmed && (state.tabs.active.is_some() || endpoint::destination(&target).insecure) {
        return Err("请先确认连接。");
    }
    load(&app, target);
    Ok(())
}

fn load(app: &AppHandle, target: Url) {
    discard_pages(app);
    {
        let desktop = app.state::<Desktop>();
        let mut state = desktop.session.lock().unwrap();
        state.address = endpoint::home(&target).to_string();
        state.busy = Some(Operation::Connect);
        state.managing = true;
        state.ask_clear = false;
        state.error = None;
    }
    create_page(app, target);
}

#[tauri::command]
fn back(app: AppHandle) {
    let desktop = app.state::<Desktop>();
    let mut state = desktop.session.lock().unwrap();
    if state.busy == Some(Operation::Connect) {
        state.busy = None;
        drop(state);
        discard_pages(&app);
    } else {
        if state.busy.is_some() || state.tabs.active.is_none() {
            return;
        }
        state.managing = false;
        state.ask_clear = false;
        drop(state);
    }
    display(&app);
}

/// 先关闭全部站点文档，再从同一 Profile 的本地视图等待清理完成。
#[tauri::command]
fn clear_login(app: AppHandle) -> Result<(), &'static str> {
    let desktop = app.state::<Desktop>();
    {
        let mut state = desktop.session.lock().unwrap();
        if state.busy.is_some() {
            return Err("正在处理连接。");
        }
        state.busy = Some(Operation::Clear);
        state.managing = true;
        state.error = None;
        state.ask_clear = true;
    }
    discard_pages(&app);
    display(&app);
    let handle = app.clone();
    let shell = app.get_webview(MANAGER).unwrap();
    if shell
        .with_webview(move |view| {
            if browser::clear_data(&handle, view).is_err() {
                cleared(&handle, false);
            }
        })
        .is_err()
    {
        cleared(&app, false);
    }
    Ok(())
}

pub fn cleared(app: &AppHandle, success: bool) {
    let desktop = app.state::<Desktop>();
    let path = desktop.dir.join("connection.txt");
    let mut state = desktop.session.lock().unwrap();
    if success && (!path.exists() || fs::remove_file(path).is_ok()) {
        state.saved = false;
        state.address = endpoint::DEFAULT.into();
    } else {
        state.error = Some("清除未完成，请重试。".into());
    }
    state.busy = None;
    state.ask_clear = false;
    drop(state);
    display(app);
}

/// 只有连接管理器发起的首个页面可更新磁盘入口。401 的正文是 DSH 自带的设备配对页。
pub fn completed(app: &AppHandle, id: u32, error: Option<String>) {
    let desktop = app.state::<Desktop>();
    let mut state = desktop.session.lock().unwrap();
    let Some(tab) = state.tabs.get_mut(id) else {
        return;
    };
    tab.loading = false;
    tab.error = error.clone();
    if state.busy == Some(Operation::Connect) {
        state.busy = None;
        if let Some(message) = error {
            state.error = Some(message);
            drop(state);
            // 离开 WebView2 回调后释放页面。
            discard_pages(app);
            display(app);
            return;
        }
        if fs::write(desktop.dir.join("connection.txt"), &state.address).is_ok() {
            state.saved = true;
            state.managing = false;
        } else {
            state.error = Some("无法保存地址，当前连接仍然可用。".into());
        }
    }
    drop(state);
    display(app);
}

#[tauri::command]
pub fn tab_action(app: AppHandle, action: Action) {
    let desktop = app.state::<Desktop>();
    let state = status(app.state());
    if state.managing {
        return;
    }
    let Some(current) = state.tabs.current() else {
        return;
    };
    let id = current.id;
    match action {
        Action::New => {
            // 新标签只复制当前模式，服务路径取自连接入口，避免重开预览等临时子路由。
            if let Ok(mut target) = Url::parse(&state.address) {
                target.set_query(current.entry.query());
                create_page(&app, target);
            }
        }
        Action::Close { id } => close_page(&app, id),
        Action::CloseCurrent => close_page(&app, id),
        Action::Move { id, index } => {
            desktop.session.lock().unwrap().tabs.reorder(id, index);
            notify(&app);
        }
        Action::Refresh { id: target, force } => {
            if let Some(tab) = state.tabs.get(target.unwrap_or(id)) {
                if tab.error.is_some() {
                    pages::retry(&app, tab.id, tab.entry.clone());
                } else {
                    pages::reload(&app, tab.id, force);
                }
            }
        }
        Action::Manage | Action::Clear => {
            let mut session = desktop.session.lock().unwrap();
            session.managing = true;
            session.ask_clear = action == Action::Clear;
            session.error = None;
            drop(session);
            display(&app);
        }
        Action::Exit => {
            let _ = app.get_window("main").unwrap().close();
        }
        Action::Appearance => read_appearance(&app, id),
        Action::Focus => {
            if let Some(view) = app.get_webview(&label(id)) {
                let _ = view.set_focus();
            }
        }
        other => {
            desktop.session.lock().unwrap().tabs.select(other);
            display(&app);
        }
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
        session: Mutex::new(Session::new(saved.as_ref())),
    });
    let window = WindowBuilder::new(app, "main")
        .title("DSH Desktop")
        .inner_size(1180., 800.)
        .min_inner_size(480., 460.)
        .center()
        .visible(false)
        .build()?;
    let shell = window.add_child(
        WebviewBuilder::new(MANAGER, WebviewUrl::App("index.html".into()))
            .data_directory(dir.join("webview"))
            .auto_resize()
            .on_navigation(|url| {
                url.scheme() == "http"
                    && url.host_str() == Some("tauri.localhost")
                    && url.port().is_none()
            })
            .on_new_window(|_, _| NewWindowResponse::Deny),
        PhysicalPosition::new(0, 0),
        window.inner_size()?,
    )?;
    let handle = app.handle().clone();
    shell.with_webview(move |platform| {
        let _ = browser::install_shell(&handle, platform);
    })?;
    placement::restore(&window, &dir.join("window.json"))?;
    if let Some(url) = saved {
        load(app.handle(), url);
    }
    Ok(())
}

pub fn run() {
    let mut context = tauri::generate_context!();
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
            clear_login,
            tab_action,
            layout::menu_region
        ])
        .setup(setup)
        .on_window_event(|window, event| {
            let desktop = window.state::<Desktop>();
            match event {
                WindowEvent::CloseRequested { .. } => {
                    placement::save(window, &desktop.dir.join("window.json"))
                }
                WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
                    let visible = desktop.session.lock().unwrap().visible;
                    if let Some(id) = visible
                        && let Some(view) = window.get_webview(&label(id))
                    {
                        let _ = layout::fit(window, &view);
                    }
                }
                _ => {}
            }
        })
        .run(context)
        .expect("无法启动 DSH Desktop");
}
