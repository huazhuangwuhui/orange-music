using System;
using System.Net.Http;
using System.Text;
using System.Threading.Tasks;

namespace CryptoProof
{
    internal static class Program
    {
        private const string Ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

        private static async Task Main()
        {
            Console.OutputEncoding = Encoding.UTF8;

            await CompareCrypto();
            await RealSearch();
        }

        /// <summary>与 JS 版逐字节对比（固定 secret）</summary>
        private static Task CompareCrypto()
        {
            const string secret = "0123456789abcdef";
            const string data = "{\"csrf_token\":\"\",\"s\":\"晴天\",\"type\":1,\"limit\":30,\"offset\":0}";

            var p1 = OrangeJuiceMusic.Engine.NeteaseCrypto.Aes(data, "0CoJUm6Qyw8W8jud", "0102030405060708");
            var body = OrangeJuiceMusic.Engine.NeteaseCrypto.Build(data, secret);

            Console.WriteLine("=== 1. 与 JS 版逐字节对比 ===");
            Console.WriteLine("P1   " + p1);
            Console.WriteLine("BODY " + body);
            Console.WriteLine();
            return Task.CompletedTask;
        }

        /// <summary>用 C# 算出的签名真实请求网易云搜索接口</summary>
        private static async Task RealSearch()
        {
            Console.WriteLine("=== 2. 真实请求网易云 /weapi/search/get ===");
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(15) };
            http.DefaultRequestHeaders.TryAddWithoutValidation("User-Agent", Ua);
            http.DefaultRequestHeaders.TryAddWithoutValidation("Referer", "https://music.163.com/");

            var payload = "{\"csrf_token\":\"\",\"s\":\"晴天\",\"type\":1,\"offset\":0,\"limit\":30}";
            var form = OrangeJuiceMusic.Engine.NeteaseCrypto.Build(payload);

            var content = new StringContent(form, Encoding.UTF8, "application/x-www-form-urlencoded");
            var resp = await http.PostAsync("https://music.163.com/weapi/search/get", content);
            var text = await resp.Content.ReadAsStringAsync();

            Console.WriteLine("HTTP " + (int)resp.StatusCode + "  响应长度 " + text.Length);
            var head = text.Length > 600 ? text.Substring(0, 600) : text;
            Console.WriteLine(head);

            try
            {
                var node = System.Text.Json.Nodes.JsonNode.Parse(text);
                var songs = node?["result"]?["songs"] as System.Text.Json.Nodes.JsonArray;
                Console.WriteLine();
                Console.WriteLine("songCount = " + node?["result"]?["songCount"]);
                Console.WriteLine("返回歌曲数 = " + (songs?.Count ?? 0));
                if (songs != null && songs.Count > 0)
                {
                    var s0 = songs[0];
                    Console.WriteLine("第一首: " + s0?["name"] + " — " + s0?["ar"]?[0]?["name"] + "  id=" + s0?["id"]);
                }
            }
            catch (Exception ex)
            {
                Console.WriteLine("解析失败: " + ex.Message);
            }
        }
    }
}
