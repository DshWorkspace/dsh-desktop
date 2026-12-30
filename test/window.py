"""仅对独立桌面中指定进程的 DSH 窗口发送 Win32 消息。"""
import ctypes
import json
import os
import sys
import time

import win32api as api
import win32con as con
import win32gui as gui
import win32process as process
from PIL import Image
import win32ui

assert os.environ.get("AGENT_TEST_DESKTOP") == r"WinSta0\AgentTest"
ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
pid = int(sys.argv[1])
action = sys.argv[2]
matches = []


def match(hwnd, _):
    if (process.GetWindowThreadProcessId(hwnd)[1] == pid and gui.IsWindowVisible(hwnd)
            and gui.GetWindowText(hwnd) == "DSH Desktop"):
        matches.append(hwnd)
    return True


gui.EnumWindows(match, None)
window, = matches
if action == "close":
    gui.PostMessage(window, con.WM_CLOSE, 0, 0)
elif action == "resize":
    gui.MoveWindow(window, 70, 80, 940, 660, True)
elif action == "maximize":
    gui.ShowWindow(window, con.SW_MAXIMIZE)
elif action == "placement":
    print(json.dumps(gui.GetWindowPlacement(window)))
elif action == "capture":
    x, y, right, bottom = gui.GetWindowRect(window)
    width, height = right - x, bottom - y
    hdc = gui.GetWindowDC(window)
    dc = win32ui.CreateDCFromHandle(hdc)
    memory = dc.CreateCompatibleDC()
    bitmap = win32ui.CreateBitmap()
    bitmap.CreateCompatibleBitmap(dc, width, height)
    old = memory.SelectObject(bitmap)
    try:
        assert ctypes.windll.user32.PrintWindow(window, memory.GetSafeHdc(), 2)
        image = Image.frombuffer("RGB", (width, height), bitmap.GetBitmapBits(True), "raw", "BGRX", 0, 1)
        image.save(sys.argv[3])
    finally:
        memory.SelectObject(old)
        gui.DeleteObject(bitmap.GetHandle())
        memory.DeleteDC()
        dc.DeleteDC()
        gui.ReleaseDC(window, hdc)
elif action == "popup-click":
    ratio = float(sys.argv[3])
    popups = []
    deadline = time.monotonic() + 2.5
    while time.monotonic() < deadline and not popups:
        def find_popup(hwnd, _):
            if gui.IsWindowVisible(hwnd) and gui.GetClassName(hwnd) == "Chrome_WidgetWin_1":
                rect = gui.GetWindowRect(hwnd)
                if 80 < rect[2] - rect[0] < 400 and 80 < rect[3] - rect[1] < 400:
                    popups.append((hwnd, rect))
            return True
        gui.EnumWindows(find_popup, None)
        if not popups:
            time.sleep(0.05)
    assert popups, "未找到标签原生右键菜单"
    hwnd, rect = popups[0]
    pos = api.MAKELONG((rect[2] - rect[0]) // 2, int((rect[3] - rect[1]) * ratio))
    gui.PostMessage(hwnd, con.WM_MOUSEMOVE, 0, pos)
    time.sleep(0.05)
    gui.PostMessage(hwnd, con.WM_LBUTTONDOWN, con.MK_LBUTTON, pos)
    time.sleep(0.05)
    gui.PostMessage(hwnd, con.WM_LBUTTONUP, 0, pos)
else:
    raise ValueError(action)
