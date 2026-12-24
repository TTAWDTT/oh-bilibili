# oh-bilibili

适用于 macOS 和 Windows 的第三方哔哩哔哩桌面客户端。打开首页刷推荐，点进投稿看视频和弹幕，在「动态」查看关注 UP 主的新稿，也可以切到「听视频」把访谈或音乐现场当成音频队列连播。

| 平台 | 安装包 | 安装方式 |
| --- | --- | --- |
| macOS (Apple 芯片) | [下载 v0.1.5 (ZIP)][mac-download] | 解压后将 `oh-bilibili.app` 拖到「应用程序」。首次打开若提示无法验证开发者，参考 [Apple 的打开说明](https://support.apple.com/zh-cn/102445)。 |
| Windows (x64) | [下载 v0.1.5 (EXE)][win-download] | 双击安装到当前用户。缺少 WebView2 时，安装程序会联网获取。 |

v0.1.5 更换了单色图标，点开投稿时封面会展开到播放器。时长和分区收进「筛选」。从视频返回「本地资料」会保留已展开的结果和原位置。

Mac 应用采用本地签名，未经过 Apple 公证。Windows 安装程序未签名。两个安装包的 SHA-256 校验值见[发布说明][release]。

![Mac 版发现页，左侧是频道导航，右侧是推荐视频的封面](docs/assets/readme-home.jpg)

## 特色功能

- **前方高能 · 空降坐标。** 弹幕热度条标记高能时段，悬停或聚焦可预览该段弹幕并一键空降到对应时间。进度条拖动预览也会提示附近的高能坐标。
- **舞台高能金句一键空降。** 「听视频」整屏舞台展示当前投稿的高能弹幕金句，点一下跳到对应位置，多条峰值可以循环切换。
- **弹幕热词与防刷屏护体。** 弹幕面板从当前弹幕提炼高频热词供点击空降，并提供「防刷屏护体」开关过滤纯符号和重复灌水弹幕。
- **我的小电视听歌名片。** 个人中心根据本机历史、自建歌单、书签与笔记生成听歌称号和可复制文本名片，未登录也可使用。
- **长按点赞一键三连。** 观看页长按点赞键 (或聚焦后按住空格、回车) 一次完成点赞、投币和收藏，并按真实状态校验防误取消。
- **投稿收件箱。** 在「动态」按 UP 主、分区、时长或合集筛选新稿，批量标为已看、加入稍后再看或听视频队列。
- **B 站风味提示开关。** 在「设置 -> 外观」可随时关闭「B 站风味提示与高能标识」(持久化在 `oh-bilibili:culture`)，回到纯工具界面。

## 找到想看的投稿

打开「发现」时，「全部」只展示首页推荐。点「音乐」「舞蹈」等标签可切换到对应分区。在「全部分区」里打开「编辑常用」，可以调整顺序、新增或移除分区。

默认按 `Cmd+K` (Windows 为 `Ctrl+K`) 在顶栏搜视频和 UP 主，键位可在「设置 -> 快捷键」修改。从结果进入投稿后，返回会回到原卡片。顶栏也支持直接粘贴带 BV 号的视频网址，带 `?p=2&t=75` 参数时会从第 2 P 的 1:15 开始播放。直播和番剧提供浏览入口，选中后在系统浏览器打开。

在顶栏选择「搜索本地资料」，可按视频名、UP 主、收藏夹名、合集名或笔记原文查找。结果标出来源和上次看到的位置，点书签时间可直接跳到对应分 P。登录后同步过的收藏和稍后再看在断网时也能搜。

## 看视频

有字幕时，字幕旁的弹幕会变淡，挡住字幕的固定弹幕会优先换到空行。在「弹幕设置」打开「弹幕优先」可让弹幕显示在字幕前面。

- **找片段。** 拖动进度条可预览画面、落点时间和章节名。长视频可以在进度条上滚轮放大指针附近的时间，点「全片」恢复，点过进度条后可用左右键逐秒调整。
- **看弹幕。** 默认占画面顶部四分之一，视频下方可一键开关，或切换为半屏、全屏。
- **追多 P 和合集。** 在选集目录切换分 P，或从合集打开下一期。评论笔记中标了分 P 的时间点可以直接跳转。开启自动连播时，播放器在片尾预加载下一 P 开头；切到「听视频」后只预加载音频。默认仅在 Wi-Fi 下预加载，可在设置改为所有网络或关闭。

耳机断开切回扬声器时播放器会自动暂停，重连后按播放键继续。Mac 的「设置 -> 播放」提供「听视频时保持 Mac 唤醒」，接上电源、外接显示器和键鼠后可合盖听；直接合盖休眠时音频仍会停止。

在「声音设置」打开「音量一致」可减弱视频切换时的音量起伏，访谈和课程可再开「人声优先」。合集和多 P 投稿分别记住这两个开关和倍速，切到听视频或播放下载音频时同样沿用。

右键画面打开「播放诊断」可查看缓冲、丢帧、首帧和定位耗时，并复制诊断摘要。流地址失效时会先重取地址，仍失败时可从原位置重试或切换线路。

在「稍后再看」可按 UP 主或时长排序，点「批量整理」分配到本机清单或移除已看完投稿。移除会同步到 B 站账号，多 P 投稿会等所有分 P 看完。

「已下载」支持按状态筛选、播放全部已完成音频、批量重试失败项、查看文件大小、重命名和清理带进度的文件。「空间设置」可限制新下载占用，或为追更合集只保留最近几期 (按投稿发布日期，日期不全时保留已有文件)。

观看时按 `B` 记下当前时刻 (输入框和弹窗内不触发)，右栏「书签」按时间排列并支持跳转。视频笔记可导出 Markdown，保留 BV 号、分 P、时间码和备注。书签旁可点「收藏名场面」并附带一句弹幕，在「收藏夹 -> 名场面」可跳回播放或导出带标题和时间码的 PNG 到系统图片目录。

有字幕的投稿可在字幕菜单搜台词、导出 SRT 或纯文本；有双语字幕时可导出双语 SRT。按 `/` 或 `Cmd+F` 直接打开搜索，带搜索词导出时只写入匹配台词。

常用观看快捷键包括空格播放或暂停、`←` / `→` 快退或快进 5 秒、`D` 开关弹幕、`M` 静音、`W` 铺满窗口、`F` 系统全屏。窄窗口里仍显示总时长，悬停喇叭即可调音量。

## 账号与收藏

用手机 B 站扫码登录后可查看收藏夹、历史和稍后再看。在 UP 主空间可浏览公开的置顶投稿、代表作和合集，或点「发消息」在消息中心私信。私信支持粘贴图片，Enter 发送、Shift+Enter 换行；图文同时发送时若只有一项成功，另一项留在草稿方便重试。登录凭据只存本机，清晰度和可看内容取决于账号授权。

收藏夹支持「播放全部」连续听，歌单、列表和观看页支持将单条或整批作品加入播放队列，播放队列可一键存为本地歌单；歌单与历史页支持关键词筛选。观看页点「听视频」会沿用当前分 P 进度与播放顺序，切回画面时接续进度，音频支持下载到本机离线连播。

在观看页合集标题旁点「追更」后，可在「我的 -> 合集追更」查看每集进度并打开下一集未看内容。客户端启动时会检查新稿，合集目录支持按顺序下载未看音频。

## 安全与工程

- **收紧 CSP 与调试开关。** `apps/desktop/src-tauri/tauri.conf.json` 限定 `script-src 'self'`、`object-src 'none'`、`base-uri 'none'` 和 `frame-ancestors 'none'`，并从 `img-src` 移除明文 `http:`。`BILIMUSIC_FAIL_STREAMS` 故障注入只在 `debug_assertions` 或启用 `fault-injection` feature 时生效。
- **打包 yt-dlp 与 GPL-3.0 许可。** `apps/desktop/src-tauri/tauri.macos.conf.json` 与 `tauri.windows.conf.json` 一并打包 `yt-dlp`、`licenses/GPL-3.0.txt` 和 `licenses/yt-dlp-third-party.txt` (Windows 另附 `yt-dlp-Windows.txt`)，「设置 -> 关于」列出对应声明。
- **数据目录隔离。** 将环境变量 `BILIMUSIC_DATA_DIR` 设为非空路径时，`library.sqlite`、实例锁和音频下载目录 (`<BILIMUSIC_DATA_DIR>/downloads`) 均落在该目录内；未设置时沿用系统应用数据目录和音乐目录。
- **GitHub Actions CI。** `.github/workflows/ci.yml` 在 Ubuntu 跑前端类型检查、构建、单元测试和 `ui:audit`，在 macOS 和 Windows 跑 `cargo check --locked --workspace --all-targets` 和 `cargo test --locked --workspace --lib`。

## 从源码运行

准备 Git、Node.js 22.12 或更新版本和 Rust stable。macOS 需要 Xcode 命令行工具，Windows 需要 Visual Studio Build Tools 的「使用 C++ 的桌面开发」工作负载、Windows SDK 和 WebView2。环境步骤见 [Tauri 开发环境指南](https://v2.tauri.app/start/prerequisites/)。

```sh
git clone https://github.com/TTAWDTT/oh-bilibili.git
cd oh-bilibili
npm ci
```

按平台准备音频下载工具 `yt-dlp`，再启动桌面客户端。

| 平台 | 准备 yt-dlp | 启动 |
| --- | --- | --- |
| macOS | `sh scripts/fetch-yt-dlp.sh` | `npm run dev` |
| Windows x64 | `npm run fetch:yt-dlp:windows` | `npm run dev` |

- `npm run web` 在浏览器用模拟数据预览界面，只需安装 npm 依赖。
- `npm run verify` 运行 `cargo check --locked -p bilimusic`、`cargo test --workspace --locked --quiet`、TypeScript 类型检查、`ui:audit`、`ipc-audit` 和全部离线单元测试 (`npm run test:unit`)。
- `npm run smoke:all` 在无头浏览器运行全部端到端页面冒烟测试，支持传关键词筛选单个套件。
- 线上接口测试使用专用测试账号。将 `BILIMUSIC_LIVE_COOKIES` 指向该账号的 Cookie 文件后运行 [`scripts/live-test.sh`](scripts/live-test.sh)。
- `npm run bundle` 构建本机安装包。Mac 应用位于 `target/release/bundle/macos/`，Windows 安装程序位于 `target/release/bundle/nsis/`。

界面使用 React 和 Tauri，Rust 负责取流、音频解码和播放，SQLite 保存本地数据。[项目架构](docs/ARCHITECTURE.md) · [视频播放设计](docs/ARCH-WATCH.md)

界面的通用图标使用 [Lucide](https://lucide.dev/)。

[mac-download]: https://github.com/TTAWDTT/oh-bilibili/releases/download/v0.1.5/oh-bilibili-0.1.5-macos-arm64.zip
[win-download]: https://github.com/TTAWDTT/oh-bilibili/releases/download/v0.1.5/oh-bilibili-0.1.5-windows-x64-setup.exe
[release]: https://github.com/TTAWDTT/oh-bilibili/releases/tag/v0.1.5
