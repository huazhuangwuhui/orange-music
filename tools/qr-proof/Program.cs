using System;
using OrangeJuiceMusic.Engine;

namespace OrangeJuiceMusic.Tools
{
    /// <summary>
    /// 二维码生成器校验：把 8 种掩码下的模块矩阵全打出来，
    /// 由 verify.js 用 npm 的 qrcode 包生成同参数矩阵逐位比对。
    /// </summary>
    internal static class Program
    {
        private static void Main(string[] args)
        {
            var text = args.Length > 0 ? args[0] : "https://music.163.com/login?codekey=6a1f0c2d9e8b7a5f4c3d2e1b0a9f8e7d";
            for (int mask = 0; mask < 8; mask++)
            {
                var m = QrCode.Encode(text, mask);
                int n = m.GetLength(0);
                Console.WriteLine("MASK " + mask + " SIZE " + n);
                for (int y = 0; y < n; y++)
                {
                    var sb = new System.Text.StringBuilder(n);
                    for (int x = 0; x < n; x++) sb.Append(m[y, x] ? '1' : '0');
                    Console.WriteLine(sb.ToString());
                }
            }
        }
    }
}
