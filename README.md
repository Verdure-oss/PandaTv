<div align="center">

<img src="resources/app-icon.png" width="96" height="96" alt="Panda 应用图标" />

# Panda

**开源跨平台影音播放器**

桌面、手机、平板和电视。多线路播放、实时弹幕与本地观看记录。

[![Release](https://img.shields.io/github/v/release/7788dev/PandaTv?style=flat-square&color=2ea44f&label=Release)](https://github.com/7788dev/PandaTv/releases/latest)
[![License](https://img.shields.io/github/license/7788dev/PandaTv?style=flat-square&color=blue&label=License)](LICENSE)
[![Platforms](https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android%20%7C%20iOS%20%26%20iPadOS%20%7C%20Android%20TV-1f6feb?style=flat-square)](#下载与安装)
[![CI](https://img.shields.io/github/actions/workflow/status/7788dev/PandaTv/ci.yml?style=flat-square&label=CI)](https://github.com/7788dev/PandaTv/actions/workflows/ci.yml)

[**下载最新版**](https://github.com/7788dev/PandaTv/releases/latest)　·　[安装说明](#下载与安装)　·　[线路管理](#线路管理)　·　[界面预览](#界面预览)　·　[开发文档](docs/README.md)　·　[问题反馈](https://github.com/7788dev/PandaTv/issues/new/choose)

</div>

![Panda 桌面端首页：顶部导航与全宽轮播剧照，下方展示横向浏览的内容推荐栏](docs/screenshots/windows-home-6e8fb8a233.webp)

## 下载与安装

在 [Releases → Assets](https://github.com/7788dev/PandaTv/releases/latest) 中按设备选择安装包。各平台[独立编号](versions.json)，不必与发布标签相同。

| 设备 | 安装包 | 安装方式 |
| --- | --- | --- |
| Windows · x64 | `Panda-<版本>-Setup.exe` | 运行安装向导 |
| macOS · Apple Silicon | `Panda-<版本>-mac-arm64.dmg` | 打开 DMG，拖入「应用程序」 |
| macOS · Intel | `Panda-<版本>-mac-x64.dmg` | 同上 |
| Linux · x64 | `Panda-<版本>-linux-x86_64.AppImage` | 用 `chmod +x` 授予执行权限后运行 |
| Debian / Ubuntu · x64 | `Panda-<版本>-linux-amd64.deb` | 使用包管理器或 `sudo apt install ./文件名.deb` |
| Android 手机、平板 · 7.0+ | `Panda-Android-<版本>.apk` | 直接安装，自动适配横竖屏 |
| iPhone、iPad · 15.0+ | `Panda-iOS-<版本>-unsigned.ipa` | 通用未签名包，需自签或使用 AltStore、SideStore 等侧载 |
| Android TV、机顶盒 · 5.1+ | `Panda-TV-<版本>.apk` | 用电视文件管理器或 `adb install` 安装 |

<details>
<summary><strong>安装校验、macOS 首次启动与更新</strong></summary>

- **校验**：对照发布页的 `SHA256SUMS.txt` 核对安装包的 SHA-256。macOS 包使用 ad-hoc 签名，未经公证。确认来源和校验值后，若首次启动被拦截，请在「系统设置 → 隐私与安全性」中允许打开 Panda。
- **更新**：打开「设置 → 关于 → 检查更新」。Windows 支持覆盖安装，Linux AppImage 可原地替换重启；DEB、DMG 与 Android TV 通过系统安装，手机和平板可跳转到发布页。
- **开发预览**：[CI 构建记录](https://github.com/7788dev/PandaTv/actions/workflows/ci.yml) 的 Artifacts 提供测试包。未签名的 APK 不能直接安装。

</details>

## 核心特性

| | 使用方式 |
| --- | --- |
| **播放与选集** | 自动探测线路，播放失败时换源。支持手动选线、切换画质、过滤 HLS 广告切片和跳过片头片尾。选集区显示可用集数和更新状态。 |
| **弹幕** | 桌面、手机和平板支持原色、全彩、纯白，可调整字号、透明度、区域和速度，切换来源或设置屏蔽词。电视弹幕位于画面上方四分之一区域，支持遥控调节字号。 |
| **触控** | 手机和平板轻点切换控制栏，双击暂停或继续。全屏时横滑预览进度，松手跳转；长按临时 2 倍速。 |
| **投屏** | Android 使用 DLNA，iPhone 和 iPad 使用 AirPlay。连接后可在手机或平板上控制播放和进度。 |
| **电视直播** | 可导入直播源、查看节目单。换台后画面比例异常时，打开「设置 → 显示与声音 → 直播渲染方式」，选择 TextureView。 |
| **本地记录** | 收藏、观看进度、搜索记录和偏好设置保存在本机，无需注册 Panda 账号。 |

## 线路管理

首次播放默认先试内置 DRPY 线路「爱看」，电视端按设置的顺序尝试。自动模式会在本次使用期间记住同一部剧实际播出画面的线路，切集时优先沿用。播放中断时会先在原线路自动重连，缺集或重连失败时再尝试其他已启用线路。手动选线后可切回「自动」。

### 添加 DRPY 线路

1. **桌面、手机、平板** 打开「设置 → 线路 → 管理 → 添加」，如有类型选项，选择「DRPY 线路」。上传一个 `.js` 文件，或填写直接返回脚本的 HTTPS 地址。桌面端也可粘贴脚本。
2. **Android TV** 打开「设置 → 线路与直播」，用同一局域网的手机扫码，在手机管理页点「上传 JS 文件」，选择文件或粘贴脚本，保存后启用。
3. 确认线路已启用，打开一部影片并手动选中新线路，检查能否播放和切集。

> [!NOTE]
> 配置含可执行脚本。导入前请检查脚本访问的域名，不要使用来源不明或包含个人凭证的文件。

[编写指南](docs/drpy-source-guide.md) · [HTML 模板](resources/drpy/templates/html.js) · [API 模板](resources/drpy/templates/api.js)

<details>
<summary><strong>Android 专属：TVBox、扫码管理与网盘权限</strong></summary>

桌面、iPhone 和 iPad 支持内置线路与自定义 DRPY 脚本。Android 手机、平板和电视另支持 TVBox 单仓、多仓、Base64 和十六进制加密配置，兼容 XML / JSON 采集接口、HTTP Spider、JavaScript Spider 和 Android JAR 插件。

- **电视管理**：在「线路与直播」中启停线路或调整首选。在可信局域网内扫码配对后，手机可以管理线路、直播源或推送搜索词。电视应用运行时可再次访问电视显示的管理地址，端口为 `9979`。
- **插件授权**：在「TVBox 插件」或「插件授权」中核对来源和 SHA-256。JAR 在独立进程中执行，但共用应用权限。只授权可信插件，访问已登录网盘需要单独授权。
- **网盘登录**：电视支持网盘 App 扫码和局域网手机推送。请勿在不受信任的网络中推送凭证或分享配对链接。

[TVBox 历史兼容性报告](docs/reports/2026-12-10-tvbox-compatibility.md)

</details>

## 界面预览

点击截图查看原图。桌面截图来自 Windows，电视截图来自 Android 模拟器。手机和平板使用移动端构建，分别以 390 × 844 和 1180 × 820 的逻辑尺寸截图，播放画面为本地测试片段。

### 桌面 · Windows / macOS / Linux

按 <kbd>Ctrl</kbd> + <kbd>K</kbd> 打开全局搜索，macOS 使用 <kbd>⌘</kbd> + <kbd>K</kbd>。可按片名、全拼或拼音首字母查找作品。

| 全局搜索与作品匹配 | 作品详情与分集选择 |
| :---: | :---: |
| [![桌面端搜索结果页，突出展示匹配作品与相关结果](docs/screenshots/windows-search-5504482821.webp)](docs/screenshots/windows-search-5504482821.webp) | [![桌面端详情页展示海报、简介、分集选择与演职人员](docs/screenshots/windows-detail-19259fc034.webp)](docs/screenshots/windows-detail-19259fc034.webp) |

| 多彩实时弹幕与屏蔽词设置 | 播放偏好与应用内远程更新 |
| :---: | :---: |
| [![桌面端播放器：画面上方展示多彩滚动弹幕，右下角展开弹幕设置面板，支持色彩模式、屏蔽词过滤与多源切换](docs/screenshots/windows-danmu-bc744935cf.webp)](docs/screenshots/windows-danmu-bc744935cf.webp) | [![桌面端设置页：提供自动跳过片头片尾、默认开启弹幕及应用内检查更新入口](docs/screenshots/windows-settings-e84529fd9c.webp)](docs/screenshots/windows-settings-e84529fd9c.webp) |

### 手机 · iPhone / Android

顶部搜索支持全拼和首字母。左右滑动选集条，点「全部选集」可按区间浏览长剧或直接输入集数。

| 首页推荐与底部导航 | 频道筛选与 3 列海报网格 | 竖屏播放与横滑选集 |
| :---: | :---: | :---: |
| [![手机端首页展示顶部搜索、频道标签、推荐轮播与底部导航](docs/screenshots/mobile-home-5b7a5bc120.webp)](docs/screenshots/mobile-home-5b7a5bc120.webp) | [![手机端频道页展示类型、地区、年份筛选与 3 列海报网格](docs/screenshots/mobile-channel-374c0db94b.webp)](docs/screenshots/mobile-channel-374c0db94b.webp) | [![手机端竖屏播放页在播放器下方展示影片简介、收藏入口和横向选集条](docs/screenshots/mobile-detail-179721a503.webp)](docs/screenshots/mobile-detail-179721a503.webp) |

### 平板 · iPad / Android

横屏首页并排展示推荐和榜单。播放时左侧保留画面，右侧可独立浏览选集、简介和演职员。

| 横屏首页 | 横屏播放与选集 |
| :---: | :---: |
| [![平板横屏首页展示侧边导航、顶部搜索、推荐轮播与右侧榜单](docs/screenshots/tablet-home-30559b102a.webp)](docs/screenshots/tablet-home-30559b102a.webp) | [![平板横屏播放页左侧播放视频，右侧展示简介、选集和演职员](docs/screenshots/tablet-detail-c68f624b3d.webp)](docs/screenshots/tablet-detail-c68f624b3d.webp) |

### Android TV

用遥控器输入 `LBXX` 或 `labixiaoxin` 都能查找《蜡笔小新》。左右切换频道，按确定键多选类型、地区和年份，按返回键收起筛选。开屏按确定键可跳过动画，启动音效可在「设置 → 显示与声音」关闭。

| 高清剧照与首页推荐 | 频道菜单 |
| :---: | :---: |
| [![电视首页展示高清轮播图、播放入口和热播剧集](docs/screenshots/tv-home-032e95b1f1.webp)](docs/screenshots/tv-home-032e95b1f1.webp) | [![频道菜单展示五个影视分类和当前焦点的剧照](docs/screenshots/tv-menu-c88b4e9138.webp)](docs/screenshots/tv-menu-c88b4e9138.webp) |

| 类型、地区和年份多选 | 筛选结果与排序 |
| :---: | :---: |
| [![电影筛选同时选择了两种类型、两个地区和两个年份](docs/screenshots/tv-filter-f259d072b2.webp)](docs/screenshots/tv-filter-f259d072b2.webp) | [![收起面板后显示筛选条件、排序和影片海报](docs/screenshots/tv-movies-0d566e2041.webp)](docs/screenshots/tv-movies-0d566e2041.webp) |

| 大屏播放控制栏 | 自定义线路与局域网扫码推送 |
| :---: | :---: |
| [![电视播放器展示进度、选集、线路、倍速与片头片尾设置](docs/screenshots/tv-player-0e282419dd.webp)](docs/screenshots/tv-player-0e282419dd.webp) | [![电视端线路与直播管理页，配对信息已遮盖](docs/screenshots/tv-routes-b38a2faaf5.webp)](docs/screenshots/tv-routes-b38a2faaf5.webp) |

## 从源码构建

使用 **Node.js 24** 和 **npm**。在仓库根目录安装依赖，再按目标平台展开构建步骤。

```bash
npm ci
npm run typecheck
npm test
npm run check:rules
```

<details>
<summary><strong>桌面 · Windows / macOS / Linux</strong></summary>

```bash
npm run dev
npm run build
```

按平台打包安装包（不触发远端发布）：

```bash
npm run dist:win -- --publish never    # Windows x64 (.exe)
npm run dist:mac -- --publish never    # macOS arm64 + x64 (.dmg)
npm run dist:linux -- --publish never  # Linux x64 (.AppImage + .deb)
```

</details>

<details>
<summary><strong>Android 手机与平板 · API 24+</strong></summary>

环境要求：**Node.js 24**、**JDK 21**、**Android SDK Platform 37** 与 **Build Tools 37.0.0**。

```powershell
# 1. 构建共享移动端前端包（生成输入摘要和完整资产清单）
npm run build:mobile

# 2. Gradle 自动校验并同步当前 Web 包，再运行原生检查和 APK 构建
cd android
./gradlew.bat testDebugUnitTest lintRelease assembleRelease

# 3. 返回仓库根目录，核对 APK 中的全部 Web 资产
cd ..
node scripts/mobile-bundle.mjs verify-apk android/app/build/outputs/apk/release/app-release-unsigned.apk
```

</details>

<details>
<summary><strong>iPhone 与 iPad · iOS / iPadOS 15.0+</strong></summary>

环境要求：**macOS**、**Xcode 16+**、**XcodeGen** 与 **Node.js 24**。

```bash
# 1. 构建共享移动端前端包并复制到 iOS 资源目录
npm run build:mobile
npm run sync:mobile:ios

# 2. 生成 Xcode 工程并打包未签名通用 arm64 IPA
xcodegen generate --spec ios/project.yml
bash ios/ci/package.sh release/ios
```

</details>

<details>
<summary><strong>Android TV · API 22+</strong></summary>

环境要求：**Node.js 24**、**JDK 21**、**Android SDK Platform 37** 与 **Build Tools 37.0.0**。

```powershell
npm run build:tvbox
cd tv
./gradlew.bat testDebugUnitTest lintRelease assembleDebug
```

生成的调试包位于 `tv/app/build/outputs/apk/debug/app-debug.apk`。

</details>

<details>
<summary><strong>项目结构与验证</strong></summary>

| 模块 | 目录与验证方式 |
| :--- | :--- |
| **共享界面与弹幕** | [React 界面与响应式样式](src/renderer/)，桌面端经由 [Preload 桥接](src/preload/index.ts) 通信，移动端与平板端经由 [移动端运行时](src/mobile/) 与本地代理通信。桌面使用 Canvas 2D，手机与平板使用 danmu.js。 |
| **共享数据与播放核心** | [主进程与跨端共享服务](src/main/) 与 [共享纯逻辑](src/shared/) 负责片库规范化、弹幕聚合、用户状态、片源探测与 HLS 广告过滤。使用 `npm test` 与 `npm run check:rules` 验证。 |
| **Android 手机 / 平板壳** | [Kotlin 轻量 WebView + 本地代理外壳](android/app/src/main/java/app/panda/mobile/)，承载 `npm run build:mobile` 产物，提供防盗链代理、Brotli 弹幕解压、安全区注入与全屏控制。 |
| **iPhone & iPad 通用壳** | [Swift 轻量 WKWebView + NWListener 本地代理外壳](ios/App/)，承载 `npm run build:mobile` 产物，支持 iOS / iPadOS 15.0+（`UIDeviceFamily = [1, 2]`），包含 `PandaTests` 单元测试。 |
| **Android TV 客户端** | [Kotlin 原生客户端](tv/app/src/main/java/app/panda/tv/) 基于原生 Views、Leanback、Media3 与 TVBox 运行时，弹幕采用 [DanmakuFlameMaster](https://github.com/bilibili/DanmakuFlameMaster)。在 `tv/` 目录运行 `./gradlew.bat testDebugUnitTest lintRelease assembleRelease`。 |
| **跨端共享规则** | 修改 [规则校准参数](resources/rule-calibration.json) 或 [共享规则](src/shared/rules/) 后，需执行 `node scripts/export-tv-vectors.mjs` 同步测试向量并运行两端测试。 |

</details>

[文档索引](docs/README.md) · [播放校准](docs/playback-calibration.md) · [构建、签名与发布](docs/ci-release.md)

## 免责声明

- Panda 是开源播放器框架，提供界面、播放调度、弹幕和本地记录功能。项目及作者不运营视频服务器，不托管、上传或分发影视内容。
- 默认第三方片源仅用于测试播放器的可用性与兼容性。第三方数据、搜索、弹幕和播放服务由各自提供方运营，与本项目及作者无隶属、合作或利益关系。作者不保证其可用性、稳定性或无广告，不对第三方内容、跳转及相关损失负责。
- 请遵守适用法律、版权及第三方使用条款。不要点击片源中的可疑广告、扫码付款或填写个人信息。权利人可通过 [GitHub Issues](https://github.com/7788dev/PandaTv/issues) 反馈权益问题。

## 开源协议

原创代码采用 [MIT 许可证](LICENSE)。第三方依赖与复用代码的许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## Star History

<a href="https://www.star-history.com/?repos=7788dev%2Fpandatv&type=timeline&legend=bottom-right">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=7788dev/pandatv&type=timeline&theme=dark&legend=bottom-right" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=7788dev/pandatv&type=timeline&legend=bottom-right" />
    <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=7788dev/pandatv&type=timeline&legend=bottom-right" />
  </picture>
</a>

<p align="center"><sub>友情链接 · <a href="https://linux.do/">LINUX DO</a></sub></p>
