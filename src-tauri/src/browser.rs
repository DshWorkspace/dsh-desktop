use crate::{desktop, endpoint};
use std::{cell::Cell, ptr, rc::Rc};
use tauri::{AppHandle, webview::PlatformWebview};
use url::Url;
use webview2_com::{
    ClearBrowsingDataCompletedHandler, LaunchingExternalUriSchemeEventHandler,
    Microsoft::Web::WebView2::Win32::*, NavigationCompletedEventHandler,
    NavigationStartingEventHandler, NewWindowRequestedEventHandler, take_pwstr,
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

fn clear_data(app: &AppHandle, core: &ICoreWebView2) -> Result<()> {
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
pub fn install(handle: &AppHandle, view: PlatformWebview) -> Result<()> {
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
            &NewWindowRequestedEventHandler::create(Box::new(move |sender, args| {
                let Some(args) = args else { return Ok(()) };
                args.SetHandled(true)?;
                let mut initiated = BOOL::default();
                args.IsUserInitiated(&mut initiated)?;
                if initiated.as_bool() {
                    let mut uri = PWSTR::null();
                    args.Uri(&mut uri)?;
                    if let Ok(url) = Url::parse(&take_pwstr(uri)) {
                        if desktop::owns(&app, &url) {
                            if let Some(sender) = sender {
                                let target = windows_core::HSTRING::from(url.as_str());
                                sender.Navigate(&target)?;
                            }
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

    // 以导航 ID 关联回调，忽略上次地址被替换后迟到的完成事件。
    let navigation = Rc::new(Cell::new(None));
    let started = navigation.clone();
    let app = handle.clone();
    unsafe {
        core.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut uri = PWSTR::null();
                args.Uri(&mut uri)?;
                let raw = take_pwstr(uri);
                let mut id = 0;
                args.NavigationId(&mut id)?;
                if raw == "about:blank" && desktop::allow_blank(&app) {
                    started.set(if desktop::clearing(&app) {
                        Some((id, true))
                    } else {
                        None
                    });
                    return Ok(());
                }
                let url = Url::parse(&raw).ok();
                if url.as_ref().is_some_and(|value| desktop::owns(&app, value)) {
                    started.set(Some((id, false)));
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
                let (Some(core), Some(args)) = (sender, args) else {
                    return Ok(());
                };
                let mut id = 0;
                args.NavigationId(&mut id)?;
                let Some((expected, clear)) = navigation.get() else {
                    return Ok(());
                };
                if id != expected {
                    return Ok(());
                }
                navigation.set(None);
                let mut success = BOOL::default();
                args.IsSuccess(&mut success)?;
                if clear {
                    if !success.as_bool() || clear_data(&app, &core).is_err() {
                        desktop::cleared(&app, false);
                    }
                } else {
                    let mut code = 0;
                    args.cast::<ICoreWebView2NavigationCompletedEventArgs2>()?
                        .HttpStatusCode(&mut code)?;
                    desktop::completed(&app, success.as_bool(), code);
                }
                Ok(())
            })),
            &mut token,
        )?;
    }
    Ok(())
}
