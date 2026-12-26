using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace OrangeJuiceMusic
{
    /// <summary>
    /// 录制快捷键期间的键盘抓取（WH_KEYBOARD_LL 低级键盘钩子）。
    ///
    /// 为什么不用网页 keydown：Ctrl+Space 这类组合会被系统输入法（中/英文切换）直接吞掉，
    /// 网页根本收不到 keydown（实测按下 Ctrl+Space 时页面 keys=[]），
    /// 所以用户在设置里想把「播放 / 暂停」改成 Ctrl+Space 时录不上、保存不了。
    /// 低级钩子在输入法 / 浏览器之前看到按键：录制期间把按键全部截下，自己维护修饰键状态，
    /// 翻译成 {code, ctrlKey, altKey, shiftKey, metaKey} 交给网页走同一套校验与保存逻辑。
    ///
    /// 安全约束：只在录制期间开启；结束录制、窗口关闭、隐藏到托盘或超时都会卸掉钩子，
    /// 否则键盘会被一直扣住。钩子回调只在安装它的线程（UI 线程）上执行，那里有消息循环。
    /// </summary>
    internal sealed class KeyCaptureHook : IDisposable
    {
        private const int WH_KEYBOARD_LL = 13;
        private const int WM_KEYDOWN = 0x0100;
        private const int WM_KEYUP = 0x0101;
        private const int WM_SYSKEYDOWN = 0x0104;
        private const int WM_SYSKEYUP = 0x0105;

        private delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        private struct KBDLLHOOKSTRUCT
        {
            public uint vkCode;
            public uint scanCode;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr SetWindowsHookExW(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool UnhookWindowsHookEx(IntPtr hhk);

        [DllImport("user32.dll")]
        private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr GetModuleHandleW(string lpModuleName);

        [DllImport("user32.dll")]
        private static extern short GetAsyncKeyState(int vKey);

        private readonly Action<string, bool, bool, bool, bool> _onKey;   // code, ctrl, alt, shift, win
        private readonly LowLevelKeyboardProc _proc;                       // 字段持有：委托被回收会崩
        private readonly HashSet<uint> _down = new HashSet<uint>();        // 已按下（过滤长按连发）
        private IntPtr _hookId = IntPtr.Zero;
        private bool _ctrl, _alt, _shift, _win;

        public KeyCaptureHook(Action<string, bool, bool, bool, bool> onKey)
        {
            _onKey = onKey;
            _proc = HookProc;
        }

        public bool IsActive => _hookId != IntPtr.Zero;

        public bool Start()
        {
            if (_hookId != IntPtr.Zero) return true;
            _down.Clear();
            // 初值取当前物理键状态：极端情况下钩子装上之前某个修饰键已经按着
            _ctrl = (GetAsyncKeyState(0x11) & 0x8000) != 0;
            _alt = (GetAsyncKeyState(0x12) & 0x8000) != 0;
            _shift = (GetAsyncKeyState(0x10) & 0x8000) != 0;
            _win = ((GetAsyncKeyState(0x5B) | GetAsyncKeyState(0x5C)) & 0x8000) != 0;
            try
            {
                _hookId = SetWindowsHookExW(WH_KEYBOARD_LL, _proc, GetModuleHandleW(null), 0);
            }
            catch (Exception ex)
            {
                App.Log("keycapture: SetWindowsHookEx 异常 " + ex.Message);
                _hookId = IntPtr.Zero;
            }
            if (_hookId == IntPtr.Zero)
            {
                App.Log("keycapture: SetWindowsHookEx 失败 code=" + Marshal.GetLastWin32Error());
                return false;
            }
            App.Log("keycapture: 已开启（录制快捷键）");
            return true;
        }

        public void Stop()
        {
            if (_hookId == IntPtr.Zero) return;
            try { UnhookWindowsHookEx(_hookId); } catch { }
            _hookId = IntPtr.Zero;
            _down.Clear();
            App.Log("keycapture: 已关闭");
        }

        private static bool IsModifier(uint vk)
        {
            switch (vk)
            {
                case 0x10: case 0xA0: case 0xA1:   // Shift
                case 0x11: case 0xA2: case 0xA3:   // Ctrl
                case 0x12: case 0xA4: case 0xA5:   // Alt
                case 0x5B: case 0x5C:              // Win
                    return true;
                default:
                    return false;
            }
        }

        private void SetMod(uint vk, bool down)
        {
            switch (vk)
            {
                case 0x10: case 0xA0: case 0xA1: _shift = down; break;
                case 0x11: case 0xA2: case 0xA3: _ctrl = down; break;
                case 0x12: case 0xA4: case 0xA5: _alt = down; break;
                case 0x5B: case 0x5C: _win = down; break;
            }
        }

        private IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam)
        {
            try
            {
                if (nCode >= 0)
                {
                    var k = Marshal.PtrToStructure<KBDLLHOOKSTRUCT>(lParam);
                    uint vk = k.vkCode;
                    int msg = (int)wParam;
                    bool down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
                    bool up = msg == WM_KEYUP || msg == WM_SYSKEYUP;

                    // 修饰键也自己维护状态并截下：不交给系统，Win 不会弹开始菜单、Alt 不会激活菜单
                    if (IsModifier(vk))
                    {
                        if (down || up) SetMod(vk, down);
                        return (IntPtr)1;
                    }
                    if (down)
                    {
                        if (!_down.Add(vk)) return (IntPtr)1;   // 按住不放的重复事件直接吞掉
                        string code = VkToCode(vk);
                        if (code != null)
                        {
                            try { _onKey?.Invoke(code, _ctrl, _alt, _shift, _win); }
                            catch (Exception ex) { App.Log("keycapture callback: " + ex.Message); }
                        }
                        return (IntPtr)1;
                    }
                    if (up)
                    {
                        _down.Remove(vk);
                        return (IntPtr)1;
                    }
                }
            }
            catch (Exception ex)
            {
                App.Log("keycapture hook: " + ex.Message);
            }
            return CallNextHookEx(_hookId, nCode, wParam, lParam);
        }

        /// <summary>VK → 与网页 KeyboardEvent.code 一致的键名（C# 侧解析与前端录制共用同一套名字）。</summary>
        private static string VkToCode(uint vk)
        {
            if (vk >= 0x41 && vk <= 0x5A) return "Key" + (char)vk;
            if (vk >= 0x30 && vk <= 0x39) return "Digit" + (char)vk;
            if (vk >= 0x70 && vk <= 0x87) return "F" + (vk - 0x70 + 1);
            if (vk >= 0x60 && vk <= 0x69) return "Numpad" + (vk - 0x60);
            return VkNames.TryGetValue(vk, out var name) ? name : null;
        }

        private static readonly Dictionary<uint, string> VkNames = new Dictionary<uint, string>
        {
            [0x1B] = "Escape", [0x20] = "Space", [0x09] = "Tab", [0x0D] = "Enter",
            [0x08] = "Backspace", [0x2E] = "Delete", [0x2D] = "Insert",
            [0x24] = "Home", [0x23] = "End", [0x21] = "PageUp", [0x22] = "PageDown",
            [0x25] = "ArrowLeft", [0x26] = "ArrowUp", [0x27] = "ArrowRight", [0x28] = "ArrowDown",
            [0xBD] = "Minus", [0xBB] = "Equal", [0xDB] = "BracketLeft", [0xDD] = "BracketRight",
            [0xDC] = "Backslash", [0xBA] = "Semicolon", [0xDE] = "Quote", [0xBC] = "Comma",
            [0xBE] = "Period", [0xBF] = "Slash", [0xC0] = "Backquote",
            [0x6B] = "NumpadAdd", [0x6D] = "NumpadSubtract", [0x6A] = "NumpadMultiply",
            [0x6F] = "NumpadDivide", [0x6E] = "NumpadDecimal",
        };

        public void Dispose() => Stop();
    }
}
