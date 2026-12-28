# 橙汁音乐 · 云端索引服务（方案 C 服务端原型）
#
# 在仓库根目录构建：
#   docker build -f tools/index-cloud/Dockerfile -t cz-index-cloud .
#
# 运行（首次会因 /data 里没有索引而退出，先放索引再重启，或直接挂载文件）：
#   docker run -d --name cz-index-cloud -p 8787:8787 \
#     -v cz-index-data:/data \
#     -v /宿主机路径/index-tracks.txt:/data/index-tracks.txt:ro \
#     -e CZ_INDEX_KEY=改成你的密钥 \
#     cz-index-cloud
#
# 一个数据目录里只需 index-tracks.txt（索引本体）；index-fallback.txt、
# index-covers.txt、index-artist-filled.txt 是服务运行时自动产生的增量，会落在 /data。

FROM mcr.microsoft.com/dotnet/sdk:9.0 AS build
WORKDIR /src
COPY tools/index-cloud/index-cloud.csproj tools/index-cloud/
COPY tools/index-cloud/Program.cs tools/index-cloud/
COPY src/Engine/CzHttpServer.cs src/Engine/
COPY src/Engine/CzHttpTypes.cs src/Engine/
COPY src/Engine/CzRuntime.cs src/Engine/
COPY src/Engine/Sources/CatalogModels.cs src/Engine/Sources/
COPY src/Engine/Sources/CatalogSimpData.cs src/Engine/Sources/
COPY src/Engine/Sources/TrackIndexService.cs src/Engine/Sources/
RUN dotnet publish tools/index-cloud/index-cloud.csproj -c Release -o /app --nologo

FROM mcr.microsoft.com/dotnet/runtime:9.0 AS runtime
WORKDIR /app
COPY --from=build /app .
ENV CZ_DATA=/data \
    CZ_INDEX_PORT=8787
VOLUME ["/data"]
EXPOSE 8787
ENTRYPOINT ["dotnet", "index-cloud.dll"]
