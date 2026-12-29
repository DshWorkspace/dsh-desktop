use serde::{Deserialize, Serialize};
use std::{fs, path::Path};
use tauri::Window;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetWindowPlacement, SW_SHOWMAXIMIZED, SW_SHOWNORMAL, SetWindowPlacement, WINDOWPLACEMENT,
    WPF_RESTORETOMAXIMIZED,
};

#[derive(Serialize, Deserialize)]
struct Placement {
    bounds: [i32; 4],
    maximized: bool,
}

fn current(window: &Window) -> Option<WINDOWPLACEMENT> {
    let mut info = WINDOWPLACEMENT {
        length: size_of::<WINDOWPLACEMENT>() as u32,
        ..Default::default()
    };
    let handle = window.hwnd().ok()?;
    (unsafe { GetWindowPlacement(handle.0, &mut info) } != 0).then_some(info)
}

/// 记住还原后的矩形，不把最大化或最小化时的屏幕坐标当成普通窗口尺寸。
pub fn save(window: &Window, path: &Path) {
    if let Some(info) = current(window) {
        let rect = info.rcNormalPosition;
        let saved = Placement {
            bounds: [rect.left, rect.top, rect.right, rect.bottom],
            maximized: info.showCmd == SW_SHOWMAXIMIZED as u32
                || info.flags & WPF_RESTORETOMAXIMIZED != 0,
        };
        let _ = fs::write(path, serde_json::to_vec(&saved).unwrap());
    }
}

/// 使用成对的 Win32 API 保持任务栏偏移一致，显示器被移除时由系统校正位置。
pub fn restore(window: &Window, path: &Path) -> tauri::Result<()> {
    if let Some(saved) = fs::read(path)
        .ok()
        .and_then(|data| serde_json::from_slice::<Placement>(&data).ok())
        && let Some(mut info) = current(window)
    {
        let rect = &mut info.rcNormalPosition;
        [rect.left, rect.top, rect.right, rect.bottom] = saved.bounds;
        info.showCmd = if saved.maximized {
            SW_SHOWMAXIMIZED
        } else {
            SW_SHOWNORMAL
        } as u32;
        if unsafe { SetWindowPlacement(window.hwnd()?.0, &info) } != 0 {
            return Ok(());
        }
    }
    window.show()
}
