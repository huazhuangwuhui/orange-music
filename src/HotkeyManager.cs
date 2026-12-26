using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

namespace OrangeJuiceMusic
{
    /// <summary>
    /// 全局快捷键（Win32 RegisterHotKey，挂在主窗口 HWND 上）。
    ///
    /// 为什么用 RegisterHotKey 而不是网页 keydown：
    ///   · 用户要求"软件开着时"就能控制播放 —— 包括窗口最小化到托盘、在别的程序里打字时；
    ///   · 网页 keydown 只在主窗口有焦点时有效，切出去就失灵了。
    /// 收到 WM_HOTKEY 后回调外面（MainWindow 再转成 window.__mediaKey(...) 走网页现有播放控制）。
    /// 窗口销毁时系统会自动注销，这里仍在 Dispose 里显式注销，避免重装/重注册残留。
    /// </summary>
    internal sealed class HotkeyManager : IDisposable
    {
        private const int WM_HOTKEY = 0x0312;

        private const uint MOD_ALT = 0x0001;
        private const uint MOD_CONTROL = 0x0002;
        private const uint MOD_SHIFT = 0x0004;
        private const uint MOD_WIN = 0x0008;
        private const uint MOD_NOREPEAT = 0x4000;   // 按住不放不连发：切歌键连发会一次跳好几首

        public const string ActPlayPause = "playpause";
        public const string ActPrev = "prev";
        public const string ActNext = "next";

        // 热键 id → 动作。id 从 1 开始（WM_HOTKEY 的 wParam）。
        private const int ID_PLAY_PAUSE = 1;
        private const int ID_PREV = 2;
        private const int ID_NEXT = 3;

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

        // 子类化主窗口消息（与 TrayIcon 用同一套 comctl32 子类链，id 不同不冲突）
        private delegate IntPtr SubclassProc(IntPtr h, IntPtr msg, IntPtr wp, IntPtr lp);

        [DllImport("comctl32.dll")]
        private static extern bool SetWindowSubclass(IntPtr hwnd, SubclassProc proc, IntPtr id, IntPtr data);

        [DllImport("comctl32.dll")]
        private static extern bool RemoveWindowSubclass(IntPtr hwnd, SubclassProc proc, IntPtr id);

        [DllImport("comctl32.dll")]
        private static extern IntPtr DefSubclassProc(IntPtr h, IntPtr msg, IntPtr wp, IntPtr lp);

        private readonly IntPtr _hwnd;
        private readonly Action<string> _onHotkey;
        private readonly HashSet<int> _registered = new HashSet<int>();
        private SubclassProc _hook;   // 必须字段持有：委托被 GC 回收后系统再回调会崩

        private const IntPtr SUBCLASS_ID = (IntPtr)2;

        public HotkeyManager(IntPtr hwnd, Action<string> onHotkey)
        {
            _hwnd = hwnd;
            _onHotkey = onHotkey;
            try
            {
                _hook = HookProc;
                if (!SetWindowSubclass(_hwnd, _hook, SUBCLASS_ID, IntPtr.Zero))
                    App.Log("hotkey: SetWindowSubclass 失败 code=" + Marshal.GetLastWin32Error());
            }
            catch (Exception ex) { App.Log("hotkey hook fail: " + ex.Message); }
        }

        /// <summary>
        /// 按配置重新注册全部热键。先全部注销再注册，改键即时生效。
        /// 返回 JSON 回执（ok / enabled / registered / failed[{action,key,code}]），
        /// 网页据此提示"被其他程序占用"等失败原因。error code：1409=已被占用，0=格式无法识别。
        /// </summary>
        public string Apply(bool enabled, string playPause, string prev, string next)
        {
            UnregisterAll();
            var fails = new StringBuilder();
            int registered = 0;

            if (enabled)
            {
                var binds = new (string action, int id, string key)[]
                {
                    (ActPlayPause, ID_PLAY_PAUSE, playPause),
                    (ActPrev, ID_PREV, prev),
                    (ActNext, ID_NEXT, next),
                };
                foreach (var (action, id, key) in binds)
                {
                    if (string.IsNullOrWhiteSpace(key)) continue;   // 清空 = 这个动作不设快捷键
                    if (!TryParse(key, out uint mods, out uint vk))
                    {
                        AppendFail(fails, action, key, 0);
                        App.Log("hotkey: " + action + " \"" + key + "\" 格式无法识别");
                        continue;
                    }
                    if (RegisterHotKey(_hwnd, id, mods | MOD_NOREPEAT, vk))
                    {
                        _registered.Add(id);
                        registered++;
                        App.Log("hotkey: " + action + " " + key + " 已注册");
                    }
                    else
                    {
                        int err = Marshal.GetLastWin32Error();
                        AppendFail(fails, action, key, err);
                        App.Log("hotkey: " + action + " " + key + " 注册失败 code=" + err);
                    }
                }
            }

            bool ok = fails.Length == 0;
            App.Log("hotkey: apply enabled=" + enabled + " registered=" + registered + " ok=" + ok);
            return "{\"ok\":" + (ok ? "true" : "false")
                 + ",\"enabled\":" + (enabled ? "true" : "false")
                 + ",\"registered\":" + registered
                 + ",\"failed\":[" + fails + "]}";
        }

        private static void AppendFail(StringBuilder sb, string action, string key, int code)
        {
            if (sb.Length > 0) sb.Append(',');
            sb.Append("{\"action\":").Append(JsonSerializer.Serialize(action))
              .Append(",\"key\":").Append(JsonSerializer.Serialize(key ?? ""))
              .Append(",\"code\":").Append(code).Append('}');
        }

        private void UnregisterAll()
        {
            foreach (var id in _registered)
            {
                try { UnregisterHotKey(_hwnd, id); } catch { }
            }
            _registered.Clear();
        }

        private IntPtr HookProc(IntPtr h, IntPtr msg, IntPtr wp, IntPtr lp)
        {
            if (msg.ToInt32() == WM_HOTKEY)
            {
                int id = (int)wp.ToInt64();
                string act = id == ID_PLAY_PAUSE ? ActPlayPause
                           : id == ID_PREV ? ActPrev
                           : id == ID_NEXT ? ActNext : null;
                if (act != null)
                {
                    try { _onHotkey?.Invoke(act); } catch (Exception ex) { App.Log("hotkey callback fail: " + ex.Message); }
                    return IntPtr.Zero;
                }
            }
            return DefSubclassProc(h, msg, wp, lp);
        }

        /* ---------- 键名解析 ----------
         * 网页用 KeyboardEvent.code 命名（Ctrl+Alt+Space / Ctrl+Alt+ArrowLeft / Ctrl+Alt+KeyP …），
         * 存盘一律 ASCII，这里翻译成 VK。规则与前端录制处保持一致：
         *   · 修饰键：Ctrl / Alt / Shift / Win
         *   · 主键：A-Z、0-9、F1-F24、方向键、空格等
         *   · 无修饰键只允许 F1-F24（全局注册裸键会吞掉正常打字）；
         *     只带 Shift 的普通键也不行（Shift+A 会拦住全系统的输入）。 */
        private static bool TryParse(string text, out uint mods, out uint vk)
        {
            mods = 0; vk = 0;
            if (string.IsNullOrWhiteSpace(text)) return false;
            var parts = text.Split('+', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
            if (parts.Length == 0) return false;
            for (int i = 0; i < parts.Length; i++)
            {
                var p = parts[i];
                bool last = i == parts.Length - 1;
                if (!last)
                {
                    if (Is(p, "Ctrl") || Is(p, "Control")) { mods |= MOD_CONTROL; continue; }
                    if (Is(p, "Alt")) { mods |= MOD_ALT; continue; }
                    if (Is(p, "Shift")) { mods |= MOD_SHIFT; continue; }
                    if (Is(p, "Win") || Is(p, "Meta")) { mods |= MOD_WIN; continue; }
                    return false;
                }
                // 最后一个必须主键；写成 "Ctrl+Alt" 这种没有主键的视为无效
                if (Is(p, "Ctrl") || Is(p, "Control") || Is(p, "Alt") || Is(p, "Shift") || Is(p, "Win") || Is(p, "Meta"))
                    return false;
                if (!TryKeyVk(p, out vk)) return false;
            }
            if (vk == 0) return false;
            bool isFn = vk >= 0x70 && vk <= 0x87;   // F1 ~ F24
            if (mods == 0 && !isFn) return false;
            if (mods == MOD_SHIFT && !isFn) return false;
            return true;

            static bool Is(string a, string b) => string.Equals(a, b, StringComparison.OrdinalIgnoreCase);
        }

        private static readonly Dictionary<string, uint> NamedVk = new Dictionary<string, uint>(StringComparer.OrdinalIgnoreCase)
        {
            ["Space"] = 0x20, ["Tab"] = 0x09, ["Enter"] = 0x0D, ["Backspace"] = 0x08,
            ["Delete"] = 0x2E, ["Insert"] = 0x2D, ["Home"] = 0x24, ["End"] = 0x23,
            ["PageUp"] = 0x21, ["PageDown"] = 0x22,
            ["ArrowLeft"] = 0x25, ["ArrowUp"] = 0x26, ["ArrowRight"] = 0x27, ["ArrowDown"] = 0x28,
            ["Minus"] = 0xBD, ["Equal"] = 0xBB, ["BracketLeft"] = 0xDB, ["BracketRight"] = 0xDD,
            ["Backslash"] = 0xDC, ["Semicolon"] = 0xBA, ["Quote"] = 0xDE, ["Comma"] = 0xBC,
            ["Period"] = 0xBE, ["Slash"] = 0xBF, ["Backquote"] = 0xC0,
            ["NumpadAdd"] = 0x6B, ["NumpadSubtract"] = 0x6D, ["NumpadMultiply"] = 0x6A,
            ["NumpadDivide"] = 0x6F, ["NumpadDecimal"] = 0x6E, ["NumpadEnter"] = 0x0D,
        };

        private static bool TryKeyVk(string token, out uint vk)
        {
            vk = 0;
            if (string.IsNullOrEmpty(token)) return false;
            if (token.Length == 1)
            {
                char c = char.ToUpperInvariant(token[0]);
                if (c >= 'A' && c <= 'Z') { vk = c; return true; }     // VK_A..VK_Z 正好是 ASCII
                if (c >= '0' && c <= '9') { vk = c; return true; }     // VK_0..VK_9 也正好是 ASCII
                return false;
            }
            if ((token[0] == 'F' || token[0] == 'f') &&
                int.TryParse(token.Substring(1), out int fn) && fn >= 1 && fn <= 24)
            {
                vk = (uint)(0x70 + fn - 1);
                return true;
            }
            if (token.Length == 7 && token.StartsWith("Numpad", StringComparison.OrdinalIgnoreCase) &&
                token[6] >= '0' && token[6] <= '9')
            {
                vk = (uint)(0x60 + (token[6] - '0'));
                return true;
            }
            return NamedVk.TryGetValue(token, out vk);
        }

        public void Dispose()
        {
            try { UnregisterAll(); } catch { }
            if (_hook != null)
            {
                try { RemoveWindowSubclass(_hwnd, _hook, SUBCLASS_ID); } catch { }
                _hook = null;
            }
        }
    }
}
