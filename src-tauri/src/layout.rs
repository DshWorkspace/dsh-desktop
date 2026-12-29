//! 本地控制页铺满窗口，服务视图覆盖工具栏以下区域。菜单只改变可见区域，不改变网页布局。
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, Rect, Webview, Window};
use windows_sys::Win32::Graphics::Gdi::{
    CombineRgn, CreateRectRgn, CreateRoundRectRgn, DeleteObject, RGN_DIFF, SetWindowRgn,
};

pub const BAR_HEIGHT: u32 = 40;

pub fn fit(window: &Window, page: &Webview) -> tauri::Result<()> {
    let size = window.inner_size()?;
    if size.width == 0 || size.height == 0 {
        return Ok(());
    }
    page.set_bounds(page_bounds(size, window.scale_factor()?))
}

fn page_bounds(size: PhysicalSize<u32>, scale: f64) -> Rect {
    let top = (BAR_HEIGHT as f64 * scale).round() as u32;
    Rect {
        position: PhysicalPosition::new(0, top as i32).into(),
        size: PhysicalSize::new(size.width, size.height.saturating_sub(top)).into(),
    }
}

/// WebView2 子窗口不会遵循兄弟页面的 CSS z-index。只在菜单打开期间，
/// 从前景子窗口裁出菜单的圆角区域，让下层本地菜单接收绘制和点击。
pub fn clip(page: &Webview, rect: Option<[i32; 5]>) {
    let _ = page.with_webview(move |platform| unsafe {
        let mut hwnd = Default::default();
        if platform.controller().ParentWindow(&mut hwnd).is_err() {
            return;
        }
        let Some([left, top, right, bottom, radius]) = rect else {
            SetWindowRgn(hwnd.0, std::ptr::null_mut(), 1);
            return;
        };
        let mut bounds = Default::default();
        if platform.controller().Bounds(&mut bounds).is_err() {
            return;
        }
        let region = CreateRectRgn(0, 0, bounds.right, bounds.bottom);
        let menu = CreateRoundRectRgn(left, top, right + 1, bottom + 1, 2 * radius, 2 * radius);
        CombineRgn(region, region, menu, RGN_DIFF);
        DeleteObject(menu);
        // 成功后区域句柄归系统所有。
        if SetWindowRgn(hwnd.0, region, 1) == 0 {
            DeleteObject(region);
        }
    });
}

#[tauri::command]
pub fn menu_region(app: AppHandle, id: u32, rect: Option<[i32; 5]>) {
    if let Some(page) = app.get_webview(&crate::desktop::label(id)) {
        clip(&page, rect);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_starts_below_toolbar_and_fills_remaining_pixels() {
        for (scale, y) in [(1.0, 40), (1.25, 50), (1.5, 60), (1.75, 70), (2.0, 80)] {
            let rect = page_bounds(PhysicalSize::new(1163, 817), scale);
            assert_eq!(
                rect.position.to_physical::<i32>(scale),
                PhysicalPosition::new(0, y)
            );
            assert_eq!(
                rect.size.to_physical::<u32>(scale),
                PhysicalSize::new(1163, 817 - y as u32)
            );
        }
    }
}
