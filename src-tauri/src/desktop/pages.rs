//! 服务视图的创建、导航元信息和显示切换。所有页面共享一个 WebView2 用户目录。
use super::{Desktop, LOAD_ERROR, MANAGER, completed, label, notify, status};
use crate::{browser, endpoint, layout};
use tauri::{
    AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, webview::WebviewBuilder,
};
use url::Url;

/// 只交换前后两页的可见性。后台页的标题、加载和失败通知不应抢走输入焦点。
pub(super) fn display(app: &AppHandle) {
    let desktop = app.state::<Desktop>();
    let (before, after) = {
        let mut session = desktop.session.lock().unwrap();
        let before = session.visible;
        session.visible = session.display_page();
        (before, session.visible)
    };
    if before != after {
        if let Some(id) = before
            && let Some(view) = app.get_webview(&label(id))
        {
            let _ = view.hide();
            layout::clip(&view, None);
        }
        if let Some(id) = after
            && let Some(view) = app.get_webview(&label(id))
        {
            let _ = layout::fit(&view.window(), &view);
            let _ = view.show();
            let _ = view.set_focus();
            read_appearance(app, id);
        } else if let Some(shell) = app.get_webview(MANAGER) {
            let _ = shell.set_focus();
        }
    }
    notify(app);
}

pub fn owns(app: &AppHandle, id: u32, url: &Url) -> bool {
    let desktop = app.state::<Desktop>();
    endpoint::web_url(url)
        && desktop
            .session
            .lock()
            .unwrap()
            .tabs
            .get_mut(id)
            .is_some_and(|tab| tab.entry.origin() == url.origin())
}

/// 网页标题和 history.replaceState 都可以独立于整页导航发生变化。
pub fn metadata(app: &AppHandle, id: u32, title: Option<String>, url: Option<&Url>) {
    let desktop = app.state::<Desktop>();
    let mut session = desktop.session.lock().unwrap();
    let Some(tab) = session.tabs.get_mut(id) else {
        return;
    };
    if let Some(url) = url
        && endpoint::web_url(url)
        && url.origin() == tab.entry.origin()
    {
        let entry = endpoint::home(url);
        if entry != tab.entry {
            tab.brand = None;
            tab.entry = entry;
        }
    }
    if let Some(title) = title {
        // WebView2 在没有文档标题时可能提供整个 URL，不能让登录参数出现在标签上。
        tab.title = if title == "about:blank"
            || Url::parse(&title).is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
        {
            String::new()
        } else {
            title
        };
    }
    drop(session);
    notify(app);
}

/// 与主题一起读取当前 ACP 的品牌。只返回用于匹配的 ID，不接收网页图稿或链接。
pub(super) fn read_appearance(app: &AppHandle, id: u32) {
    let Some(view) = app.get_webview(&label(id)) else {
        return;
    };
    let app = app.clone();
    let _ = view.eval_with_callback(
        r#"(() => {
          const scheme = getComputedStyle(document.documentElement).colorScheme
          const mode = new URLSearchParams(location.search).get('mode')
          const web = globalThis.__DSH_CODEX_WEB_MODE__
          const agent = mode?.startsWith('acp:') ? mode.slice(4) : null
          const source = agent && (web?.acpAgents?.find(a => a.id === agent)
            ?? web?.drainingAcpAgents?.find(a => a.id === agent))
          return [scheme, mode, source?.brand]
        })()"#,
        move |value| {
            let Ok((scheme, mode, brand)) =
                serde_json::from_str::<(String, Option<String>, Option<String>)>(&value)
            else {
                return;
            };
            let dark = match scheme.as_str() {
                "dark" => Some(true),
                "light" => Some(false),
                _ => None,
            };
            let desktop = app.state::<Desktop>();
            let mut session = desktop.session.lock().unwrap();
            let Some(tab) = session.tabs.get_mut(id) else {
                return;
            };
            // 地址可在异步读取期间切换，旧模式的结果不能覆盖新图标。
            if tab.entry.query_pairs().next().map(|(_, v)| v).as_deref() != mode.as_deref() {
                return;
            }
            if tab.dark != dark || tab.brand != brand {
                tab.dark = dark;
                tab.brand = brand;
                drop(session);
                notify(&app);
            }
        },
    );
}

pub(super) fn discard_pages(app: &AppHandle) {
    let desktop = app.state::<Desktop>();
    let pages = {
        let mut session = desktop.session.lock().unwrap();
        session.visible = None;
        session.tabs.drain()
    };
    for page in pages {
        if let Some(view) = app.get_webview(&label(page.id)) {
            let _ = view.close();
        }
    }
}

/// 从工作线程请求创建子视图，避免在同步命令或 WebView2 回调里嵌套消息循环。
pub(super) fn create_page(app: &AppHandle, target: Url) {
    let id = app
        .state::<Desktop>()
        .session
        .lock()
        .unwrap()
        .tabs
        .open(&target);
    display(app);
    attach(app, id, target);
}

/// 重试时从相同的脱敏地址重新建立视图，不能使用没有完成安全初始化的控件。
pub(super) fn retry(app: &AppHandle, id: u32, target: Url) {
    let desktop = app.state::<Desktop>();
    let next = desktop.session.lock().unwrap().tabs.replace(id, &target);
    if let Some(next) = next {
        if let Some(view) = app.get_webview(&label(id)) {
            let _ = view.close();
        }
        display(app);
        attach(app, next, target);
    }
}

/// 正常刷新沿用 WebView2 Reload；强制刷新走 DevTools 协议忽略缓存，失败时退回普通刷新。
pub(super) fn reload(app: &AppHandle, id: u32, force: bool) {
    let Some(view) = app.get_webview(&label(id)) else {
        return;
    };
    if !force {
        let _ = view.reload();
        return;
    }
    let fallback = view.clone();
    if view
        .with_webview(move |platform| {
            if browser::force_reload(platform).is_err() {
                let _ = fallback.reload();
            }
        })
        .is_err()
    {
        let _ = view.reload();
    }
}

fn attach(app: &AppHandle, id: u32, target: Url) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(window) = app.get_window("main") else {
            return;
        };
        let profile = app.state::<Desktop>().dir.join("webview");
        let builder = WebviewBuilder::new(
            &label(id),
            WebviewUrl::External(Url::parse("about:blank").unwrap()),
        )
        .data_directory(profile)
        .focused(false)
        .disable_drag_drop_handler()
        .on_document_title_changed(move |view, title| {
            metadata(view.app_handle(), id, Some(title), None)
        });
        let created = window.add_child(
            builder,
            PhysicalPosition::new(-1, -1),
            PhysicalSize::new(1, 1),
        );
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let Ok(view) = created else {
                completed(&handle, id, Some("无法创建网页，请检查 WebView2。".into()));
                return;
            };
            if !owns(&handle, id, &target) {
                let _ = view.close();
                return;
            }
            let _ = view.hide();
            // 首次运行的响应式脚本也应看到真实的桌面尺寸。
            let _ = layout::fit(&view.window(), &view);
            let app = handle.clone();
            let page = view.clone();
            if view
                .with_webview(move |platform| {
                    if browser::install(&app, id, platform).is_err() {
                        completed(
                            &app,
                            id,
                            Some("无法初始化浏览器组件，请更新 WebView2。".into()),
                        );
                    } else if page.navigate(target).is_err() {
                        completed(&app, id, Some(LOAD_ERROR.into()));
                    }
                })
                .is_err()
            {
                completed(&handle, id, Some(LOAD_ERROR.into()));
            }
        });
    });
}

pub fn popup(app: &AppHandle, source: u32, target: Url) {
    let state = status(app.state());
    if !state.managing && state.tabs.active == Some(source) && owns(app, source, &target) {
        create_page(app, target);
    }
}

pub(super) fn close_page(app: &AppHandle, id: u32) {
    let desktop = app.state::<Desktop>();
    {
        let mut state = desktop.session.lock().unwrap();
        state.tabs.remove(id);
        if state.tabs.active.is_none() {
            state.managing = true;
        }
    }
    if let Some(page) = app.get_webview(&label(id)) {
        let _ = page.close();
    }
    display(app);
}
