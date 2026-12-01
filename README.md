# 羽书

本地优先的 Windows 桌面应用，用来管理 OpenCode 技能与项目。

它解决的核心问题不是“技能太多”，而是 **OpenCode 默认会把所有技能都列给模型**。羽书给每个项目维护一份技能激活列表，把未激活技能写成项目 OpenCode 配置里的 `skill.use` deny 策略，让它们真正从模型可用列表中消失。比如在真实项目里，`assignment-delivery-package` 不会再被模型当成当前任务。

## 项目现状

当前是 **v0.5.1**，已经完成并在 Windows 11 上实测：

- OpenCode 2.4.2 + Node.js 24
- 技能扫描：全局、项目、兼容目录、OpenCode 内置技能
- 技能标题与目录分离：卡片显示中文标题，目录/技能 ID 保持英文
- 技能矩阵、独立详情页、提示词/代码工具编辑、备份/回收站
- 技能创建：一次写入正文、脚本和参考文件；项目技能默认激活
- 技能静态检查：空正文、占位内容、失效引用、未说明脚本、绝对路径和疑似密钥
- 技能用量统计：调用次数、按文件的读取/搜索/脚本访问
- 本地 SQLite 索引：用量增量扫描、启动缓存、数据管理页
- 技能备份：全局/项目归档、导入、导出、恢复到 OpenCode 技能目录
- 项目创建/导入、项目介绍、按项目类型预设激活
- 写入项目 OpenCode `skill.use` policies，支持预览 diff
- 静态策略检查 + 免费模型深度验证
- CLI、MCP、本地 REST API
- 自定义背景（纯色/渐变/图片），主题色可从背景自动提取
- NSIS 安装包 + 便携版

尚未包含：

- 技能市场、拖拽排序、云同步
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

### 从源码运行

需要：Windows 10/11、Node.js 22.12+、OpenCode 2.2.3+。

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
4. 进入项目 → “技能”，单击卡片选中，双击激活/取消；约 700ms 后自动同步到 OpenCode。
5. 点“预览 diff”核对将写入的配置；点“策略检查”做静态校验；点“深度验证”调用免费模型确认真实可见列表。
6. 在“概览”生成或编辑项目介绍；保存后 `.writ/intro.json` 和 `.writ/PROJECT.md` 一起更新。
7. 在“用量统计”查看技能调用次数、模型/用户来源和技能内文件访问；数据来自本机 OpenCode 会话库，只读。
8. 在“设置”安装 CLI / MCP，或复制 API token 给其他工具。

### 技能激活如何生效

项目配置示例：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "policies": [
    { "action": "skill.use", "resource": "assignment-delivery-package", "effect": "deny" },
    { "action": "skill.use", "resource": "md-exam-to-docx", "effect": "deny" }
  ],
  "instructions": [".writ/PROJECT.md"]
}
```

- 默认模式：为每个未激活的文件技能写一条 `deny`，不 deny `*`，避免误伤内置技能。
- 严格模式：先 `deny *`，再 allow 已激活技能和允许的内置技能。
- 目标文件优先使用已记录路径，其次 `.opencode/opencode.jsonc`、`.opencode/opencode.json`、`opencode.jsonc`、`opencode.json`，都没有则创建 `.opencode/opencode.json`。
- 写入前备份，使用 `jsonc-parser` 保留注释和无关字段。
- `skill.use` 是 OpenCode 2.2.3+ 的 policies；如果全局配置里有更宽的 `skill.use allow`，可能会覆盖项目 deny，应用会提示，深度验证也会发现。

## 它是怎么工作的

```
Renderer: React + TypeScript + Tailwind + Motion
        │ typed IPC
Electron main
  ├─ core: 技能扫描 / 编辑 / 备份
  ├─ core: 项目 / 介绍 / 激活同步
  ├─ core: OpenCode 配置合并与验证
  ├─ core: 技能用量统计（只读 OpenCode 会话库 + 本地增量索引）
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
- OpenCode 内置技能：通过本机 OpenCode API `/api/skill` 获取

扫描规则：

- 目录形式的技能：`<id>/SKILL.md`，最多向下搜索 6 层
- 文件形式的技能：源根目录下的 `*.md`
- 跳过隐藏目录、`node_modules`、`.git` 等
- 同 ID 技能按来源优先级判定 winner，其余标记“被覆盖”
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

`files.json` 是 `[{ "path": "scripts/check.py", "content": "..." }]`。创建在临时目录完成后再整体写入，失败不会留下半个技能；项目技能默认加入 `activeSkillIds` 并同步 policies，可用 `--no-activate` 或 `activate: false` 关闭。

创建或编辑后可以检查：

```sh
writ skills validate <key> --project <project>
```

MCP 对应 `validate_skill`，检查空正文、占位内容、失效的 `references/`/`examples/`/`assets/` 引用、未在正文说明的顶层脚本、绝对路径和疑似密钥。检查只读，不执行脚本。

### 3. 项目与激活

项目元数据保存在 `<项目>/.writ/project.json`：

- `activeSkillIds`：当前项目激活的技能
- `projectType`：`real` / `coursework` / `experiment` / `other`
- `includeBuiltins`、`strictSkills`、`syncEnabled`、`injectIntro`

激活操作会触发同步，把未激活技能写成项目 OpenCode `policies`。同步状态记录在 `.writ/config-sync.json`，包括目标配置、托管 policies、上次同步/验证时间。

### 4. 静态检查与深度验证

- **策略检查（静态）**：读取项目配置，确认每个未激活技能最后命中的是 `deny`；同时检查全局/根配置是否有更宽的 `allow`。不启动模型。
- **深度验证**：调用免费模型 `opencode-go/hy4-flash-free`，在项目目录创建 OpenCode 会话，让模型列出真实可见的技能 ID，再与期望列表比对。会创建一个 OpenCode 会话，详见下面的敏感操作说明。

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
- 自动模式从背景提取种子色，在 OKLCH 空间派生强调色、面板和文字色，并检查对比度；灰度图片自动回退到经典主题

背景修改会即时预览，点击“保存设置”后写入配置。图片只在本机处理，不上传。

## 敏感操作与自动化边界

羽书是本地工具，但涉及文件读写、OpenCode 配置修改和可选的模型调用。下面把所有自动化/敏感操作写清楚。

| 操作 | 触发方式 | 需要什么 | 作用范围 | 是否联网/调模型 |
|---|---|---|---|---|
| 技能扫描 | 启动、手动刷新、文件变化 | 本地文件系统 + 本机 OpenCode 服务 | 读取全局/项目技能目录、`opencode.json(c)` 的 `skills` 路径、`SKILL.md` 元数据/正文 | **不调模型、不联网** |
| 技能用量统计 | 打开“用量统计”、刷新、CLI/MCP/API | 本机 OpenCode 会话库 | 只读 `opencode.db` 中的技能 ID、文件路径、时间、项目；不读提示词正文/工具输出 | **不调模型、不联网** |
| 激活同步 | 点击卡片/保存设置后自动 | 项目路径 | 写项目 `.opencode/opencode.json(c)` 的 `policies`/`instructions`，写前备份 | 不调模型 |
| 项目介绍自动识别 | 手动点击 | 本地文件 | 读 README/package.json 等，生成草稿；不保存不写入 | 不调模型 |
| 深度验证 | 手动点击“深度验证” | OpenCode、免费模型、网络 | 在项目目录创建 OpenCode 会话，让模型列出可见技能 ID | **会调免费模型，可能发送项目上下文** |
| 本地 API | 外部客户端请求 | `127.0.0.1` + Bearer token | 技能/项目 CRUD、介绍、激活 | 本身不调模型 |
| MCP / CLI | 模型或用户调用 | 本机 Node/OpenCode | 读写技能、项目、介绍、激活 | 本身不调模型 |
| 安装 MCP | 设置页按钮 | 全局 `opencode.jsonc` | 写 `mcp.servers.writ`，写前备份 | 不调模型 |
| 安装 CLI | 设置页按钮 | 本地 AppData | 复制 CLI 到 `%APPDATA%\羽书\cli` | 不联网 |
| 文件监听 | 自动 | 本地文件系统 | 监听技能目录和项目 `.writ`/`.opencode` | 只读事件，不调模型 |
| 在 OpenCode 打开 | 手动点击 | 本机 PowerShell；可选 Windows Terminal | 在项目目录用 PowerShell 启动 `opencode`，优先 Windows Terminal 的 PowerShell 标签 | 由 OpenCode/用户控制 |

### 扫描技能：不调用模型

扫描是 **本地只读操作**：

- 只读取上述技能目录和 `opencode.json(c)`
- 调用本机 OpenCode API `GET /api/skill` 获取内置技能与注册信息
- 不调用 `opencode run`，不请求任何模型提供商
- 不上传文件；文件内容只在界面打开/编辑时读取

如果 OpenCode 服务未运行，文件技能仍可扫描；内置技能可能缺失，界面会显示 OpenCode 状态。

### 技能用量统计：本地索引 + 增量扫描

“用量统计”读取本机 OpenCode 的 SQLite 会话库（通常是 `~/.local/share/opencode/opencode.db`），把技能调用和文件访问写入羽书自己的 `writ.db`，聚合：

- 模型通过 `skill` 工具成功加载技能
- 用户在提示词里 `@技能`
- 技能目录内被 `read`/`edit`/`write`/`grep`/`glob`/`shell` 明确引用的文件

首次扫描会建立本地索引，使用分页读取并在界面显示进度；之后按 `rowid` 增量扫描，只处理新增行和未完成工具行，不再每次完整扫描 OpenCode 数据库。扫描在后台分页执行，不阻塞窗口。

统计只提取技能 ID、文件路径、时间、会话目录和项目；**不读取提示词正文或工具输出，不修改技能文件，不上传数据**。OpenCode 数据库以 SQLite 只读模式打开，并用 `call_id` 去重 fork 会话中的副本。

边界：

- 只是出现在“可用技能”列表不算调用
- 内置技能只有调用次数，没有文件明细
- `shell` 文件引用是尽力解析，界面会标“近似”
- OpenCode 升级导致表结构变化时，功能会显示“不支持”，不影响其他功能
- CLI 的 `usage` 命令需要 Node.js 22.13+（22.12 需要 `--experimental-sqlite`）；GUI 使用 Electron 自带 Node 24

### 数据管理与技能备份

侧边栏“数据管理”（`Ctrl+5`）展示：

- 本地数据库大小、WAL、表行数
- 用量索引状态、增量扫描/重建
- 技能备份列表：时间、类型、范围、技能数、大小
- 数据库备份、快速检查、VACUUM

技能备份支持：

- **备份技能**：把全局或项目技能打包到 `%APPDATA%\羽书\backups\skills`
- **导出备份**：另存为 `.zip`
- **导入备份**：先进入备份仓库，不直接写技能目录
- **恢复备份**：恢复到全局或项目 `.opencode/skills`，支持跳过/覆盖/重命名
- 覆盖前自动创建“恢复前”备份；删除技能前自动创建“删除前”备份

归档只包含文件技能，不包含 OpenCode 内置技能；项目配置和 `intro.json` 仍随项目目录保存。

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
- 如果项目上下文（`AGENTS.md`、项目介绍、技能正文等）包含密钥、内部地址或敏感业务信息，深度验证前应先清理，或只使用“策略检查”
- 不想联网/调模型时，不要点“深度验证”；静态检查不需要模型

### 本地 API / MCP / CLI 的权限范围

- 本地 API 只绑定 `127.0.0.1`，`/api/v1/*` 需要 Bearer token；token 在设置页可查看/复制/轮换
- 持有 token 的客户端可以调用技能/项目 CRUD、介绍、激活等接口；不要把 token 暴露给不可信页面或脚本
- MCP 通过 stdio 运行（`writ mcp`），由 OpenCode 启动；工具拥有当前用户对本机技能/项目文件的读写权限
- CLI 同样以当前用户权限读写技能/项目
- 应用不会执行技能脚本；脚本是否运行由 OpenCode/终端决定
- 安装 MCP 会修改全局 `~/.config/opencode/opencode.jsonc`（写前备份）；安装 CLI 会写 `%APPDATA%\羽书\cli`

## 数据位置

```
%APPDATA%\羽书\
├─ data\writ.db      # 本地数据库：设置、项目缓存、用量索引、备份索引
├─ config.json            # API token、默认值、外观配置（数据库镜像）
├─ projects.json          # 项目索引（数据库镜像）
├─ backgrounds\           # 自定义背景（归一化后的 WebP）
├─ backups\
│  ├─ skills\             # 技能备份 zip
│  └─ db\                 # 数据库备份
├─ trash\                 # 删除的技能/文件
├─ logs\                  # 应用日志
└─ cli\                   # 安装的 CLI

OpenCode 数据（羽书只读）：
~/.local/share/opencode/
├─ opencode.db            # 会话数据库；用量统计从这里读取
├─ opencode.db-wal
└─ log\                   # OpenCode 日志

<项目>\
├─ .writ\
│  ├─ project.json        # 项目元数据、激活列表
│  ├─ intro.json          # 项目介绍
│  ├─ PROJECT.md          # 从 intro.json 生成，供 OpenCode instructions
│  └─ config-sync.json    # 由羽书管理的策略记录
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
writ skills validate <key> [--project <project>]
writ skills trash <key> --confirm
writ projects list
writ projects import D:\path\to\project --type real
writ projects create D:\path\to\parent project-name --type coursework
writ projects update [project] --type real --include-builtins true --strict false
writ projects remove [project] --confirm
writ skills-active [project] --set id1,id2 [--no-sync]
writ intro get [project]
writ intro set [project] --file intro.json
writ intro template
writ intro detect [project] [--save]
writ preview [project]
writ sync [project]
writ verify [project] [--deep] [--model opencode-go/hy4-flash-free]
writ usage [--days 30] [--project <idOrPath>] [--skill <id>] [--refresh] [--rebuild] [--json]
writ usage-status [--json]
writ backup create [--scope global|project] [--project <idOrPath>] [--include-compat] [--note <text>]
writ backup list [--json]
writ backup restore <id> [--target global|project] [--conflict skip|overwrite|rename] [--dry-run] [--yes]
writ backup export <id> <path>
writ backup import <path>
writ db info|backup|check|vacuum|clear-usage
writ doctor
writ mcp
```

`--json` 可用于所有读取类命令，方便模型/脚本解析。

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

工具：`list_skills`、`get_skill`、`validate_skill`、`update_skill`、`read_skill_file`、`write_skill_file`、`create_skill`、`list_projects`、`get_project`、`create_project`、`import_project`、`update_project_settings`、`get_project_intro`、`set_project_intro`、`validate_project_intro`、`get_project_skills`、`set_project_skills`、`sync_project_skills`、`verify_project_skills`、`get_skill_usage`、`get_usage_status`、`scan_usage`、`get_database_info`、`list_skill_backups`、`create_skill_backup`、`restore_skill_backup`、`export_skill_backup`、`import_skill_backup`、`delete_skill_backup`、`get_current_project`。

`create_skill` 支持 `body`、`files`、`activate`；项目技能默认激活。`validate_skill` 只做静态检查，不执行脚本。

MCP 通过 stdio 运行，不要求桌面应用一直打开；但它需要本机 Node 和已安装的 CLI。

## 本地 API

- 默认 `http://127.0.0.1:47831`，只绑定 localhost
- `/health` 不需要 token；`/openapi.json` 可公开访问
- `/api/v1/*` 需要 `Authorization: Bearer <token>`
- token 在设置页查看/复制/轮换
- 端口被占用时自动尝试后续端口，并把实际端口写回配置

主要路由：

```
GET    /api/v1/skills
POST   /api/v1/skills
GET    /api/v1/skills/:key
PATCH  /api/v1/skills/:key
GET    /api/v1/skills/:key/validate
GET    /api/v1/projects
POST   /api/v1/projects/import
GET    /api/v1/projects/:id/overview
GET    /api/v1/projects/:id/intro
PUT    /api/v1/projects/:id/intro
GET    /api/v1/projects/:id/skills
PUT    /api/v1/projects/:id/skills
GET    /api/v1/projects/:id/skills/preview
POST   /api/v1/projects/:id/skills/sync
POST   /api/v1/projects/:id/skills/verify
GET    /api/v1/usage
GET    /api/v1/usage/skills/:id
POST   /api/v1/usage/refresh
POST   /api/v1/usage/scan
GET    /api/v1/usage/status
DELETE /api/v1/usage/history?confirm=true
GET    /api/v1/db/info
POST   /api/v1/db/backup
POST   /api/v1/db/check
POST   /api/v1/db/vacuum
GET    /api/v1/skill-backups
POST   /api/v1/skill-backups
GET    /api/v1/skill-backups/:id
POST   /api/v1/skill-backups/import
POST   /api/v1/skill-backups/:id/restore
POST   /api/v1/skill-backups/:id/export
DELETE /api/v1/skill-backups/:id?confirm=true
```

## 项目结构

```
src/
├─ core/      # 技能扫描、编辑、项目、介绍、激活、OpenCode 交互、用量索引、技能备份、数据库
├─ main/      # Electron 主进程、IPC、REST API、文件监听、后台任务
├─ preload/   # contextBridge 暴露的 typed API
├─ renderer/  # React 界面、用量统计页、数据管理页与技能详情页签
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
- 不提供 zip 导入导出、技能市场、拖拽排序、云同步
- 内置技能由项目统一开关控制，不能单独切换
- 深度验证会创建一个 OpenCode 会话，依赖 OpenCode 服务和免费模型可用
- 用量统计读取 OpenCode 内部会话表；OpenCode 升级改表时会降级为“不支持”
- 用量统计只能看到工具级文件访问，技能正文内嵌内容不产生文件级记录
- 项目级 `policies` 可能被全局 `policies` 覆盖；应用会提示，请用深度验证复核
- 目前只在 Windows 11 上完成实测

## 文档

- [使用指南](docs/USER_GUIDE.md)
- [项目介绍格式](docs/INTRO_FORMAT.md)
- [AI 提示词](docs/AI_PROMPTS.md)
- `resources/templates/intro.schema.json`

## License

MIT
