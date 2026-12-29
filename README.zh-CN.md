<h1 align="center">DSH Archive Manager（会话彻底删除）</h1>
<p align="center"><img src="docs/assets/banner-archive-manager.svg" alt="DSH Archive Manager banner" width="100%"/></p>

<p align="center">
  <a href="./README.md">English</a>
  &nbsp;·&nbsp;
  <strong>简体中文</strong>
</p>

**DSH Archive Manager** 为 DeepSeek Harness（DSH）Web GUI 增加**彻底删除会话**能力：已存储的转录、workspace 记账、归档/置顶标记、投影缓存行、派生的子代理会话与 spill 数据一并清除，侧边栏实时更新。

归档能力由框架自身提供——`WorkspaceRegistry.archiveSession` / `unarchiveSession`、归档筛选（隐藏 / 显示 / 仅归档）、归档行样式、置顶、会话活动门禁。因此本插件**不再 fork 或替换任何浏览器表面**：官方 `ui-workspace` 行保持组合中的原位，插件只向官方侧边栏贡献一个行菜单动作及其确认对话框。

- Host 半区（内部 `dsh-archive-manager-workspace` / `dsh-archive-manager-projcache`）：`WorkspaceRegistry` 与 `SessionProjectionCache` 子类，新增 `deleteSession` 与 `delete(id)` / `whenIdle()`，以 Typert Remote 端点暴露。
- Client 半区（内部 `dsh-archive-manager-client`）：小型浏览器 bundle，向 `contextMenus` 贡献一条结构化动作（危险样式「删除会话」，渲染在归档之下），配有 keyed 垃圾桶图标与 `删除会话` 命令，另有 frame 级 `shell.overlay` 确认对话框，内置简体中文与英文。

插件以**单个 npm 包**（`@gamegeek-saikel/dsh-archive-manager`）交付，三个实现作为包内子模块。根 `cordis.patch.yml` 只替换它需要扩展的两个 host 行并插入自己的行。**官方包文件零改动。**

---

## 安装

### 已发布包（推荐）

```bash
npx @deepseek-ai/dsh plugin --profile web add @gamegeek-saikel/dsh-archive-manager
```

上面装的是 npm 的 `latest` 标签。本插件与 DSH 使用同样的三条 npm 通道（`latest`、`next`、`alpha`）。本发布线同时支持 DSH 0.4.0-rc.2 与 0.4.1-alpha.1，因此任一通道都能装入这两条运行时；请按发布节奏选择通道：

| npm dist-tag | 对应 | 安装命令 |
| --- | --- | --- |
| `latest` | 当前 DSH 发布线 | `dsh plugin --profile web add @gamegeek-saikel/dsh-archive-manager` |
| `next` | 下一条 DSH 发布线 | `dsh plugin --profile web add @gamegeek-saikel/dsh-archive-manager@next` |
| `alpha` | alpha 构建 | `dsh plugin --profile web add @gamegeek-saikel/dsh-archive-manager@alpha` |

用 `npm dist-tag ls @deepseek-ai/dsh` 可查看各条通道对应哪个 DSH 版本，用 `npm view @gamegeek-saikel/dsh-archive-manager dist-tags` 查看各条通道对应哪个插件版本。DSH 运行时会拒绝加载对等依赖不匹配的 bundle，因此选错通道会直接安装失败，而不会把插件装成半可用的状态。

然后启动 DSH Web：

```bash
npx @deepseek-ai/dsh web
```

> 如果已全局安装 DSH CLI，也可以用 `dsh` 代替 `npx @deepseek-ai/dsh`。

通过 DSH CLI 安装单个 npm 包，它会应用包内根 `cordis.patch.yml`（禁用官方 `workspace`、`session-projection-cache` 两行；插入 `workspace-archive-manager`、`session-projection-cache-archive-manager`、`ui-workspace-archive-manager`）。官方 `ui-workspace` 行保持启用。

插件在 `engines.dsh` 中声明 `^0.4.0-rc.2 || ^0.4.1-alpha.1`，兼容性只由它决定：运行时不满足时 harness 会拒绝加载该 bundle。它的 `@deepseek-ai/dsh*` 对等依赖标明同样的两条发布线。

## 概述

DSH 0.4.x 的 `WorkspaceRegistry` 已为支持删除的后端提供永久删除，但官方 Web UI 仍没有删除入口，且官方删除不会清理投影缓存与会话级 spill 数据。live 会话必须先 flush 再 detach（否则浏览器会留着一个指向已消失会话的输入区），投影缓存又会在 dispose 时写最后一次 checkpoint，删得太早就会把缓存行写回来。

**Archive Manager** 用一层小而严谨的实现解决：

- **一条串行化删除流程**——`deleteSession` 在注册表操作队列内执行。JSONL 后端上先 flush 并 detach 删除集合中的 live 会话，再把持久删除交给 DSH 的 `WorkspaceRegistry.deleteSession`（会话停止通知、写预留、子代理与侧边会话级联、`workspace/session-deleted` 公告），然后等待投影缓存 dispose 写回落盘（`whenIdle`）、删除缓存行与 spill 数据，并为冷会话补发移除帧。SQLite 后端上 DSH 拒绝删除，插件走自己的回退路径：删除行与路由记录、清除归档与置顶标记、移除 workspace 记账、删除缓存行并级联后代。每个失败步骤都幂等、可重跑，重试即可自愈半删除状态；重试一个已彻底删除的 id 会按官方 `WorkspaceUnknownSessionError` 契约返回未知会话，浏览器已按该契约展示错误。
- **不重复官方 UI**——归档会话、其筛选、样式与取消归档完全由官方 `ui-workspace` 表面负责；本插件只补上 DSH 尚未提供的那一个动作。

## 关键性质

| 性质 | 值 |
|---|---|
| 范围 | 会话彻底删除（动作 + 二次确认 + host 流程） |
| 交付 | 单个 npm 包；官方包零改动；web profile patch 层（`cordis.patch.yml`） |
| 安装 / 回滚 | `npx @deepseek-ai/dsh plugin --profile web add @gamegeek-saikel/dsh-archive-manager` / `... remove ...` |
| 远程 API | Typert 端点 `workspaceRegistry/deleteSession`；旧 `/api/workspace.*` 路由不受影响 |
| 继承 | 归档 / 取消归档 / 置顶 / 活动门禁均为官方 `WorkspaceRegistry` 原方法，未做任何覆写 |
| 删除语义 | 彻底删除；live 会话 flush → detach → `session/disposed`；缓存写回先于行删除；子代理级联（仅 `origin: "subagent"`——fork 分支绝不级联） |
| UI 表面 | 一条结构化 `contextMenus` 动作（图标 + 命令）+ 一个 `shell.overlay` 对话框 |
| 本地化 | 简体中文（键源）+ 英文 |
| 持久化后端 | JSONL 转录目录；SQLite Segment 存储（`dsh-session-persistence-sqlite`，schema 3） |
| 测试 | 3 个 `node:test` 套件共 29 个用例（host + SQLite、client bundle、client remote）（host、client bundle、client remote） |

## 用法

安装并重启后：

| 表面 | 说明 |
|---|---|
| 会话行菜单 | 危险样式的「删除会话」位于菜单最底下、归档之下（`afterContent`、order 700），带垃圾桶图标与自己的快捷键 |
| 删除对话框 | body portal 的二次确认：说明清除范围、fork 分支例外、处理中状态；失败时保持打开并显示 host 的错误信息 |
| 删除当前打开的会话 | 输入区置灰、行消失、界面不崩溃 |
| 归档会话 | 行为不变：官方筛选（隐藏 / 显示 / 仅归档）、样式、守卫、取消归档仍由其负责 |

### 重启验证清单

1. 会话行的「...」菜单在官方「归档会话」**之下**出现「删除会话」，以分隔线隔开，带垃圾桶图标与快捷键标注。
2. 确认后该会话从列表消失，且磁盘无残留：
   - `~/.dsh\sessions\…\session-<id>\` 目录不存在；
   - SQLite 后端：`~/.dsh\sessions\.segments\sessions.sqlite` 中该 id 的 `sessions`、`segments`、`segment_paths`、`events`、`cold_segments` 与派生表行均已删除，路由记录 `.segments\<sha256(id)>.json` 不存在；
   - `~/.dsh\storages\workspace.json` 的 `global.archivedSessionIds`、`global.pinnedSessionIds` 与所有 workspace 的 `sessionIds` 均无该 id；
   - `~/.dsh\storages\session_projcache.json` 的 `tables.sessions` 无该 id。
3. 取消则一切不变。
4. 删除当前打开的会话：输入区置灰、行消失、界面不崩溃。
5. 带子代理子会话的会话会随之一并删除；同一会话的 **fork 分支**保留。
6. 官方归档流程仍正常：隐藏 / 显示 / 仅归档筛选、归档行样式、归档点击守卫、取消归档、置顶 / 取消置顶。
7. 中英文文案均正常（浏览器语言切换后重载页面验证）。

## 工作原理

### Host 半区——workspace（`dsh-archive-manager-workspace`）

`ArchiveWorkspaceRegistry extends WorkspaceRegistry`（服务名仍为 `workspaceRegistry`，记账不变量一致，官方方法全部继承），仅新增一个方法：

- `deleteSession(sessionId)`——上文概述的串行化彻底删除：校验 → flush → detach/`session/disposed` → `whenIdle` → 删除已持久化数据（JSONL 转录目录，或 SQLite 行与路由记录）→ 清归档/置顶标记 → 移除 workspace 记账 → 删缓存行 → 重建头部索引 → best-effort 级联/spill 清理。流程用到的私有访问见[私有成员适配层](#私有成员适配层)。

`unarchiveSession`、`archiveSession`、`pinSession`、`unpinSession`、`stopSessionActivity` 均使用官方实现，**刻意不覆写**。

该方法通过服务的 `typertRemote` binding + `Remote` 标记导出为 Typert Remote 端点。浏览器经标准 typert gateway 路径直达，旧 `/api/workspace.*` gateway 保持不动。

### Host 半区——投影缓存（`dsh-archive-manager-projcache`）

`ArchiveProjectionCache extends SessionProjectionCache`（服务名仍为 `sessionProjectionCache`、同一 `session_projcache` 域、沿用同一 fail-soft 写路径），新增：

- `delete(id)`——通过公开的 `session_projcache` 域句柄（`storageDomain.get('session_projcache').table('sessions').delete`）永久删除某会话的投影缓存行。
- `whenIdle()`——等待所有在途 checkpoint 写完成。会话 dispose 会触发最后一次写回；删除流程必须等它落盘**之后**再删行，否则该行会在删除后被写回复活缓存条目。

### 私有成员适配层

所有对官方服务的私有访问都集中在 `dsh-archive-manager-workspace/lib/adapters.js`；每个适配函数都标注了成员名、DSH 0.4.0-rc.2 与 0.4.1-alpha.1 中的源码位置，以及先核对过的公开替代方案。JSONL 的官方删除路径只使用公开 API，这些适配函数仅服务于 SQLite 回退路径：

| 适配函数 | 私有成员 | 为何没有公开路径 |
|---|---|---|
| `enqueueRegistryOperation` | `WorkspaceRegistry.enqueueOperation` | 官方没有通用队列钩子；删除必须与 archive/pin/create/delete 串行。 |
| `workspaceState` / `setWorkspaceState` | `requireState` / `setState` | 归档集与置顶集需在一次持久化写中同时更新；公开的 archive/unarchive/pin/unpin 会入队，在队列内调用会死锁。 |
| `rebuildSessionHeaderIndex` | `replaceHeaderIndex` | 头部索引没有公开写入口；它重建所用的列表本身是公开的。 |
| `detachLiveSession` | `SessionStore.liveEntryFor` + `detachEntered` | `enter()` 返回的 detach disposer 不会交给第三方，且 `SessionStore` / `Session` 接口没有 detach 或 dispose 方法。 |
| `sqliteStoreOf` | `SqliteSessionPersistence.sqlite` | 持久化接缝没有后端身份成员，也没有公开删除。 |

其余步骤全部使用公开 API：`sessions.flush`、`workspace.detachSession`、`storageDomain.get(name).table(...)`、`sessionPersistence.stat`/`list`。适配函数在成员消失时会抛出具名错误，因此不兼容的升级会让删除失败，而不是静默跳过某一步。

### SQLite 支持与 schema 风险

DSH 0.3 及更高版本可以用 SQLite Segment 存储取代 JSONL 持久化。该后端没有公开删除：`SessionPersistence` 只有 `create`/`open`/`flush`/`stat`/`list`，且 Segment 行由 append-only 触发器守护。经用户批准的内部连接，`dsh-archive-manager-workspace/lib/sqlite.js` 在数据库文件上以单个 `BEGIN IMMEDIATE` 事务删除一个会话：

- 沿用后端 5 秒 busy timeout，不取独占锁，运行中的 Host 仍可在 WAL 下写其它会话；
- 先删 `sessions` 行，再删所有引用“已无存活会话可达的 Segment”的行（`events`、`segment_paths`、`cold_segments`、派生表），最后删这些 Segment——fork 子会话共享的前缀会保留到最后一个引用它的会话被删除，同一趟也会回收此前级联留下的孤儿 Segment；
- 在同一事务内临时删除 schema 的 DELETE 阻断触发器，并在 `COMMIT` 前原样重建；回滚或崩溃会随事务一起恢复它们，写锁保证其它写入者看不到这个窗口；
- 提交后删除该会话的路由记录（`.segments/<sha256(id)>.json`）、冷归档文件与写锁目录。残留路由记录会让后端拒绝所有 `list()`，因此这一步不是 best-effort。

**风险边界。** 该实现依赖后端内部 schema，而 schema 不是公开契约。插件先校验 `application_id`（`0x44535043`）与 `user_version`（`3`），其它值一律拒绝且不改动数据库，因此改变 schema 的 DSH 升级会让删除失效（fail-closed），而不是损坏存储。schema 变化时需要更新 `lib/sqlite.js` 中的 `SCHEMA_VERSION` 与表/触发器预期，以及 `test/host.test.mjs` 内固定的 schema，然后重跑测试。抵达存储的私有字段 `persistence.sqlite.path` 同样隔离在 `lib/adapters.js`。

### Client 半区（`dsh-archive-manager-client`）

一个手写的自注册 bundle（`window.__ModuleLoader__.load({ id, factory })`），只依赖 shell 平台种子表（`react` 19、`@deepseek-ai/dsh-client-ui-primitives`）。它贡献：

- `ctx.contextMenus.register`——一条 `session` 目标动作（`danger`、`separatorBefore`、`afterContent`、order 700、`commandId: archiveManager.deleteSession`），选中后抛出删除请求；图标经 keyed `contextMenu.icon` 槽注册，快捷键经 `ctx.shortcuts` 注册为 `archiveManager.deleteSession`；
- `sidebar.workspaces.session.menu.item`——不再使用：该旧槽永远渲染在归档之前；
- `shell.overlay`——frame 级 `Modal` 确认框，因此对话框的生命周期长于打开它的菜单行；
- `ARCHIVE_MANAGER_REMOTE`——`workspaceRegistry/deleteSession` 描述符，strict codec 遵循生成的 `{ mode: 'strict', typeSymbol, create() }` 契约，并用无依赖 shim 实现（bundle 内不引入第二份 zod）。

`apply` fiber 为 async：先 `$mount` Remote contribution 再注册 slots，随后用 `ctx.get("remote:workspaceRegistry")` 显式读取（若把 `remote:workspaceRegistry` 声明进 inject，会与同一 fiber 自身的 `$mount` 死锁）。

## 项目结构

```
dsh-archive-manager/
  package.json                    # 单个 npm 包 @gamegeek-saikel/dsh-archive-manager
  lib/index.js                    # 根 Host 入口（空 apply；浏览器端经 dsh.client）
  cordis.patch.yml                # DSH bundle patch（替换两个被扩展的 host 行）
  scripts/check-package.mjs       # 发布预检（pnpm build）
  README.md / README.zh-CN.md     # 双语文档
  test/                           # node:test 套件（29 个用例）
    host.test.mjs                 # Registry + projcache 行为、typert gateway E2E
    client.test.mjs               # Client bundle 表面 + Remote 描述符 + store
    client-remote.test.mjs        # Client Remote $mount / ctx.get 集成
  dsh-archive-manager-workspace/  # 内部：WorkspaceRegistry 子类 + Remote 方法
    lib/index.js                  #   删除流程（公开 API + 适配层）
    lib/adapters.js               #   唯一的私有成员访问点
    lib/sqlite.js                 #   SQLite Segment 存储行删除
  dsh-archive-manager-projcache/  # 内部：SessionProjectionCache 子类（delete/whenIdle）
    lib/index.js
  dsh-archive-manager-client/     # 内部：删除 UI bundle
    lib/index.js                  #   Host 插件体（空 apply）
    lib/client.js                 #   浏览器 bundle
    PATCHES.md                    #   扩展说明
```

## 开发

无编译步骤——包为纯 ESM。`pnpm build` 运行轻量发布预检（`scripts/check-package.mjs`），校验单包结构。

自测解析的 `@deepseek-ai` 包与运行时同源，按当前分支声明的 DSH 发布线安装：

```powershell
pnpm install  # 当前分支的 DSH 发布线
pnpm build    # 发布预检
pnpm test     # node:test 套件
```

覆盖范围：官方归档/取消归档/置顶行为的继承、未知 id 报错与可重试的持久化删除、记账与归档/置顶标记清理、转录目录删除、live 会话 flush → detach → `session/disposed`、`whenIdle` 先于缓存行删除、子会话级联（仅 `origin: "subagent"`——带 `parentSession` 的 fork 分支绝不级联删除）、原 API 面完好、projcache delete/whenIdle 时序、typert gateway 的 claim 与分发端到端、client bundle 的 Remote 描述符与 store，以及对官方 registry/gateway bundle 的真实 `$mount` + `connection.rpc.call` 集成。SQLite 删除测试在按后端 schema 3（测试内固定）建立的临时库上运行：断言目标会话的行全部删除、共享的 fork 前缀与其它会话保留、路由记录删除、重复删除为 no-op，且 schema 不匹配时行与记账都不变。`.github/workflows/compat.yml` 在推送到 `main`、`next`、`alpha` 时只测试对应通道；手动运行时跑三条通道的完整矩阵。没有定时任务。

## 文档

- [`dsh-archive-manager-client/PATCHES.md`](dsh-archive-manager-client/PATCHES.md) —— client bundle 贡献了什么，以及为何走 Typert Remote 而非扩展 `/api/workspace.*`
- [`README.md`](README.md) — English version

## 许可证

本仓库（源码、测试、README 与 DSH 插件 bundle 形态）以 **MIT License** 授权——见 [`LICENSE`](LICENSE)。

Copyright (c) 2026 Saikel-Orado-Liu aka GameGeek-Saikel