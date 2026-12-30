"""仅在测试启动的虚拟显示器内按下并释放退出键，取消保存提示。"""

import time
from ctypes import CDLL, c_void_p

x11 = CDLL('libX11.so.6')
xtest = CDLL('libXtst.so.6')
x11.XOpenDisplay.restype = c_void_p
display = c_void_p(x11.XOpenDisplay(None))
assert display
try:
    key = x11.XKeysymToKeycode(display, 0xFF1B)
    for down in (True, False):
        xtest.XTestFakeKeyEvent(display, key, down, 0)
        x11.XFlush(display)
        time.sleep(0.08)
finally:
    x11.XCloseDisplay(display)
