# Snapshooter

一键导出和恢复当前网站的 **LocalStorage、IndexedDB 与 Cookie**。专为 Web App、网页游戏的数据迁移与备份场景设计。

## 功能

- **一键导出**：把当前站点选中的数据区块打包成一个可读的 `.json` 快照文件。
- **一键恢复**：选择快照文件，以「覆盖」或「合并」方式写回当前站点；默认恢复前自动下载当前数据备份，恢复后自动刷新页面。
- **Cookie 完整还原**：包括 HttpOnly、Secure、SameSite、Domain/Path、会话 Cookie，以及按域名匹配的父域 Cookie。
- **IndexedDB 完整还原**：数据库、对象存储、索引结构以及记录值；支持 Date、RegExp、BigInt、Blob、File、Map、Set、TypedArray/DataView、循环引用与共享引用的对象。

## 安装

要求 Chrome / Edge **116 或更高版本**（侧边栏 API 与 `chrome.scripting`）。

1. `git clone` 该仓库。
2. 打开 `chrome://extensions`。
3. 打开右上角的「开发者模式」。
4. 点击「加载已解压的扩展程序」，选择你clone下来的目录。
5. 在工具栏`扩展程序`菜单中点击「Snapshooter」图标即可使用。

> Edge 使用 `edge://extensions`，步骤相同。

## 使用

### 导出

1. 打开要备份的网站（普通 `http(s)` 页面）。
2. 点击工具栏图标，侧边栏会显示当前站点和各类数据计数。
3. 勾选要打包的区块（默认 LocalStorage、IndexedDB、Cookie）。
4. 点击「导出快照」。文件会保存到浏览器下载目录，命名如
   `snapshooter-example.com-20261202-030405.json`。

> 快照包含登录 Cookie 等敏感信息。请像对待密钥一样保管它，不要随意上传到公共位置。

### 导入

1. 打开要恢复的站点，点击图标打开侧边栏。
2. 切换到「导入」，选择或拖入快照文件。
3. 检查预览中的来源站点、创建时间、区块计数和警告。
4. 选择恢复方式，确认是否备份/刷新。
5. 点击「恢复快照」，在确认对话框中确认。

恢复完成后会显示逐区块的结果，包括写入条数、跳过/失败项、被保留的额外数据库或存储，以及数据库被页面占用时的重试入口。

### 覆盖 vs 合并

| 区块 | 覆盖（默认） | 合并 |
|---|---|---|
| LocalStorage / SessionStorage | 先清空，再写入快照中的键 | 只写入快照中的键，保留其他键 |
| IndexedDB | 对快照中的每个对象存储先 `clear()` 再写记录；结构不兼容的存储会被重建 | 只 `put` 记录；结构不兼容的存储跳过并报告 |
| Cookie | 删除当前站点中快照之外的 Cookie，再写入快照 Cookie | 只写入快照 Cookie，不删除现有 Cookie |
| 快照中不存在的数据库/对象存储 | **保留**，不删除 | **保留** |

「覆盖」不会删除快照中完全不存在的整个数据库或对象存储，避免误删同源上其他应用的数据；这些会被统计在结果中。Cookie 的覆盖是精确到「当前站点可见的 Cookie」。

## 恢复语义细节

- **恢复前备份**：默认开启。恢复前会把当前站点的四个区块导出为
  `pre-restore-<host>-<时间>.json` 并下载。备份失败会中止恢复。可在导入选项里关闭。
- **自动刷新**：默认开启。写入完成后立即刷新目标标签页，让页面重新读取恢复后的数据；如果关闭，可以在结果里手动刷新。
- **IndexedDB 版本**：只会把数据库升级到快照自身的版本，不会升级到更高版本（避免让页面自己的 `indexedDB.open(name, version)` 失败）。
  - 本地数据库版本已经高于快照版本、又缺少所需结构时，会**跳过缺少的结构**并报告，而不是改版本。
  - 数据库正被页面连接占用、无法升级结构时，会标记为「被占用」，可刷新后重试。
- **Cookie 域**：恢复前会校验 Cookie 是否适用于当前站点；域名不匹配、已过期、`SameSite=None` 但非 Secure、分区 Cookie 会被跳过并报告。
- **跨站点导入**：快照来源与当前站点不同时，必须勾选确认。LocalStorage/IndexedDB 会写入当前站点，Cookie 会按域名匹配尽量写入。
- **大小限制**：文件大于 100 MB 会提示较慢，大于 300 MB 直接拒绝导入。超大 IndexedDB 受浏览器内存与消息大小限制，可能导出/导入失败。
- **失败处理**：按区块/数据库/存储逐个报告；单个坏记录会被跳过，不会阻止其他数据写入。备份文件可用于回滚。

## 快照格式

```json
{
  "format": "snapshooter",
  "formatVersion": 1,
  "createdAt": "2026-12-02T03:04:05.678Z",
  "generator": { "name": "snapshooter", "version": "1.0.0" },
  "source": { "url": "https://example.com/app", "origin": "https://example.com", "host": "example.com", "title": "Example App" },
  "data": {
    "localStorage": { "entries": [["key", "value"]] },
    "sessionStorage": { "entries": [] },
    "indexedDB": {
      "databases": [{
        "name": "game-save",
        "version": 3,
        "stores": [{
          "name": "saves",
          "keyPath": "id",
          "autoIncrement": false,
          "indexes": [{ "name": "byDate", "keyPath": "updatedAt", "unique": false, "multiEntry": false }],
          "records": [{ "key": "<encoded>", "value": "<encoded>" }]
        }]
      }]
    },
    "cookies": [{
      "name": "sid", "value": "…", "domain": ".example.com", "path": "/",
      "secure": true, "httpOnly": true, "sameSite": "lax",
      "expirationDate": 1767225600.5, "session": false, "hostOnly": false
    }]
  },
  "meta": { "sections": ["localStorage", "indexedDB", "cookies"], "counts": {}, "warnings": [] }
}
```

- 只写入勾选的区块；`meta.sections` 是权威列表。
- 旧版扩展生成的快照文件仍可直接导入，无需手动修改。
- `source.url` 去掉了 query、hash 和登录信息，避免把令牌写进快照。
- 小快照使用两空格缩进便于查看，大于 1 MB 时输出紧凑 JSON。
- 记录值使用类型标签编码，例如：
  - `{"$type":"Date","$id":1,"$v":"2026-…"}`
  - `{"$type":"Blob","$mime":"image/png","$v":"<base64>"}`
  - `{"$type":"Map","$id":2,"$v":[[…,…]]}`
  - `{"$type":"Ref","$id":2}` 表示循环/共享引用。
- 无法恢复的值（例如 `CryptoKey`）编码为 `Unsupported`，导入时跳过并计入警告。
- 手工编辑快照时，未加标签的普通 JSON 会按普通数据解码；但对象中不能使用会与标签冲突的 `$type` 字段。

## 权限说明

| 权限 | 用途 |
|---|---|
| `scripting` | 在目标页面内运行数据读取/写入脚本（页面自己的 origin） |
| `cookies` | 读取和恢复 Cookie，包括 HttpOnly |
| `downloads` | 保存快照和恢复前备份 |
| `storage` | 仅保存界面偏好（勾选项、恢复模式等） |
| `sidePanel` | 侧边栏界面 |
| `<all_urls>` | 扩展必须能在用户打开的任何网站上工作 |

## 限制

- **受限页面**：`chrome://`、`edge://`、Chrome 应用商店、PDF 查看器等页面不允许扩展注入，无法操作。
- **file:// 页面**：需要在扩展详情页开启「允许访问文件网址」；Cookie 对本地文件没有意义。
- **分区 Cookie（Partitioned / CHIPS）**：当前版本不包含；默认 Cookie API 只处理未分区 Cookie。
- **无法序列化的值**：`CryptoKey`、`SharedArrayBuffer`、函数、Symbol 等会跳过并报告。
- **Service Worker / CacheStorage**：不包含离线缓存。对依赖 CacheStorage 的离线 Web App/游戏，恢复后可能需要联网重新加载资源。
- **跨域 iframe**：只处理顶层页面；同源 iframe 共享存储，不受影响。
- **极端大快照**：IndexedDB 的 `getAll()` 需要把数据读入内存；超大数据库可能很慢或失败。
- **数据库结构升级被占用**：页面正打开数据库且不允许升级时，需要刷新或关闭占用页后重试。
- **加密**：快照没有加密；请自行使用安全的存储位置。
- **不回滚**：覆盖操作没有事务级回滚；恢复前备份是主要的安全网。

## 开发与测试

无构建步骤、无运行时依赖。

```bash
# 单元测试 + 静态检查（Node 20+）
npm test

# 端到端冒烟测试（需要本机安装 Chrome）
npm run test:e2e

# 使用有界面的 Chrome（调试 E2E）
$env:E2E_HEADED = "1"; npm run test:e2e
```

- `npm test` 覆盖编解码、快照校验、Cookie 计划、文件名和 manifest/静态规则。
- `npm run test:e2e` 使用 Chrome DevTools Protocol 启动临时浏览器配置，加载未打包扩展，在
  `test/fixture/` 上跑通「导出 → 清空 → 覆盖导入 → 类型断言 → 合并导入 → 已有数据库覆盖导入」闭环，并生成 `docs/panel-*.png` 截图。
- Chrome 137+ 默认忽略 `--load-extension`，测试脚本改用 CDP 的 `Extensions.loadUnpacked`（需要
  `--enable-unsafe-extension-debugging`）。
- 手工验证：在仓库根目录运行
  `python -m http.server 8777`，打开 `http://127.0.0.1:8777/test/fixture/`，点击「重新写入测试数据」，再按上面的使用流程操作。

### 目录

```
manifest.json              扩展清单
background/service-worker.js 打开侧边栏
sidepanel/                 侧边栏 UI（HTML/CSS/ES Modules）
inject/codec.js            类型安全的序列化/反序列化
inject/agent.js            页面内读取/写入与消息协议
lib/                       面板侧的可测试纯函数与协议封装
test/                      单元测试、静态检查、fixture、E2E
tools/make-icons.py        重新生成图标（Pillow）
tools/pack.ps1             生成 Chrome Web Store ZIP
docs/                      README 截图
```

### 重新生成图标

```powershell
& "C:\path\to\python.exe" tools\make-icons.py
```

需要 Pillow。脚本用 4× 超采样生成 16/32/48/128 px 图标。

### 打包

```powershell
powershell -ExecutionPolicy Bypass -File tools\pack.ps1
```

输出 `dist/snapshooter-1.0.0.zip`，只包含扩展运行所需的文件。若要验证打包结果，解压该 ZIP，然后在 `chrome://extensions` 里用「加载已解压的扩展程序」选择解压目录。

## 常见问题

**点击图标没有反应？**
确认扩展已启用，且 Chrome 版本 ≥ 116；点击工具栏上的扩展图标会打开侧边栏。若刚安装，先固定图标。

**提示“无法访问当前页面”？**
当前标签页可能是 `chrome://`、应用商店、PDF 查看器或未授权的 `file://` 页面。切换到普通网页。

**恢复后页面数据没变？**
页面在内存里可能仍持有旧状态。开启「恢复后刷新页面」或手动刷新；某些应用在卸载时会写回自己的状态，建议在页面空闲时恢复。

**数据库显示“被占用”？**
页面正打开该 IndexedDB 且不允许升级。打开结果里的「刷新页面后重试」，或关闭占用它的标签页后重试。

**Cookie 没恢复全？**
检查结果中的 Cookie 失败明细：常见原因是 Cookie 域与当前站点不匹配、已过期、`SameSite=None` 非 Secure，或属于分区 Cookie（暂不支持）。

**快照能手工改吗？**
可以，但需要理解类型标签格式；没加标签的普通 JSON 会按普通值处理。改坏的值会被跳过而不是中断整个恢复。

---

Snapshooter is licensed under the MIT License.
(c) 2026 ChakerAt.