"""仅对独立桌面中指定进程的 DSH 窗口发送 Win32 消息。"""
import ctypes
import json
import os
import sys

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
elif action in ("manage", "refresh", "clear"):
    menu = gui.GetSubMenu(gui.GetMenu(window), 0)
    item = {"manage": 0, "refresh": 1, "clear": 3}[action]
    gui.PostMessage(window, con.WM_COMMAND, gui.GetMenuItemID(menu, item), 0)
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
else:
    raise ValueError(action)
