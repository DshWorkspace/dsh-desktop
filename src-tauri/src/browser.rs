use crate::{desktop, endpoint, tabs};
use std::{cell::Cell, ptr, rc::Rc};
use tauri::{AppHandle, webview::PlatformWebview};
use url::Url;
use webview2_com::{
    AcceleratorKeyPressedEventHandler, ClearBrowsingDataCompletedHandler,
    LaunchingExternalUriSchemeEventHandler, Microsoft::Web::WebView2::Win32::*,
    NavigationCompletedEventHandler, NavigationStartingEventHandler,
    NewWindowRequestedEventHandler, SourceChangedEventHandler, take_pwstr,
};
use windows_core::{BOOL, Interface, PWSTR, Result, w};
use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

/// 只把用户触发的网页链接交给系统。重定向、脚本弹窗及自定义协议不能启动外部程序。
fn open_link(url: &Url) {
    if !endpoint::web_url(url) {
        return;
    }
    let file: Vec<u16> = url.as_str().encode_utf16().chain(Some(0)).collect();
    unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            w!("open").as_ptr(),
            file.as_ptr(),
            ptr::null(),
            ptr::null(),
            SW_SHOWNORMAL,
        );
    }
}

pub fn clear_data(app: &AppHandle, view: PlatformWebview) -> Result<()> {
    let core = unsafe { view.controller().CoreWebView2()? };
    let app = app.clone();
    unsafe {
        core.cast::<ICoreWebView2_13>()?
            .Profile()?
            .cast::<ICoreWebView2Profile2>()?
            .ClearBrowsingDataAll(&ClearBrowsingDataCompletedHandler::create(Box::new(
                move |result| {
                    desktop::cleared(&app, result.is_ok());
                    Ok(())
                },
            )))
    }
}

/// 仅订阅顶层导航，不限制 DSH 插件 iframe 和子资源。WebView2 的 COM 对象始终留在 UI 线程。
pub fn install(handle: &AppHandle, tab: u32, view: PlatformWebview) -> Result<()> {
    accelerators(handle, &view)?;
    let core = unsafe { view.controller().CoreWebView2()? };
    let mut token = 0;
    unsafe {
        let settings = core.Settings()?;
        settings.SetAreHostObjectsAllowed(false)?;
        settings.SetIsWebMessageEnabled(false)?;
        settings.SetIsBuiltInErrorPageEnabled(false)?;
        core.cast::<ICoreWebView2_18>()?
            .add_LaunchingExternalUriScheme(
                &LaunchingExternalUriSchemeEventHandler::create(Box::new(|_, args| {
                    if let Some(args) = args {
                        args.SetCancel(true)?;
                    }
                    Ok(())
                })),
                &mut token,
            )?;
    }
    let app = handle.clone();
    unsafe {
        core.add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                args.SetHandled(true)?;
                let mut initiated = BOOL::default();
                args.IsUserInitiated(&mut initiated)?;
                if initiated.as_bool() {
                    let mut uri = PWSTR::null();
                    args.Uri(&mut uri)?;
                    if let Ok(url) = Url::parse(&take_pwstr(uri)) {
                        if desktop::owns(&app, tab, &url) {
                            desktop::popup(&app, tab, url);
                        } else {
                            open_link(&url);
                        }
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
    }

    // 单页应用会用 replaceState 切换入口，不一定触发完整导航。
    let app = handle.clone();
    unsafe {
        core.add_SourceChanged(
            &SourceChangedEventHandler::create(Box::new(move |sender, _| {
                if let Some(core) = sender {
                    let mut source = PWSTR::null();
                    core.Source(&mut source)?;
                    if let Ok(url) = Url::parse(&take_pwstr(source)) {
                        desktop::metadata(&app, tab, None, Some(&url));
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
    }

    // 以导航 ID 关联回调，忽略上次地址被替换后迟到的完成事件。
    let navigation = Rc::new(Cell::new(None));
    let started = navigation.clone();
    // DSH 配对和令牌登录会跳回 ./，只在该标签的登录过程中暂存脱敏入口。
    let login = Rc::new(Cell::new(None::<Url>));
    let pending = login.clone();
    let app = handle.clone();
    unsafe {
        core.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |sender, args| {
                let Some(args) = args else { return Ok(()) };
                let mut uri = PWSTR::null();
                args.Uri(&mut uri)?;
                let raw = take_pwstr(uri);
                let mut id = 0;
                args.NavigationId(&mut id)?;
                let url = Url::parse(&raw).ok();
                if let Some(target) = url.as_ref().filter(|value| desktop::owns(&app, tab, value)) {
                    if let Some(entry) = pending.take()
                        && entry.join("./").ok().as_ref() == Some(target)
                        && let Some(core) = sender
                    {
                        started.set(None);
                        args.SetCancel(true)?;
                        let to = windows_core::HSTRING::from(entry.as_str());
                        core.Navigate(&to)?;
                        return Ok(());
                    }
                    if target.query_pairs().any(|(key, _)| key == "token") {
                        let entry = endpoint::home(target);
                        if entry.query().is_some() {
                            pending.set(Some(entry));
                        }
                    }
                    started.set(Some(id));
                } else {
                    args.SetCancel(true)?;
                    let mut initiated = BOOL::default();
                    let mut redirected = BOOL::default();
                    args.IsUserInitiated(&mut initiated)?;
                    args.IsRedirected(&mut redirected)?;
                    if initiated.as_bool()
                        && !redirected.as_bool()
                        && let Some(url) = url
                    {
                        open_link(&url);
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
    }

    let app = handle.clone();
    unsafe {
        core.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |sender, args| {
                let Some(args) = args else { return Ok(()) };
                let mut id = 0;
                args.NavigationId(&mut id)?;
                if navigation.get() != Some(id) {
                    return Ok(());
                }
                navigation.set(None);
                let mut success = BOOL::default();
                args.IsSuccess(&mut success)?;
                let mut code = 0;
                args.cast::<ICoreWebView2NavigationCompletedEventArgs2>()?
                    .HttpStatusCode(&mut code)?;
                login.set(None);
                if code == 401
                    && let Some(core) = sender
                {
                    let mut source = PWSTR::null();
                    core.Source(&mut source)?;
                    if let Ok(url) = Url::parse(&take_pwstr(source)) {
                        let entry = endpoint::home(&url);
                        if entry.query().is_some() {
                            login.set(Some(entry));
                        }
                    }
                }
                let error = match code {
                    401 => None,
                    400.. => Some(format!("服务返回 HTTP {code}，请检查地址后重试。")),
                    _ if !success.as_bool() => Some(desktop::LOAD_ERROR.into()),
                    _ => None,
                };
                // 提交到下一次 UI 事件，避免在 COM 回调内关闭发生错误的页面。
                let app = app.clone();
                defer(app, move |app| desktop::completed(&app, tab, error));
                Ok(())
            })),
            &mut token,
        )?;
    }
    Ok(())
}

fn defer(app: AppHandle, f: impl FnOnce(AppHandle) + Send + 'static) {
    tauri::async_runtime::spawn_blocking(move || {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || f(handle));
    });
}

pub fn install_shell(app: &AppHandle, view: PlatformWebview) -> Result<()> {
    // 工具栏高度匹配窗口 DPI，网页缩放只影响服务视图。
    unsafe {
        view.controller()
            .CoreWebView2()?
            .Settings()?
            .SetIsZoomControlEnabled(false)?;
    }
    accelerators(app, &view)
}

/// 由 WebView2 在网页、插件 iframe 或本地工具栏获得焦点时统一处理。
fn accelerators(handle: &AppHandle, view: &PlatformWebview) -> Result<()> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetKeyState, VK_CONTROL, VK_MENU, VK_SHIFT,
    };
    let app = handle.clone();
    let mut token = 0;
    unsafe {
        view.controller().add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut key = 0;
                args.VirtualKey(&mut key)?;
                let down = |key: u16| GetKeyState(key as i32) < 0;
                if let Some(action) =
                    tabs::shortcut(key, down(VK_CONTROL), down(VK_SHIFT), down(VK_MENU))
                {
                    args.SetHandled(true)?;
                    let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
                    args.KeyEventKind(&mut kind)?;
                    let mut physical = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                    args.PhysicalKeyStatus(&mut physical)?;
                    if kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                        && !physical.WasKeyDown.as_bool()
                    {
                        defer(app.clone(), move |app| desktop::tab_action(app, action));
                    }
                }
                Ok(())
            })),
            &mut token,
        )
    }
}
