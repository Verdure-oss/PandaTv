# Panda DRPY 源编写指南

**每个站点写成一个 UTF-8 编码的 `.js` 文件，直接导入 Panda。** 文件上限 2 MiB。脚本需在同一文件中定义 `var rule = { ... }` 和用到的辅助函数。

| 你手头的内容 | 从这里开始 |
| --- | --- |
| 已写好的脚本或远程 JS 直链 | [导入与验证](#导入与验证) |
| 想看选集如何传给 `lazy` | [厂长资源](../resources/drpy/changzhang.js) 传播放页 URL，[爱看](../resources/drpy/ikanpp.js) 传编码后的多字段数据 |
| 搜索结果是 HTML 页面 | [html.js](../resources/drpy/templates/html.js) 按 CSS 选择器提取影片和选集 |
| 搜索接口返回 JSON | [api.js](../resources/drpy/templates/api.js) 按字段路径取值，按接口组织选集 |

两个模板都使用示例域名。复制其中一个为 `my-site.js`，根据目标站点修改 `host`、请求路径和字段。Panda 各端共用下文列出的 DRPY 规则子集。依赖模板继承、预处理指令或第三方插件的规则需要先改写。

## 写通搜索、详情和播放

用同一部作品的两集验证整条链路。

| 阶段 | 输入 | 应得到的结果 |
| --- | --- | --- |
| `搜索` | `searchUrl` 中的 `**` 和 `fypage` | 每项至少有 `vod_id`、`vod_name`。补充 `vod_year` 和 `type_name` 有助于区分同名作品 |
| `二级` | `ctx.id` 为上一步的 `vod_id` | 影片名、线路名 `vod_play_from`、各线路选集 `vod_play_url` |
| `lazy` | `input` 是当前集第一个 `$` 后的字符串，`ctx.flag` 是对应线路名 | 当前集的媒体 URL、格式和必要的请求头 |

### 搜索

列表选择器按 `列表;名称;图片;状态;链接或ID;年份;类型` 排列。最后两段可省略，中间的空字段保留分号。`搜索: '*'` 复用 `一级` 的解析方式，地址仍取 `searchUrl`。

```js
// HTML 模板。每个 .card 对应一部影片，详情链接会补全为绝对地址。
一级: '.card;h2&&Text;img&&src;.status&&Text;a&&href'

// API 模板。items 必须是数组，嵌套字段可写成 data.items。
一级: 'json:items;title;poster;status;id;year;kind'
```

例如，API 模板从以下响应取出 `film-1`，再请求 `/api/detail/film-1`。

```json
{
  "items": [
    { "id": "film-1", "title": "模板影片", "year": "2023", "kind": "电视剧" }
  ]
}
```

### 详情和选集

HTML 模板用 `tabs` 找线路名，用 `lists: '.playlist:eq(#id)&&a'` 找各线路下的选集。`#id` 从 0 开始，`&&` 表示在上一步选中的节点内继续查找。`list_text` 取集名，`list_url` 取选集入口。

API 模板将以下响应转成一条线路、两集视频。

```json
{
  "title": "模板影片", "year": "2023", "kind": "电视剧",
  "lines": [{
    "name": "高清",
    "episodes": [{ "name": "第1集", "id": "ep-1" }, { "name": "第2集", "id": "ep-2" }]
  }]
}
```

```text
vod_play_from = 高清
vod_play_url  = 第1集$ep-1#第2集$ep-2
```

`$` 分隔集名和入口，`#` 分隔选集，`$$$` 分隔线路。多线路时两个字段按相同顺序拼接。清理名称中的 `$` 和 `#`，对含分隔符的 ID 先编码，到 `lazy` 再解码。

### 选集如何传给 lazy

**`二级` 写在集名和 `$` 后面的字符串，就是 `lazy(input, ctx)` 收到的 `input`。** 用户选中上例的第 2 集时，Panda 从 `vod_play_url` 取出 `第2集$ep-2`。此时 `input`、`ctx.id` 和 `ctx.url` 都是 `'ep-2'`，`ctx.flag` 是 `vod_play_from` 中对应的 `'高清'`。需要在播放时使用影片 ID 的规则，可以把它一起写入选集入口。

#### 传播放页 URL

厂长资源从 `.paly_list_btn a` 读取每集链接，补全为绝对地址。[厂长资源源码](../resources/drpy/changzhang.js)

```js
// 二级里，link 是当前集的 <a> 节点
var url = ctx.absolute(pdfh(link, 'a&&href'));
episodes.push('第2集$' + url);
// 返回 vod_play_from: '厂长资源', vod_play_url: episodes.join('#')

// lazy(input, ctx) 里，input 就是上面的 url，ctx.flag 是 '厂长资源'
var html = await ctx.request(input, { headers: { Referer: ctx.host + '/' } });
```

样本从播放页的 iframe 中取媒体地址，遇到无后缀地址时读取页面声明的播放类型。[参考规则](https://github.com/zsandian77/tvbox/blob/master/js/%E5%8E%82%E9%95%BF%E8%B5%84%E6%BA%90.js)

#### 传多个字段

爱看在 `二级` 中为每集创建对象，序列化后整体编码，避免地址中的分隔符破坏选集结构。[爱看源码](../resources/drpy/ikanpp.js)

```js
// 二级里，canonical 是这部作品的详情页 URL
var entry = { path: episode.url, line: line.sourceId, referer: canonical };
var encoded = encodeURIComponent(JSON.stringify(entry));
entries.push(ikanLabel(episode.name) + '$' + encoded);
// 这一条线路的 vod_play_url 取 entries.join('#')

// lazy(input, ctx) 里，input 就是 encoded
var entry = JSON.parse(decodeURIComponent(input));
```

| 字段 | 爱看脚本写入的值 |
| --- | --- |
| `entry.path` | `episode.url`，当前集的播放接口路径 |
| `entry.line` | `line.sourceId`，站点的线路 ID，如 `official:s`。对应的 `ctx.flag` 是线路显示名，如 `4K极速` |
| `entry.referer` | `canonical`，发请求时用作 `Referer` 的详情页地址 |

这三个字段都由爱看脚本定义。写其他站点时，按需选择字段。直接传 URL 或普通 ID 时可直接使用 `input`。只有写入时做过编码的入口才需要对应解码。

### 播放

选集保存稳定的 ID 或解析入口。用户点第 2 集时，API 模板请求 `/api/resolve?id=ep-2`，读取当前有效的播放地址。

```json
{ "url": "https://media.example.org/watch/ep-2", "type": "mp4", "headers": {} }
```

`lazy` 将响应映射为播放器需要的字段。

```js
return { parse: 0, url: media.url, type: media.type, header: media.headers || {} };
```

- `parse: 0` 表示直连媒体。类型用 `mp4` 或 `hls`。无后缀的 MP4 地址要明确写 `type: 'mp4'`。
- 选集入口本身就是媒体 URL 时，可直接返回 `{ parse: 0, url: input }`。`parse: 1` 表示还需进一步解析。

## 导入与验证

保存为 `my-site.js` 后，可用 `node --check my-site.js` 检查语法。远程托管时，使用浏览器打开后能直接看到脚本文本的地址，例如 GitHub 的 Raw 链接。

- **桌面、手机和平板** 打开「设置 → 线路 → 管理 → 添加」，如有类型选项，选择「DRPY 线路」。点「上传 JS 文件」选择脚本，或填写远程 JS 地址。桌面端也可直接粘贴脚本。
- **Android TV** 打开「设置 → 线路与直播」，用同一局域网的手机扫码，在管理页点「上传 JS 文件」，选择文件或粘贴脚本。保存后在列表中启用线路。

确认分组和站点已启用。打开测试作品，在播放器的「线路」菜单手动选中新站点，检查集数、首帧、拖动进度和换集。切回「自动选择」可恢复默认选线。

| 现象 | 优先检查 |
| --- | --- |
| 导入失败 | 检查文件扩展名、编码和 `rule` 声明，确认远程地址直接返回 JS，所有依赖都在脚本内 |
| 搜不到目标影片 | 检查搜索词编码、列表路径、标题与 ID。`json:` 路径应指向数组 |
| 有影片但缺集或串线 | 对照每条线路的选集顺序，检查 `#id`、分隔符和空线路 |
| 能选集但播放失败 | 确认 `lazy` 返回当前集的媒体地址、`type` 和 `header`。在响应中排查过期地址或 HTML 错误页 |

桌面和移动端按分组名更新本地配置，按地址更新远程配置。远程更新失败时保留上次可用版本。只导入可信脚本，配置文件中应避免写入账号、Cookie 和临时凭据。

## 规则速查

| 字段或方法 | 用法 |
| --- | --- |
| `title`、`host`、`headers` | 站点名、HTTP(S) 根地址、默认请求头。`ext.host` 可覆盖 `host` |
| `homeUrl`、`url`、`searchUrl`、`detailUrl` | 推荐、分类、搜索、详情地址。`fyclass`、`fypage`、`**`、`fyid` 分别代表分类 ID、页码、搜索词、影片 ID。`分页地址[首页地址]` 为第一页指定单独路径 |
| `class_name`、`class_url` | 用 `&` 分隔的分类名称和 ID，顺序一一对应 |
| `推荐`、`一级`、`搜索` | 列表选择器或异步函数。函数返回影片数组或 `{ list, page, pagecount }` |
| `二级`、`lazy` | 详情可用选择器对象、函数或 `'*'`。播放解析用函数返回媒体信息 |
| `init(ext, ctx)` | 可选的异步初始化入口 |
| `async function(input, ctx)` | 除 `init` 外的函数签名。`ctx` 提供 `host`、`url`、`page`、`category`、`keyword`、`id`、`flag`、`ext`、`headers` |
| `ctx.fetch`、`ctx.request`、`ctx.json` | 依次返回 `{ code, content, headers, url }`、文本、解析后的 JSON。非 2xx 响应抛错 |
| `pdfa`、`pdfh`、`pd`、`ctx.absolute` | 取节点数组、取文本或属性、取绝对链接、补全相对地址 |
| `js:` 片段 | 列表写 `VODS` 或调用 `setResult`，详情写 `VOD`，播放结果赋给 `input` |

## 维护内置线路

客户端会将脚本存入单站配置的 `ext.script`，通过 `assets://panda/drpy.js` 运行。旧版保存的 JSON 配置可继续使用。仓库保留两份单站 JSON 供旧版使用。

内置「爱看（官方）」的规则见 [ikanpp.js](../resources/drpy/ikanpp.js)。修改 `scriptFile` 对应的源码，在 [official-routes.json](../resources/drpy/official-routes.json) 中递增 `version`，保留 `key` 和 `groupId`。「厂长资源」是按需导入的独立样本，修改 [changzhang.js](../resources/drpy/changzhang.js) 后用同一命令生成单站 JSON。在仓库根目录运行以下命令。

```sh
npm run export:drpy
node scripts/export-drpy-routes.mjs --check
npx vitest run tests/drpy-routes.test.ts tests/drpy-spiders.test.ts tests/official-drpy-routes.test.ts
```
