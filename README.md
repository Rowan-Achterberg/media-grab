# MediaGrab 媒体下载器

输入网页链接，自动识别页面上的音频和视频，勾选后多线程下载到本地。Windows 11 风格界面。

## 功能

- **自动识别**：在内置浏览窗口中打开页面，监听其网络请求，列出其中的音视频（直链文件和 HLS / m3u8 流）
- **手动浏览**：需要登录或手动点击播放的页面，可打开浏览窗口操作，软件在后台记录
- **选择下载**：勾选部分或全部；保存位置可更改
- **自然命名**：按页面标题命名，多个文件自动加清晰度和序号；名称可直接修改；重名自动加 (1)
- **多线程**：线程数 1–32 可调，推荐 8，界面给出每档的说明
- **大文件分段**：把文件切成多段，从不同位置同时下载并直接写入对应偏移；分段数可选，默认按文件大小自动决定
- **断线续传**：单段中断后从断点重试
- **HLS**：分片并行下载、AES-128 解密、按序合并；系统装有 ffmpeg 时自动转成 mp4，否则保存为 .ts

不支持：DRM 加密内容、直播流、DASH（.mpd）。请只下载你有权保存的内容。

## 安装

到本仓库的 **Actions → Build installers** 下载最新一次构建的产物，或到 **Releases** 下载：

| 文件 | 适用电脑 |
| --- | --- |
| `MediaGrab-Setup-x.y.z-x64.exe` | Intel / AMD 处理器 |
| `MediaGrab-Setup-x.y.z-arm64.exe` | ARM 处理器（如骁龙 X） |

安装包没有代码签名，首次运行时 Windows 可能提示“已保护你的电脑”，点“更多信息 → 仍要运行”。

## 开发

```bash
npm install
npm start        # 运行
npm test         # 下载内核测试
npm run dist     # 在 Windows 上生成 x64 和 ARM64 安装包（输出到 release/）
```

推送 `v*` 标签（如 `v1.0.0`）会自动构建并发布到 Releases。

## 结构

```
src/core/      下载内核（纯 Node）：downloader 分段并行、hls 解析、naming 命名、advice 推荐值
src/main/      Electron 主进程：sniffer 页面嗅探、main 窗口与 IPC
src/renderer/  界面：React + Fluent UI
test/          内核测试
```
