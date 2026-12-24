# 羽书

本地优先的 Windows 桌面应用，用来管理 OpenCode 技能与项目。

它解决的核心问题不是“技能太多”，而是 **OpenCode 默认会把所有技能都列给模型**。羽书通过安装到 OpenCode 的全局注入插件，按项目维护技能注入集合，只让当前项目允许的技能保留在 OpenCode 注册表并对模型可见可用，同时清理权限与 `@技能` 入口；未托管项目使用“默认技能”集合。比如在真实项目里，`assignment-delivery-package` 不会再被模型当成当前任务。

## 项目现状

当前是 **v0.8.1**，已经完成并在 Windows 11 上实测：

- OpenCode 2.6.6 + Node.js 24
- 技能扫描与统一目录：全局、项目、兼容目录、OpenCode 内置、MCP 服务器、第三方插件/运行时与羽书自身技能
- 技能标题与目录分离：卡片显示中文标题，目录/技能 ID 保持英文
- 技能矩阵、独立详情页、提示词/代码工具编辑、备份/回收站
- 技能创建：一次写入正文、脚本和参考文件；项目技能默认激活；创建时可带分级/方向/场景，由创建模型按工具 schema 顺带判定
- 技能静态检查：空正文、占位内容、失效引用、未说明脚本、绝对路径和疑似密钥
- 技能等级与分级：等级按累计使用回合单调派生（显式调用与读用型文件访问按 15 分钟归并，不排名、不降级）；`道/法/术/器/专` 单/双字套印并排显示，表示适用半径（如 `器术`、`器道`），可配规范方向/场景标签；支持 MCP/详情编辑、人工覆盖保护与老技能补录
- 技能用量统计：使用回合、显式调用、按文件的读取/搜索/脚本访问与“打磨足迹”（对话内 edit/write 与羽书内更新）；SQLite 聚合查询与 Worker 后台增量扫描
- 五阁浏览与图谱：按道/法/术/器/专浏览、多维筛选（次字/方向/场景/形态/来源/状态/境界/口碑）、适用半径尺、等级进度动画、套印光泽与技能关系图谱
- 人工口碑与模型评鉴：技能详情“评鉴”页签支持 1–5 档口碑与短评；模型评鉴显式确认后执行，只保存结构化结论并提示内容变更
- 自动启用/注入规则：按主分级、次字、方向、场景或最低境界为默认集合/项目自动加入技能；先预览后生效、只加不删手动项、手动移出记为豁免、不自动重启 OpenCode
- 分类跨机导入导出：JSON 文件只含分类元数据，默认只补空缺；也可随 `writ.db` 数据库备份保留
- 本地 SQLite 索引：用量增量扫描、启动缓存、数据管理页
- 技能备份：全局/项目归档、导入、导出、恢复到 OpenCode 技能目录
- 项目创建/导入、默认项目根目录、项目搜索/筛选/排序、改名与移除；路径丢失项目可按 ID 移除
- 项目文件夹重命名/移动（同卷与跨盘）、路径丢失后的重新定位、移除并清理羽书痕迹（托管 OpenCode 配置 + 元数据进回收站，不删除源码）
- 跨盘迁移保留副本管理（同盘隔离，保留到手动清理）与未完成操作恢复
- 资源管理（只读）：羽书后台、项目关联进程、OpenCode 共享服务与未归属进程、系统只读进程列表、按需统计项目磁盘占用
- 项目介绍、按项目类型预设激活
- 注入式技能管理：OpenCode 全局注入插件、默认技能页（`Ctrl+7`）、项目统一注入集合与旧 deny 策略迁移清理
- 静态注入检查 + 免费模型深度验证
- CLI、MCP、本地 REST API
- 自定义背景（纯色/渐变/图片），主题色可从背景自动提取
- NSIS 安装包 + 便携版

尚未包含：

- 技能市场、拖拽排序、云同步
- 迁移成功后的撤销/回滚、跨盘复制暂停/续传
- 资源页的结束进程、调整优先级与按需提权（后续阶段，尚未实现）
- 浅色主题（当前仅深色；配置字段保留）
- 每个项目独立背景（当前为全局外观）
- 非 Windows 平台的正式测试
- 代码签名（安装包未签名）

## 它能用在哪里

适合：

- 本机 OpenCode 技能很多，不同项目需要不同技能
- 真实软件项目里，不想让模型误用作业/实验报告/PPT/交付类技能
- 课程作业/实验项目里，需要快速激活交付类技能
- 希望每个项目有统一、可被模型读取的项目介绍
- 想知道哪些技能真的被调用过、哪些技能文件被读过或执行过
- 需要 CLI / MCP / API 让模型自己管理技能和项目

不适合：

- 把羽书当成 OpenCode 的替代品；它不运行对话，只管理技能/项目和 OpenCode 配置
- 在不可信环境里开放本地 API
- 把安装包当沙箱；技能脚本仍然由 OpenCode/终端执行

## 安装与运行

### 使用发布包

从 GitHub Releases 下载：

- `羽书-Setup-<version>.exe`：NSIS 安装包
- `羽书-Portable-<version>.exe`：便携版

安装包未签名，Windows SmartScreen 可能提示；确认来源后选择“仍要运行”。

### 从旧版本升级

- 新版使用独立的 Windows 应用标识，安装前请先卸载旧版，避免两个应用并存。
- 首次启动会把旧数据目录中的 `config.json`、`projects.json`、数据库和备份复制到 `%APPDATA%\羽书`；旧目录保留，可回滚。
- 旧项目里的 `.skilldeck` 元数据仍可读取；首次保存或同步后会生成 `.writ`，不会删除旧目录。
- 旧 `skilldeck` 命令不再提供，之后统一使用 `writ`。
- 从 0.6 升级到 0.7：启动时会把旧项目里由羽书 sidecar 记录的 `skill.use` 托管策略清理（写前备份，保留用户策略/注释与 `PROJECT.md` instructions），把旧 `includeBuiltins` 映射进 `activeSkillIds`，并安装 OpenCode 注入插件；之后技能可见性由全局注入状态文件控制。0.7.1 起插件会从普通 location 注册表移除未注入技能（TUI `@` 补全同步隐藏），升级后首次启动会自动更新插件；`injection-catalog-probe` 探测目录保留完整清单供羽书统一管理。0.7.2 修复插件与 OpenCode 内置 skill transform 的注册顺序竞争：前置订阅 `skill.updated` 并在内置 transform 之后把自身 transform 重新追加到末尾，所有项目 location 启动后都稳定只显示注入集合。0.7.3 按复核补齐：真实 `ctx.skill.list()` `{location,data}` 契约与 fail-open 转换、严格状态校验、`restartRequired` 绑定活跃共享服务 PID/启动时间且无法确认时保守提示、跨进程注入状态/配置写锁、CLI/MCP 首次写入前幂等迁移与错误可见、按来源独立保留离线缓存并标 `available=false/stale=true`、验证负向结果持久化、移除插件主进程 confirm、日志轮转与路径脱敏、GUI/MCP 诊断读取历史错误、全项目写入口的 `PROJECT_RECOVERY_REQUIRED`(409) 阻塞、预设 `presetSkillIds` 保留默认与手选。0.7.4 按 0.7.3 复核收口：修复 CLI 默认技能并发读写、跨进程配置/注入状态锁与插件安装移除临界区、项目写后状态同步失败半提交与清理日志顺序、registry→project 锁序；累计修复错误码/409 映射、离线缓存与 view 失败、malformed JSON、用量多源 event_key、v3 隐私压缩失败显式报错，日志补齐含空格路径/历史日志二次脱敏，三端诊断统一 80 条并补 MCP `lastErrors`，启动迁移收敛到写入口/repair/GUI，修复默认技能页外部冲突、设置页注入状态订阅与详情操作态残留。0.7.5 优化用量统计：增量指纹改为 schema_version/文件身份/行锚点，普通 page_count 增长不再误触发全量重扫；扫描单次多路径解析 JSON、批量 pending、覆盖索引 SQL 聚合与 schema v5，GUI/API 扫描与重建移入 Worker，`usage` 锁串行化同步/清空并修复清空后未变化跳过。0.8.0 新增技能等级与分级：等级按累计调用次数派生且只升不降，`道/法/术/器/专` 单/双字套印分级表示适用半径并配方向/场景标签；MCP 创建技能可顺带判定，GUI 详情可人工编辑/清除，schema v6 独立分类表与缓存/技能文件解耦；老技能由补录脚本按 `backfill` 写入并保护已有记录。0.8.1 扩展：等级口径改为使用回合（显式调用 + 读用型文件访问按 15 分钟归并，`shell` 不进等级；`edit/write` 与羽书内更新计入“打磨”）；方向词表归并为 15 类 + 自定义并升级提示词 v2；套印双字等大并排；新增五阁浏览、复杂筛选、适用半径尺、进度/纹章动效与确定性关系图谱；人工口碑与显式模型评鉴；按等级/分级自动启用/注入规则（预览确认、只加不删手动项、手动移出豁免）；schema v7 新增用量回合/维护事件/口碑/评鉴/规则表与脏分组触发器；CLI/REST 分类写入与跨机分类导出导入。

### 从源码运行

需要：Windows 10/11、Node.js 22.13+、OpenCode 2.2.3+。

```powershell
npm install
npx install-electron
npm run dev
```

打包：

```powershell
npm run build          # 类型检查 + Electron 构建 + CLI
npm run dist           # Windows NSIS 安装包 + 便携版，输出到 release/
npm test               # Vitest 单元测试
```

如果 Electron 官方下载慢，可设置镜像后重试：

```powershell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
npx install-electron
```

## 快速上手

1. 启动应用，等待技能扫描完成。
2. 在“技能矩阵”单击卡片选中，双击进入技能详情页查看/编辑；点左上角“技能矩阵”返回。全局技能影响所有项目，修改前会自动备份。
3. 在“项目”导入现有文件夹，选择项目类型：实际项目 / 课程作业 / 实验项目 / 其他。
4. 在“默认技能”（`Ctrl+7`）配置未托管项目的默认注入技能集合，并查看/修复羽书注入插件与第三方插件状态。
5. 进入项目 → “技能”，单击卡片选中，双击注入/取消；约 700ms 后自动同步到 OpenCode。项目技能列表统一包含文件、内置、MCP 与插件技能。
6. 点“预览同步 diff”核对将维护的项目配置；点“注入检查”做静态校验；点“深度验证”调用免费模型确认真实可见列表。
7. 在“概览”生成或编辑项目介绍；保存后 `.writ/intro.json` 和 `.writ/PROJECT.md` 一起更新。
8. 在“用量统计”查看使用回合、显式调用、模型/用户来源、打磨与技能内文件访问；数据来自本机 OpenCode 会话库，只读。
9. 在“设置”安装 CLI / MCP、管理注入式技能开关，或复制 API token 给其他工具。
10. 在“资源”查看羽书后台、项目关联进程、共享服务与系统只读进程列表；离开页面、最小化窗口或手动暂停时停止采样。

### 技能激活如何生效

羽书 0.7 不再向项目 OpenCode 配置写 `skill.use` deny/allow 策略，而是安装全局插件 `~/.config/opencode/plugins/winged-writ-injection.js`（遵循 `XDG_CONFIG_HOME`，插件 ID `winged-writ.injection`），读取 `%APPDATA%\羽书\opencode-injection.json`（尊重 `WRIT_HOME`）：

- 项目命中已登记且启用注入的项目时使用项目 `activeSkillIds`；未托管项目、未匹配目录或项目关闭注入时使用 `config.injection.defaultSkillIds`（默认 `opencode`、`report`、`browser`）；不在集合中的技能默认隐藏。
- 全局注入开关关闭时状态文件 `enabled=false`，插件保留安装但停用（不过滤、不拦截）；需要彻底移除时用“停用并移除插件”（确认后关闭开关并把插件文件移入回收站）。
- 插件通过 `ctx.skill.transform` 保持注册表为当前注入集合：允许集合内技能设 `autoinvoke=true`，其余调用 `editor.remove(id)` 从该 location 的注册表移除；因此真实项目与未托管目录的 `/api/skill` 及 TUI `@` 补全都只显示当前注入技能。编辑器不支持 `remove` 时回退为 `autoinvoke=false`。OpenCode 每次 reload 都从空注册表按 transform 注册顺序执行，且内置 `config.skill` 会在外部插件之后重新加入全部技能，所以插件在 setup 最开始订阅 `skill.updated`，每次事件、请求 hook 或状态变化时检查有效注册表并在需要时“先注册新 transform 到末尾、成功后 dispose 旧 transform”，确保自身始终排在内置 transform 之后。`ctx.permission.hook('evaluate')` 拦截未允许的 `skill` 工具调用（含 MCP `id@sha256:*` 资源），`ctx.session.hook('prompt')` 过滤未允许的 `@技能` 附件。
- 羽书在 `%APPDATA%\羽书\injection-catalog-probe` 保留空探测目录，插件对该目录不过滤，`/api/skill`、`/api/plugin`、`/api/mcp` 仍可返回完整目录供统一管理；项目扫描与静态检查仍以真实项目 location 的注册表为准。
- 状态文件由羽书原子写入并带内容哈希修订号，插件轮询检测变化后通过重新注册/释放 transform 触发宿主重载（不调用 `ctx.skill.reload()`），无需重启 OpenCode；有效状态变为缺失、损坏、版本不匹配或禁用时 dispose 旧 transform 触发 fail-open reload，设置页、默认技能页与 `writ doctor` 会报告。
- 插件文件更新后不会热替换已运行的插件模块：羽书返回 `restartRequired` 与 `restartReason`，在“默认技能”/设置页与启动 toast 提示，用户显式确认后由 `opencode service restart` 重启 OpenCode 共享服务（会中断共享该服务的所有会话与运行中任务；CLI/REST 需 `--yes`/`confirm=true`，MCP 不自动重启）。运行时标记记录插件版本/加载时间/共享服务 PID 与启动时间；只有已加载版本、活跃共享服务 PID、启动时间均匹配且不早于插件文件更新时间时才清除提示；`service status` 失败/超时、找不到 CLI、非 Windows 或无法确认活跃服务时一律保守保持 `restartRequired=true` 并在 `restartReason` 说明，明确服务未运行时才为 false。
- 所有来源（文件、内置、MCP、第三方插件/运行时、羽书自身技能）使用同一套激活集合和开关；项目级可见性由插件移除未注入注册表条目实现，统一目录通过探测目录保留完整清单。
- 项目 OpenCode 配置只维护用户配置与 `.writ/PROJECT.md` 的 `instructions`；同步/清理会移除旧 sidecar 记录的托管 policies/instructions，写前备份，失败中止；保留用户注释与无关字段。
- 项目路径与配置目标必须位于真实项目目录内，经过符号链接/junction 的路径会被拒绝；启动迁移会按 sidecar 记录清理旧项目中的羽书托管策略（写前备份，保留用户策略与注释）。
- 该机制只控制模型提示词列表、`skill` 工具与 `@技能` 入口，不把技能当安全沙箱；模型仍可能通过 shell/read 访问磁盘文件。

## 它是怎么工作的

```
Renderer: React + TypeScript + Tailwind + Motion
        │ typed IPC
Electron main + usage worker (worker_threads)
  ├─ core: 技能扫描、统一目录与编辑/备份
  ├─ core: 项目 / 介绍 / 注入同步与验证
  ├─ core: OpenCode 注入状态文件 + 全局注入插件安装
  ├─ core: 技能用量统计（只读 OpenCode 会话库 + 本地增量索引 + SQL 聚合）
  ├─ 资源采样：Electron 指标 + 常驻 PowerShell 采集器（仅资源页可见时运行）
  └─ REST API (127.0.0.1)
        │ 同一套 core
CLI (writ) + MCP (writ mcp)
```

### 1. 技能扫描

扫描来源：

- 全局：`~/.config/opencode/skills`（设置 `XDG_CONFIG_HOME` 时随之变化）
- 兼容：`~/.claude/skills`、`~/.agents/skills`
- 项目：每个项目的 `.opencode/skills`、`.claude/skills`、`.agents/skills`
- `opencode.json(c)` 的 `skills` 配置中的本地目录
- OpenCode 内置、MCP 服务器与第三方插件/运行时技能：通过本机 OpenCode API `/api/skill`、`/api/plugin`、`/api/mcp` 刷新注册表目录；离线 MCP 技能保留上次缓存并标记不可用/过期

扫描规则：

- 目录形式的技能：`<id>/SKILL.md`，最多向下搜索 6 层
- 文件形式的技能：源根目录下的 `*.md`
- 跳过隐藏目录、`node_modules`、`.git` 等
- 同 ID 技能按来源优先级判定 winner，其余标记“被覆盖”
- 统一目录为每个技能标记来源类型（文件/内置/MCP/插件）、归属与置信度；能匹配本地插件路径时归属精确，否则标记推断/未知
- 文件、内置、MCP、第三方插件与羽书自身技能统一使用同一套激活/默认注入开关；非文件来源只读展示，不直接编辑其内容
- 读取 `SKILL.md` 的 frontmatter/正文、文件清单、大小和修改时间

### 2. 技能编辑

- “提示词”页：编辑 frontmatter（名称、description、autoinvoke、license、compatibility）和 Markdown 正文
- “代码工具”页：编辑 `scripts/`、`tools/` 等代码文件
- “参考与资源”页：查看 `references/`、`examples/`、`assets/`
- 所有写入先备份；删除文件/技能移动到 `%APPDATA%\羽书\trash`
- 应用**不执行**技能脚本

### 2.1 创建技能与脚本

`SKILL.md` 是技能入口；`scripts/` 里的脚本不会自动注册成 OpenCode 工具，模型需要按 `SKILL.md` 的说明通过 shell/read 调用。

创建方式：

- GUI：填写 ID、名称、description，选择全局或项目；项目技能可勾选“创建后立即激活”
- MCP `create_skill`：支持 `body`、`files`、`activate`，一次写入 `SKILL.md`、脚本和参考文件
- CLI：

```sh
writ skills create my-skill --name "My Skill" --description "..." \
  --scope project --project D:\path\to\project \
  --body-file body.md --files files.json
```

`files.json` 是 `[{ "path": "scripts/check.py", "content": "..." }]`。创建在临时目录完成后再整体写入，失败不会留下半个技能；项目技能默认加入 `activeSkillIds` 并同步注入状态，可用 `--no-activate` 或 `activate: false` 只创建文件、不加入激活列表——不在项目允许集合中，因此项目开启同步时模型也看不到它；同步失败会标记错误状态并提示重试。重复 ID 会被拒绝，不隐式覆盖其他来源的同名技能。

创建或编辑后可以检查：

```sh
writ skills validate <key> --project <idOrPath>
```

MCP 对应 `validate_skill`，检查空正文、占位内容、失效的 `references/`/`examples/`/`assets/` 引用、未在正文说明的顶层脚本、绝对路径和疑似密钥；附属文本文件也会做限量静态检查（不执行脚本）。检查只读。

### 3. 项目与激活

#### 项目默认目录与日常管理

- 在“设置 → 项目默认值”可配置**默认项目根目录**。旧安装首次启动时若尚未配置，会根据已登记项目的共同父目录推断一次（至少 2 个项目、且同一父目录占比 ≥ 60%）；之后以保存的值为准，清空后不会再次自动推断。
- 新建项目的父目录默认填入该目录；导入/选择文件夹时目录选择器从此处开始。单次操作可改选其他目录，不会修改默认设置。
- 父目录必须是已存在的目录（可在目录选择器中新建文件夹）；新建项目不再自动创建不存在的父目录。
- 项目页支持按名称/介绍标题/路径搜索，按类型与状态筛选，按最近打开/名称/新建时间排序；侧边栏“最近项目”按真实打开时间排序。卡片“更多”菜单提供打开文件夹、编辑名称、从列表移除。
- **编辑名称**只修改羽书列表与侧边栏的显示名；可在弹窗中勾选“同时更新项目介绍标题”，同步修改 `.writ/intro.json` 的 `name` 并重写 `.writ/PROJECT.md` 标题。
- **移动 / 重命名文件夹**修改磁盘路径并保持项目 ID 不变；同卷直接原子移动，跨盘先复制到临时目录、逐文件校验后切换，旧源目录作为同盘隔离副本保留到“数据管理”页手动清理。提交后自动重定位 `.writ/config-sync.json` 目标、重新同步 OpenCode 配置与注入状态文件，更新统一目录缓存和用量路径历史。
- **重新定位**用于目录已被外部移动/改名的路径丢失项目：不搬文件，只校验新目录 `.writ/project.json` 的项目 ID 匹配后更新登记路径、配置目标、注入状态文件与用量归属。
- **从列表移除**只移除注册信息，保留源码、`.writ` 与 OpenCode 配置；**移除并清理羽书痕迹**还会移除项目 OpenCode 配置中羽书托管的旧 policies/instructions（保留其他用户配置与注释），把 `.writ/.skilldeck` 移入集中回收站，并同步从注入状态文件移除项目；源码、`.opencode/skills`、用量历史与技能备份始终保留。清理时会校验配置目标必须在项目根目录内，否则拒绝执行。
- 嵌套项目：包含其他登记项目的父项目默认禁止移动；可先把子项目迁出到所有登记项目之外，再移动父项目。
- 迁移/清理使用跨进程项目锁、阶段日志与启动恢复；跨盘或元数据切换失败/中断时会保留可恢复状态，不会向旧路径重建 `.writ`。旧日志恢复失败会阻塞同项目新操作；损坏/截断日志会以“需要恢复”状态保留展示，不静默忽略。不提供成功迁移后的一键撤销，也不提供删除源码目录。

项目元数据保存在 `<项目>/.writ/project.json`：

- `activeSkillIds`：当前项目注入/激活的技能 ID（统一包含文件、内置、MCP、第三方插件与羽书自身技能）
- `projectType`：`real` / `coursework` / `experiment` / `other`
- `syncEnabled`：启用注入管理与项目介绍同步（关闭后 OpenCode 对该项目回退默认技能集合）
- `injectIntro`：同步 `.writ/PROJECT.md` instructions
- `includeBuiltins`、`strictSkills`：0.6 兼容字段；`includeBuiltins` 写入会映射为内置技能 ID 批量增删，`strictSkills` 被忽略；旧项目启动时按 `injectionSchemaVersion` 迁移

激活/注入操作会同步全局注入状态文件 `%APPDATA%\羽书\opencode-injection.json`，插件热重载无需重启 OpenCode。项目 OpenCode 配置只维护 `.writ/PROJECT.md` instructions 并清理旧托管策略，不再写入 `skill.use` deny。同步状态记录在 `.writ/config-sync.json`，包括目标配置、旧托管 policies/instructions、基线哈希、上次同步/验证时间。

### 4. 静态检查与深度验证

- **注入检查（静态）**：检查全局注入开启、注入插件已安装且版本一致、状态文件有效并包含当前项目最新 `activeSkillIds`、无旧托管策略残留，以及真实项目 location 的 OpenCode `/api/skill` 注册表中允许且有 description 的技能存在且未关闭自动展示、未注入技能不再出现在注册表。不启动模型。
- **深度验证**：调用免费模型 `opencode-go/hy4-flash-free`，在项目目录创建 OpenCode 会话，让模型列出真实可见的技能 ID，再与期望列表比对。结果包含 `injectedSkillIds`、`unexpectedVisibleSkillIds`（模型列出但不在期望集合，旧 `stillVisibleInactiveSkillIds` 同值保留）和 `missingActiveSkillIds`；只有 unexpectedVisible、missingActive、静态注入问题都为空时才标记“通过/synced”，否则显示未通过原因。会创建一个 OpenCode 会话，详见下面的敏感操作说明。

### 5. 项目介绍

`.writ/intro.json` 使用统一 schema（`schemaVersion: 1`），包含：

- 名称、一句话简介、项目简介
- 状态、技术栈、核心功能
- 架构说明、目录导览、快速开始
- 开发约定、路线图、相关链接

保存后同时生成 `.writ/PROJECT.md`；若开启 `injectIntro`，会把该文件加入项目 OpenCode 配置的 `instructions`，让模型获得项目上下文。

格式规范见 [`docs/INTRO_FORMAT.md`](docs/INTRO_FORMAT.md)，提示词见 [`docs/AI_PROMPTS.md`](docs/AI_PROMPTS.md)。

### 6. 背景与主题色

设置页“外观”支持：

- 背景来源：无、纯色、渐变、图片
- 图片导入后自动缩放到最长边 2560，转为 WebP 存入 `%APPDATA%\羽书\backgrounds`
- 适配方式、模糊、遮罩、亮度、饱和度，以及沉浸/均衡/清晰预设
- 主题色：跟随背景、经典青色、手动选色
- 自动模式从背景提取种子色，在 OKLCH 空间派生强调色、面板和文字色，并检查对比度；灰度图片自动回退到经典主题（手动选色模式保留用户选择）

背景修改会即时预览，点击“保存设置”后写入配置。图片只在本机处理，不上传。

## 敏感操作与自动化边界

羽书是本地工具，但涉及文件读写、OpenCode 配置修改和可选的模型调用。下面把所有自动化/敏感操作写清楚。

| 操作 | 触发方式 | 需要什么 | 作用范围 | 是否联网/调模型 |
|---|---|---|---|---|
| 技能扫描 | 启动、手动刷新、文件变化 | 本地文件系统 + 本机 OpenCode 服务 | 读取全局/项目技能目录、`opencode.json(c)` 的 `skills` 路径、`SKILL.md` 元数据/正文，以及 `/api/skill`、`/api/plugin`、`/api/mcp` 注册表目录（缓存到本地） | **不调模型、不联网** |
| 技能用量统计 | 启动后后台增量扫描（启用时）、打开“用量统计”、刷新、CLI/MCP/API | 本机 OpenCode 会话库 | 只读 `opencode.db` 中的技能 ID、技能内文件相对路径、时间、会话目录和项目；不持久化完整 shell 命令/workdir，不读提示词正文/工具输出 | **不调模型、不联网** |
| 注入同步 | 点击卡片/保存设置/项目移动清理后自动 | 项目路径、应用数据目录、OpenCode 全局插件目录 | 原子写 `opencode-injection.json`；安装/更新 `~/.config/opencode/plugins/winged-writ-injection.js`；清理项目旧托管 policies/instructions 并维护 `PROJECT.md` instructions，写前备份 | 不调模型 |
| 修复/移除注入插件 | 默认技能页/设置页按钮、CLI、API | OpenCode 全局插件目录 | 安装/更新插件文件（旧文件先备份）或移入回收站并关闭注入 | 不调模型、不联网 |
| 项目介绍自动识别 | 手动点击 | 本地文件 | 读 README/package.json 等，生成草稿；不保存不写入 | 不调模型 |
| 深度验证 | 手动点击“深度验证” | OpenCode、免费模型、网络 | 在项目目录创建 OpenCode 会话，让模型列出可见技能 ID | **会调免费模型，可能发送项目上下文** |
| 模型评鉴 | 手动点击详情“评鉴 → 模型评鉴”并确认 | OpenCode、配置的模型、网络 | 把技能快照（SKILL.md 节选与文件清单）写成应用临时目录附件，创建归档会话调用模型；用后删除临时快照，只保存结构化结论，不自动改分类/启用/注入 | **会调模型，发送技能快照** |
| 自动启用/注入规则 | 保存/启停/删除规则、分类或用量变化、启动时重算 | 本地分类/用量/规则表、项目或默认集合 | 只自动加入命中项；只移除该规则此前自动加入项；手动移出记豁免；不自动重启 OpenCode | 不调模型、不联网 |
| 分类导出/导入 | 数据管理页按钮、CLI | 用户选择的本机 JSON 文件 | 导出只含分类元数据；导入预览后事务写入，本机默认只补空缺；不写技能文件 | 不调模型、不联网 |
| 本地 API | 外部客户端请求 | `127.0.0.1` + Bearer token | 技能/项目 CRUD、介绍、激活、注入状态、默认技能与分类写入 | 默认不调模型；仅显式 `verify` `deep=true` 时调用免费模型 |
| MCP / CLI | 模型或用户调用 | 本机 Node/OpenCode | 读写技能、项目、介绍、激活、注入状态与默认技能；CLI 额外提供分类写入与导出导入 | 默认不调模型；仅显式深度验证（`verify --deep` / `verify_project_skills(deep=true)`）调用免费模型 |
| 安装 MCP | 设置页按钮 | 全局 `opencode.jsonc` | 写 `mcp.servers.writ`，写前备份 | 不调模型 |
| 安装 CLI | 设置页按钮 | 本地 AppData | 复制 CLI 到 `%APPDATA%\羽书\cli` | 不联网 |
| 文件监听 | 自动 | 本地文件系统 | 监听技能目录和项目 `.writ`/`.opencode` | 只读事件，不调模型 |
| 在 OpenCode 打开 | 手动点击 | 本机 PowerShell；可选 Windows Terminal | 在项目目录用 PowerShell 启动 `opencode`，优先 Windows Terminal 的 PowerShell 标签 | 由 OpenCode/用户控制 |

### 扫描技能：不调用模型

扫描是 **本地只读操作**：

- 只读取上述技能目录和 `opencode.json(c)`
- 调用本机 OpenCode API `GET /api/skill`、`/api/plugin`、`/api/mcp` 刷新统一目录与注册信息（MCP 离线时保留上次缓存并标不可用/过期）
- 不调用 `opencode run`，不请求任何模型提供商
- 不上传文件；文件内容只在界面打开/编辑时读取

如果 OpenCode 服务未运行，文件技能仍可扫描；内置技能可能缺失，界面会显示 OpenCode 状态。

### 技能用量统计：本地索引 + 增量扫描

“用量统计”读取本机 OpenCode 的 SQLite 会话库（通常是 `~/.local/share/opencode/opencode.db`），把技能调用和文件访问写入羽书自己的 `writ.db`，聚合：

- 显式调用：模型通过 `skill` 工具成功加载技能、用户在提示词里 `@技能`
- 使用回合：显式调用与读用型文件访问（`read`/`grep`/`glob`）在同一 `(来源, 会话, 技能)` 内按 15 分钟归并；等级只按累计使用回合派生，`shell` 近似解析不计入
- 文件访问：技能目录内被 `read`/`edit`/`write`/`grep`/`glob`/`shell` 明确引用的文件（含近似标记）
- 打磨：对话内 `edit`/`write` 与羽书内核心写入成功事件按 15 分钟归并；只作维护足迹，不影响等级；`create` 单独记为创制

启用用量统计时，应用启动约 3.5 秒后会在后台检查并增量扫描；GUI 的扫描/重建/API刷新在 `worker_threads` Worker 中执行，首次扫描建立本地索引并分页显示进度，之后按 `rowid` 增量扫描新增行和未完成工具行，不再每次完整扫描 OpenCode 数据库。设置中关闭“允许读取 OpenCode 会话数据库”后，启动/刷新/重建/扫描都不会读取源库，数据管理页会禁用扫描与重建按钮并提示已关闭。

统计只持久化技能 ID、技能内文件相对路径（以及文件/目录类型、是否近似解析）、时间、会话目录和项目归属；**不持久化完整 shell 命令或 workdir，不读取提示词正文或工具输出，不修改技能文件，不上传数据**。OpenCode 数据库以 SQLite 只读模式打开，并用 `call_id` 去重 fork 会话中的副本；多来源事件按事件键去重并集。源库普通 `page_count` 增长不会重置游标；只有源库 schema_version/文件身份变化、page_count 缩小、rowid 下降或游标行锚点失配时才保守重扫，重扫依赖唯一事件键幂等，不自动删除本地已索引历史。本地查询用 SQL 聚合与覆盖索引（schema v5）；schema v7 新增 `usage_episodes` 派生回合表与 `usage_episode_dirty` 脏分组队列，触发器在事件/触达变化时登记，扫描结束、重建或下次启动增量补算受影响分组，取消/崩溃不丢脏标记。`usage sync/clear` 通过跨进程 `usage` 锁串行化。

边界：

- 只是出现在“可用技能”列表不算调用
- 内置/MCP/插件技能没有文件目录时只有显式调用；`shell` 文件引用是尽力解析，界面会标“近似”
- 文件访问中 `edit`/`write` 归入打磨，不抬升等级；同一回合里 `@` 后模型再加载只算一次
- 技能内容变更时 `content_hash` 只提示“内容已变更，建议复核/重新评鉴”，不自动重判、不清空
- OpenCode 升级导致表或必需列变化时，功能会显示“不支持”，不影响其他功能
- 没有可识别的技能目录时不记录文件触达（fail-closed）
- CLI 与 MCP 需要 Node.js 22.13+（CLI 启动时会检查版本）；GUI 使用 Electron 自带 Node 24

### 数据管理与技能备份

侧边栏“数据管理”（`Ctrl+5`）展示：

- 本地数据库大小、WAL、表行数
- 用量索引状态、增量扫描/重建
- 技能备份列表：时间、类型、范围、技能数、大小
- 数据库备份、快速检查、VACUUM

技能备份支持：

- **备份技能**：把全局或项目技能打包到 `%APPDATA%\羽书\backups\skills`
- **导出备份**：另存为 `.zip`；默认拒绝覆盖已有文件，显式 `overwrite`/`--overwrite` 才覆盖
- **导入备份**：先进入备份仓库，不直接写技能目录；校验归档中央目录、压缩比、条目数、大小与 sha256，拒绝 Zip Slip、ADS/保留设备名和 Zip Bomb
- **恢复备份**：恢复到全局或项目 `.opencode/skills`，支持跳过/覆盖/重命名；先暂存并校验完整后替换，失败不留下不完整新目录
- 覆盖前自动创建“恢复前”备份（按实际恢复目标范围创建，备份失败则中止恢复）；删除技能前自动创建“删除前”备份（备份失败中止删除）
- 手动编辑/配置覆盖前也同样要求备份成功；备份/恢复失败会明确报错而不是继续写入；设置页“清理过期备份”同时按保留天数和每个文件最大版本数裁剪

归档只包含文件技能，不包含 OpenCode 内置技能；项目配置和 `intro.json` 仍随项目目录保存。

### 资源管理（只读）

侧边栏“资源”（`Ctrl+6`）在普通权限下提供只读观察，不结束进程、不修改优先级，也不要求管理员权限：

- **概览**：整机 CPU（100% = 全部逻辑核心）、物理内存、固定磁盘卷可用空间；羽书后台状态（文件监听、本地 API、用量扫描、资源采集器、Electron 各进程）；共享与未归属摘要。
- **项目资源**：按登记项目展示可归属进程数、CPU 与内存合计，可展开进程明细并跳转项目详情；每个项目可手动“统计磁盘占用”，单任务队列、忽略符号链接/junction、可取消，结果只保存在内存中。
- **系统进程**：只读进程列表，支持按进程名/PID 搜索、按归属筛选、按 CPU/内存/名称排序，以及平铺/进程树视图。

归属规则（界面会明确标注为近似归属）：

- **羽书自身**：`app.getAppMetrics()` 返回的 Electron 进程与资源采集器自身，不摊入项目。
- **项目进程**：进程命令行中出现已登记项目路径，按路径边界匹配；嵌套项目按最长路径优先；同时命中多个不同项目时不归属任何项目并计入歧义告警。
- **OpenCode 共享服务**：识别共享常驻服务根进程及其未明确命中项目路径的 PTY/MCP 后代，单独展示且不计入项目合计；若后代命令行明确命中单个项目路径，则归入该项目；同时命中多个项目时计入“未归属/多项目歧义”并告警，不并入共享合计。
- **其余进程**：计入未归属，不猜测；访问状态要求 CPU、命令行、工作集和私有内存四项都可用才显示“完整”，部分或全部不可读分别显示“受限/无权限”，缺省值显示“—”，不按 0 处理。

采样与隐私边界：

- 只在资源页打开、窗口可见且未最小化时采样；离开页面、最小化/隐藏窗口、手动暂停或退出应用时停止采样并清理采集器，不产生孤儿进程。
- CPU 需要前后两次采样计算差值；采集器在读取进程 CPU 的前后记录 `cpuAtMs` 时间戳作为差值锚点，首帧只建立基线，约 0.6 秒后出现 CPU 数值，不用 0 冒充；采集间隔约 2 秒。物理内存/固定磁盘卷约每 10 秒刷新一次，界面会显示真实采样时间/旧数据提示。
- 采集器是单个常驻隐藏 Windows PowerShell 5.1 子进程，按需读取 `Get-Process` 与进程元数据（不采集可执行文件路径）；结果仅在主进程内存中组装，不写入数据库，不提供历史趋势。
- 不显示、记录或持久化完整命令行、可执行文件路径、用户名和环境变量；原始命令行只在主进程内用于路径归属判断。暂停采样时保留的旧快照会明确标记为暂停前/旧数据。
- 资源页数据只通过 GUI IPC 提供；不新增 REST / CLI / MCP 资源采样接口。

### 深度验证：唯一会调用模型的常规操作

点击“深度验证”时，羽书会执行类似：

```powershell
opencode run --auto --model opencode-go/hy4-flash-free --format json "Without calling any tools, output only a JSON array of the exact skill IDs currently visible to you in this session. Do not explain."
```

需要：

- 本机已安装 OpenCode，且后台服务可用
- 默认免费模型 `opencode-go/hy4-flash-free` 可用；可用环境变量 `WRIT_VERIFY_MODEL` 或 CLI `--model` 覆盖
- 能访问模型提供商的网络

作用范围与风险：

- 会在**当前项目目录**创建一个 OpenCode 会话
- OpenCode 会加载该项目的正常上下文，例如 `AGENTS.md`、`instructions`（包括 `.writ/PROJECT.md`）、技能列表元数据等，并发送给模型提供商
- 当前实现带 `--auto`，用于避免模型尝试调用工具时卡在权限提示；提示词要求模型“不要调用任何工具”，但这**不是硬沙箱**
- 如果项目上下文（`AGENTS.md`、项目介绍、技能正文等）包含密钥、内部地址或敏感业务信息，深度验证前应先清理，或只使用“注入检查”
- 不想联网/调模型时，不要点“深度验证”；静态检查不需要模型

### 本地 API / MCP / CLI 的权限范围

- 本地 API 只绑定 `127.0.0.1`，`/api/v1/*` 需要 Bearer token；`/health` 与 `/openapi.json` 公开；认证每次请求读取当前配置，token 在设置页可查看（支持明文/掩码切换）/复制/轮换，轮换后旧 token 立即失效
- 持有 token 的客户端可以调用技能/项目 CRUD、介绍、激活等接口；`PATCH /api/v1/settings` 拒绝修改 `api.*` 字段，避免把打码值写回或绕开 GUI 的 API 启停/端口/token 管理；不要把 token 暴露给不可信页面或脚本
- REST `POST /api/v1/projects/:id/skills/verify` 支持可选 `{ deep, model }`；默认只做静态检查，仅显式 `deep=true` 才创建 OpenCode 会话调用模型
- MCP 通过 stdio 运行（`writ mcp`），由 OpenCode 启动；工具拥有当前用户对本机技能/项目文件的读写权限
- CLI 同样以当前用户权限读写技能/项目
- 资源页的进程与磁盘采样仅通过 GUI IPC 提供，不进入本地 API、CLI 或 MCP
- 应用不会执行技能脚本；脚本是否运行由 OpenCode/终端决定
- 安装 MCP 会修改全局 `~/.config/opencode/opencode.jsonc`（写前备份）；安装 CLI 会写 `%APPDATA%\羽书\cli`

## 数据位置

```
%APPDATA%\羽书\
├─ data\writ.db            # 本地数据库（schema v7）：设置、项目/注册表缓存、用量索引/回合/打磨、分类/口碑/评鉴/自动规则、备份索引
├─ opencode-injection.json # OpenCode 注入状态文件（默认技能/项目注入集合，插件热重载）
├─ config.json            # API token、默认值、injection 配置、外观配置（数据库镜像）
├─ projects.json          # 项目索引（数据库镜像）
├─ backgrounds\           # 自定义背景（归一化后的 WebP）
├─ backups\
│  ├─ skills\             # 技能备份 zip
│  ├─ config\             # 配置/旧托管策略清理/注入插件备份
│  └─ db\                 # 数据库备份
├─ trash\                 # 删除的技能/文件/移除的注入插件
├─ logs\                  # 应用日志
└─ cli\                   # 安装的 CLI

OpenCode 数据（羽书只读；插件由羽书安装到 ~/.config/opencode/plugins/）：
~/.config/opencode/
└─ plugins\winged-writ-injection.js  # 全局注入插件（遵循 XDG_CONFIG_HOME）
~/.local/share/opencode/
├─ opencode.db            # 会话数据库；用量统计从这里读取
├─ opencode.db-wal
└─ log\                   # OpenCode 日志

<项目>\
├─ .writ\
│  ├─ project.json        # 项目元数据、统一注入集合（activeSkillIds）
│  ├─ intro.json          # 项目介绍
│  ├─ PROJECT.md          # 从 intro.json 生成，供 OpenCode instructions
│  └─ config-sync.json    # 旧托管策略/说明记录与最近同步/验证状态
└─ .opencode\opencode.json
```

可用 `WRIT_HOME` 覆盖应用数据目录；`WRIT_OPENCODE_BIN` 指定 OpenCode 可执行文件；`WRIT_VERIFY_MODEL` 覆盖深度验证模型。

## 项目介绍格式

规范见 [`docs/INTRO_FORMAT.md`](docs/INTRO_FORMAT.md)，示例/JSON Schema 在 `resources/templates/`。

LLM 写入方式：

- MCP：`set_project_intro`
- CLI：`writ intro set --file intro.json`
- REST：`PUT /api/v1/projects/:id/intro`

保存后应用会监听文件变化并自动刷新项目首页。

## CLI

```sh
writ skills list [project]
writ skills show <key>
writ skills update <key> --body-file body.md --name "..." --description "..."
writ skills create my-skill --name "My Skill" --description "..." --scope global
writ skills create my-skill --name "..." --description "..." --scope project --project D:\path\to\project --body-file SKILL.md --files files.json
writ skills validate <key> [--project <idOrPath>]
writ skills classify <key> [--tier 器术] [--domains Android,数据库] [--scenarios 学习/作业] [--clear] [--project <idOrPath>] [--json]
writ skills classification export <file> [--overwrite] [--json]
writ skills classification import <file> [--mode keep-local|prefer-incoming] [--project-map old=new]... [--dry-run] [--json]
writ skills trash <key> --confirm
writ injection status [--json]
writ injection sync [--json]     # 与 repair 同义：幂等迁移、强制重建状态并安装/修复注入插件
writ injection repair [--json]
writ injection restart-opencode --yes [--json]         # 重启 OpenCode 共享服务以加载更新后的注入插件
writ injection remove-plugin --yes [--json]            # 关闭注入并移除羽书注入插件
writ default-skills list [--json]
writ default-skills set <id...> [--json]               # 设置默认技能集合
writ default-skills set --clear [--json]               # 清空默认技能集合
writ default-skills add <id> [--json]
writ default-skills remove <id> [--json]
writ projects list
writ projects show <idOrPath>
writ projects import D:\path\to\project --type real
writ projects create D:\path\to\parent project-name --type coursework
writ projects create project-name --type real          # 单参数：使用默认项目根目录
writ projects update [project] --type real [--include-builtins true --strict false]  # 后两项为兼容参数
writ projects update [project] --name "新名称" --sync-intro-title
writ projects remove [project] --confirm               # 支持路径丢失项目按 ID 移除；保留源码与 .writ
writ projects move [project] --to <parentDir> [--folder-name <name>] [--dry-run] [--confirm] [--no-sync]
writ projects relocate [project] <path> [--dry-run] [--confirm] [--no-sync]
writ projects clean [project] [--dry-run] [--confirm]      # 清理托管配置 + .writ 进回收站，保留源码
writ projects operations [--json]
writ projects operations recover [project] [--json]   # project 可省略；恢复未完成操作
writ projects leftovers [--json]
writ projects leftover-remove <id> --confirm
writ skills-active [project] --set id1,id2 [--no-sync]
writ intro get [project]
writ intro set [project] --file intro.json
writ intro template
writ intro detect [project] [--save]
writ preview [project]
writ sync [project]
writ verify [project] [--deep] [--model <model>]        # 未传 --model 时使用 WRIT_VERIFY_MODEL 或默认免费模型
writ usage [--days 30] [--project <idOrPath>] [--skill <id>] [--refresh] [--rebuild] [--json]
writ usage-status [--json]
writ backup create [--scope global|project] [--project <idOrPath>] [--include-compat] [--note <text>] [--json]
writ backup list [--json]
writ backup restore <id> [--target global|project|original] [--conflict skip|overwrite|rename] [--dry-run] [--yes] [--json]
writ backup export <id> <path> [--overwrite]
writ backup import <path> [--note <text>] [--json]
writ backup delete <id> --yes
writ db info|backup|check|vacuum|clear-usage
writ doctor [--json]                  # 含注入状态 injection
writ mcp
```

`--json` 可用于所有读取类命令，方便模型/脚本解析。所有项目参数（`[project]`、`--project`）均支持项目 ID、登记路径或省略时从当前目录向上查找；`skills` 命令也接受项目 ID。CLI 需要 Node.js 22.13+；`skills validate` / `verify` / 备份恢复 / 恢复操作 / 不可用用量等失败状态会以非 0 退出（包括 `--json` 模式）。`doctor` 会输出 `lastErrors`、`injection` 并读取历史错误日志。

## MCP

在设置页点“安装 MCP 到 OpenCode”，或手动在全局 `opencode.jsonc` 加：

```jsonc
{
  "mcp": {
    "servers": {
      "writ": {
        "type": "local",
        "command": ["{env:APPDATA}\\羽书\\cli\\writ.cmd", "mcp"],
        "codemode": false
      }
    }
  }
}
```

工具（共 45 个）：`list_skills`、`get_skill`、`validate_skill`、`update_skill`、`read_skill_file`、`write_skill_file`、`create_skill`、`set_skill_classification`、`list_projects`、`get_project`、`create_project`、`import_project`、`update_project_settings`、`remove_project`、`preview_project_move`、`move_project`、`preview_project_relocate`、`relocate_project`、`preview_project_cleanup`、`clean_project_traces`、`list_project_operations`、`recover_project_operations`、`list_project_leftovers`、`get_project_intro`、`set_project_intro`、`validate_project_intro`、`get_project_skills`、`set_project_skills`、`sync_project_skills`、`verify_project_skills`、`get_injection_status`、`sync_injection`、`get_default_skills`、`set_default_skills`、`get_skill_usage`、`get_usage_status`、`scan_usage`、`get_database_info`、`list_skill_backups`、`create_skill_backup`、`restore_skill_backup`、`export_skill_backup`、`import_skill_backup`、`delete_skill_backup`、`get_current_project`。

`create_skill` 支持 `body`、`files`、`activate`，以及可选的技能分类 `tier`（1–2 字，道/法/术/器/专单字或“主范围+内核性质”双字，如 `器术`、`器道`）、`domains`（最多 3 个短标签）、`scenarios`（8 个固定场景多选）；创建模型按字段说明顺带判定、不确定留空。`set_skill_classification` 用于人工局部更新或 `clear: true` 清除分类，只写本地元数据不改技能文件；`list_skills` / `get_skill` 返回 `classification`。`validate_skill` 只做静态检查，不执行脚本。注入类工具只提供状态查看、同步修复与默认技能读写，**不提供移除注入插件能力**（需在桌面应用、CLI `--yes` 或 REST `confirm=true` 显式确认）。`get_injection_status` 返回最近诊断错误 `lastErrors`（与 GUI/CLI 统一最多 80 条，读取历史日志时再次脱敏）以及 `restartReason`/`migrationErrors`/`catalogSources`/`metaErrors`；`sync_injection` 返回 `migration` 迁移明细。

项目工具补充：

- `create_project` 的 `parentDir` 可省略，省略时使用默认项目根目录。
- `update_project_settings` 支持 `name` + `syncIntroTitle: true`，改名时可选同步介绍标题。
- `remove_project` 从羽书列表移除项目（`confirm: true` 必需）；只移除注册信息，保留源码、`.writ` 与 OpenCode 配置；路径丢失时可用项目 ID 移除。
- `preview_project_move` / `move_project`：预检并移动/重命名项目目录；`move_project` 需 `confirm: true`。跨盘旧源副本只读列在 `list_project_leftovers`，MCP 不提供删除保留副本。
- `preview_project_relocate` / `relocate_project`：预检并重新定位路径丢失项目；`relocate_project` 需 `confirm: true`。
- `preview_project_cleanup` / `clean_project_traces`：预览并执行“移除并清理羽书痕迹”；`clean_project_traces` 需 `confirm: true`，不删除源码。
- `recover_project_operations`：恢复未完成项目操作，参数 `project` 可选（ID/路径）；不依赖桌面应用。
- `get_project_skills` 返回完整扫描字段（含 `sources` 与 `opencodeError`）；`export_skill_backup` 支持 `overwrite`（默认拒绝覆盖已有 zip）。

MCP 通过 stdio 运行，不要求桌面应用一直打开；但它需要本机 Node.js 22.13+ 和已安装的 CLI。

## 本地 API

- 默认 `http://127.0.0.1:47831`，只绑定 localhost
- `/health` 和 `/openapi.json` 不需要 token，可公开访问；`/api/v1/*`（包括 `/api/v1/openapi.json`）需要 `Authorization: Bearer <token>`
- 带 `Origin` 的请求被拒绝；token 在设置页查看（支持明文/掩码切换）/复制/轮换，轮换后旧 token 立即失效
- 端口被占用时自动尝试后续端口，并把实际端口写回配置
- 请求体/查询参数做运行时校验，错误响应使用统一的 `{ error: { code, message, details? } }`；未知异常返回 500，缺少确认返回 400 `CONFIRM_REQUIRED`（query 或 JSON body 的 `confirm`/`yes` 均可）
- `PATCH /api/v1/settings` 允许修改非 `api` 设置（包括 `projects.defaultRoot` 与 `injection.*`），但拒绝任何 `api` 字段；API 开关/端口/token 请在桌面应用设置页管理
- 注入与默认技能：`GET /api/v1/injection/status`、`POST /api/v1/injection/repair|sync`（二者同义：幂等迁移、强制重建状态并安装/更新插件，可能置 `restartRequired`，响应包含 `migration` 迁移明细与 `loadedPluginVersion`/`metaErrors`）、`POST /api/v1/injection/restart-opencode?confirm=true`、`POST /api/v1/injection/remove-plugin?confirm=true`、`GET/PUT /api/v1/default-skills`；项目/skills 响应包含 `registryPlugins` 与按来源的 `opencodeError`，`/injection/status` 含 `catalogSources`、`migrationErrors` 与 `restartReason`
- `POST /api/v1/projects/:id/skills/verify` 支持可选 `{ deep, model }`（默认仅静态检查；`deep=true` 才调用模型）
- `/openapi.json` 提供完整路由、安全声明、参数与基础请求/响应 schema，并由测试校验与路由一致

主要路由：

```
GET    /api/v1/skills
POST   /api/v1/skills
GET    /api/v1/skills/:key
PATCH  /api/v1/skills/:key
GET    /api/v1/skills/:key/validate
GET    /api/v1/skills/:key/files?path=...
PUT    /api/v1/skills/:key/files
POST   /api/v1/skills/:key/files
DELETE /api/v1/skills/:key/files?path=...&confirm=true
GET    /api/v1/projects
POST   /api/v1/projects                         # parentDir 可省略，使用默认项目根目录
POST   /api/v1/projects/import
GET    /api/v1/projects/:id
PATCH  /api/v1/projects/:id                     # 白名单字段；支持 name + syncIntroTitle
DELETE /api/v1/projects/:id?confirm=true        # 只移除注册；legacy deleteMetadata=true 走清理流程
GET    /api/v1/projects/operations
POST   /api/v1/projects/operations/recover      # 可选 { projectId }
GET    /api/v1/projects/leftovers
DELETE /api/v1/projects/leftovers/:id?confirm=true
POST   /api/v1/projects/:id/move/preview
POST   /api/v1/projects/:id/move                # { targetParent, folderName, confirm: true, sync? }
POST   /api/v1/projects/:id/relocate/preview
POST   /api/v1/projects/:id/relocate            # { path, confirm: true, sync? }
POST   /api/v1/projects/:id/clean/preview
POST   /api/v1/projects/:id/clean               # { confirm: true }；清理托管配置 + .writ 进回收站
GET    /api/v1/projects/:id/overview
GET    /api/v1/projects/:id/intro
PUT    /api/v1/projects/:id/intro
POST   /api/v1/projects/:id/intro/validate
GET    /api/v1/projects/:id/skills
PUT    /api/v1/projects/:id/skills              # { activeSkillIds: string[], sync?: boolean }
POST   /api/v1/projects/:id/skills/preset
GET    /api/v1/projects/:id/skills/preview
POST   /api/v1/projects/:id/skills/sync
POST   /api/v1/projects/:id/skills/verify       # 可选 { deep, model }，默认静态
GET    /api/v1/usage
GET    /api/v1/usage/skills/:id
POST   /api/v1/usage/refresh
POST   /api/v1/usage/scan
GET    /api/v1/usage/status
DELETE /api/v1/usage/history?confirm=true
GET    /api/v1/settings                         # token 打码为 ***
PATCH  /api/v1/settings                         # 含 projects.defaultRoot、injection.*；拒绝 api.*；未知字段会被拒绝
GET    /api/v1/intro/template
GET    /api/v1/opencode/status
GET    /api/v1/injection/status
POST   /api/v1/injection/repair
POST   /api/v1/injection/sync
POST   /api/v1/injection/restart-opencode?confirm=true
POST   /api/v1/injection/remove-plugin?confirm=true
GET    /api/v1/default-skills
PUT    /api/v1/default-skills                   # { defaultSkillIds: string[] }
GET    /api/v1/db/info
POST   /api/v1/db/backup
POST   /api/v1/db/check
POST   /api/v1/db/vacuum
GET    /api/v1/skill-backups
POST   /api/v1/skill-backups
GET    /api/v1/skill-backups/:id
POST   /api/v1/skill-backups/import
POST   /api/v1/skill-backups/:id/restore
POST   /api/v1/skill-backups/:id/export         # { targetPath, overwrite? }，默认拒绝覆盖已有 zip
DELETE /api/v1/skill-backups/:id?confirm=true
GET    /openapi.json                            # 公开
GET    /health                                  # 公开
GET    /api/v1/openapi.json                     # 需 Bearer
```

## 项目结构

```
src/
├─ core/      # 技能扫描/统一目录、编辑、项目、介绍、注入式激活、OpenCode 交互、用量索引、技能备份、数据库
├─ main/      # Electron 主进程、IPC、REST API、文件监听、后台任务、资源采样
├─ preload/   # contextBridge 暴露的 typed API
├─ renderer/  # React 界面、默认技能页、用量统计页、数据管理页、资源页与技能详情页签
├─ cli/       # CLI + MCP server
└─ shared/    # 共享类型与 IPC 契约
tests/        # Vitest 单元测试
docs/         # 用户指南、介绍格式、AI 提示词
resources/    # 模板与运行时资源
build/        # 打包图标
release/      # 本地构建产物（不提交）
```

## 开发与测试

```powershell
npm run typecheck
npm test
npm run build
npm run dist
node dist/cli/writ.cjs doctor
```

更完整的 Playwright/API/MCP 冒烟脚本属于本地开发辅助，不包含在发布仓库快照中；需要时可在开发环境自行补充。

## 当前限制

- 安装包未签名，Windows SmartScreen 可能提示
- 不执行技能脚本；脚本编辑后需在 OpenCode/终端里运行
- 不提供技能市场、拖拽排序、云同步
- 内置、MCP、第三方插件与文件技能统一由默认技能/项目注入集合控制，不再单独区分“允许内置技能”或严格模式；MCP 离线时只保留缓存并标记不可用；插件归属无法精确匹配本地路径时只能推断
- 技能注入依赖羽书安装的 OpenCode 全局注入插件；状态文件缺失、损坏或版本不匹配时插件会 fail-open（不过滤）并在设置页、默认技能页和 `writ doctor` 报告；该机制不是安全沙箱，隐藏技能不等于阻止模型通过 shell/read 访问磁盘文件
- MCP 技能解析器可能先触发一次 skills/get 再被权限 hook 拦截（不返回正文）；技能可见性仍建议用深度验证复核
- 深度验证会创建一个 OpenCode 会话，依赖 OpenCode 服务和免费模型可用
- 用量统计读取 OpenCode 内部会话表；OpenCode 升级改表时会降级为“不支持”
- 用量统计只能看到工具级文件访问，技能正文内嵌内容不产生文件级记录；本地索引只保存技能内派生路径，不保存完整命令
- 语义化版本升级时的数据迁移会重建 `usage_file_touches` 派生表并触发下一次扫描重算文件明细；数据库 schema v5 增加用量聚合覆盖索引，迁移先处理 v3 旧表再建索引，不索引旧表缺失列；schema v6 新增 `skill_classifications` 独立分类表（不写 SKILL.md、不依赖缓存表），历史调用事件不因源库 rowid 下降而自动删除；schema v7 新增 `usage_episodes`/`usage_episode_dirty`（触发器自动登记脏分组）、`skill_maintenance_events`、`skill_reputation`、`skill_evaluations`、`injection_rules` 及应用/豁免表，迁移同时归并已知方向别名并从旧事件回填回合
- 技能等级与分级是羽书本地元数据：等级只按累计使用回合派生、不落库、不排名；分级/方向/场景可人工修改，老技能补录不覆盖已有记录；分类随 `writ.db` 数据库备份走，技能 zip 备份不含分类；自动启用/注入规则默认空、需预览并显式启用，只自动加入、不删除手动项，手动移出记豁免，不自动重启 OpenCode
- 人工口碑与模型评鉴只在本地数据库：模型评鉴必须显式确认，临时快照用后清理，不自动修改分类、启用或注入，也不随分类导出文件迁移
- 资源页中的项目资源是按命令行路径的近似归属，不提供 cgroup 式精确核算；无权限进程只显示受限/无权限
- 资源页只读，不提供结束进程、调整优先级或按需提权
- 目前只在 Windows 11 上完成实测；资源采集器使用 PowerShell 5.1 与 Windows 10/11 可用的标准 CIM 类，但未在 Windows 10 实机单独验证

## 文档

- [使用指南](docs/USER_GUIDE.md)
- [项目介绍格式](docs/INTRO_FORMAT.md)
- [AI 提示词](docs/AI_PROMPTS.md)
- [注入式技能管理（0.7）](docs/development/INJECTION_MANAGEMENT_0.7.md)
- [技能等级与分级设计](docs/development/SKILL_LEVEL_AND_CLASSIFICATION.md)
- [审查决策记录](docs/development/REVIEW_DECISIONS_2026-12.md)
- `resources/templates/intro.schema.json`

## License

MIT
