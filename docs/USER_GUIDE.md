# 羽书使用指南

羽书是一个 Windows 桌面应用（Electron + React），用于统一管理本机 OpenCode 技能与项目。它本地优先、无遥测；技能与核心逻辑共用一套代码，应用、CLI 和 MCP 调用的是同一份实现。当前版本 0.5.1。

> 安全边界：**扫描技能和用量统计不会调用模型**，只读本地技能目录、本机 OpenCode API 和 OpenCode 会话库；只有手动点击“深度验证”时会调用免费模型，并在项目目录创建 OpenCode 会话。完整的敏感操作、联网/模型调用范围和自动化说明见项目根目录 `README.md` 的“敏感操作与自动化边界”章节。

> 从旧版本升级：新版使用独立安装标识，请先卸载旧版；首次启动会把旧数据目录复制到 `%APPDATA%\羽书`，旧目录保留。旧项目里的 `.skilldeck` 仍可读取，首次保存或同步后生成 `.writ`。旧 `skilldeck` 命令不再提供，统一使用 `writ`。

## 1. 首次启动

1. 启动应用后，左侧分为“技能矩阵”“项目”“用量统计”“设置”几个入口。
2. 首次会扫描技能来源：
   - 全局技能：`~/.config/opencode/skills`（若设置 `XDG_CONFIG_HOME` 则为其下的 `opencode/skills`）；
   - 兼容来源：`~/.claude/skills`、`~/.agents/skills`；
   - 项目技能：每个项目的 `.opencode/skills`；
   - OpenCode 内置（builtin）技能，以及与技能相关的配置项。
3. 到“设置”页查看 **OpenCode** 状态：是否找到可执行文件、版本、后台服务是否运行。同步策略和深度验证需要可用的 OpenCode；找不到时可确认它已在 PATH 中，或用环境变量 `WRIT_OPENCODE_BIN` 指定路径。
4. 应用数据默认放在 `%APPDATA%\羽书`（可用 `WRIT_HOME` 覆盖），其中包含 `config.json`、`projects.json`、`backups/`、`trash/`、`logs/`、`cli/`。在“设置 → 数据与备份”可“打开数据目录”。

本地 API 默认启用，绑定 `127.0.0.1`，默认端口 47831，访问 `/api/v1/*` 需要 Bearer token（在设置页可查看/复制/轮换）。`/health` 不需要 token，`/openapi.json` 可打开 API 文档。若端口被占用，应用会尝试后续最多 12 个端口，并把实际端口写回配置；设置页的“实际监听”显示当前地址。

## 2. 技能矩阵

“技能矩阵”页展示扫描到的所有技能卡片，支持：

- 按名称、ID、description、来源搜索；
- 按范围筛选：全部 / 内置(builtin) / 全局(global) / 项目(project) / 兼容(compat) / 自定义(custom)；
- “只看问题”筛出带警告的技能；
- “重新扫描”刷新列表；
- “新建技能”：填写小写 kebab-case ID（如 `my-skill`，同时决定技能目录名）、中文技能标题、description，选择位置（全局或某个项目）与模板（空白 / 代码审查 / 文档 / 数据处理）。创建会生成 `<id>/SKILL.md` 以及 `scripts/`、`references/`、`examples/` 目录。项目技能默认勾选“创建后立即激活”，创建后会加入 `activeSkillIds` 并同步 OpenCode policies；取消勾选则只创建文件，之后在技能详情页手动启用。
- 如果技能自带脚本，脚本放在 `scripts/` 等目录，不会自动变成 OpenCode 工具；必须在 `SKILL.md` 里写清楚调用命令、参数、输入输出和示例。羽书只做静态检查，不执行脚本。

技能标题（frontmatter `name`）只影响显示，目录名和技能 ID 不变；标题可以用中文，调用和管理仍按 ID。内置技能由羽书映射中文标题，不改 OpenCode 自带文件。

卡片上的标记含义：`被覆盖`（shadowed）、`未注册`、`不自动展示`、`警告数`、`累计调用次数`。单击卡片选中，双击进入独立技能详情页；左上角“技能矩阵”可返回，搜索、筛选和滚动位置会保留。详情页包含五个标签页：

- **提示词**：编辑 frontmatter（技能标题、description、是否自动展示给模型、license、compatibility），编辑 SKILL.md 正文；正文有“提示词”/“原文”模式和 Markdown 预览；
- **代码工具**：列出 `scripts/` 等代码文件，可新建、查看、编辑、删除（移入回收站）；
- **参考与资源**：查看 `references/`、`examples/`、`assets/` 等文件；
- **技能信息**：查看 frontmatter JSON 与文件清单；
- **用量**：查看该技能的总调用、模型加载、用户 @ 提及、技能内文件访问和项目分布。

所有写入都会先备份原文件；删除类操作会把文件或整个技能移入羽书回收站，而不是立即永久删除。应用不执行技能里的脚本，二进制文件也不在应用内预览（可“打开目录”在系统里查看）。

## 3. 项目：创建与导入

“项目”页提供两个入口：

- **导入项目**：选择或输入一个已有文件夹，可指定显示名称（默认用文件夹名）与项目类型。导入只在该文件夹写入 `.writ/project.json` 和介绍草稿，**不会移动、复制或删除源码**。
- **新建项目**：选择父目录并填写项目名，创建空文件夹；默认会写入一个 `README.md`，并生成项目元数据与介绍草稿。

项目卡片显示：项目类型、同步状态、激活技能数，以及“介绍完整度”进度条；路径不存在时显示“路径丢失”标记。点击卡片进入项目页。项目页顶部有“打开文件夹”“在 OpenCode 打开”“编辑介绍”按钮。“在 OpenCode 打开”会在项目目录用 PowerShell 启动 `opencode`，优先使用 Windows Terminal 的 PowerShell 标签；未安装 Windows Terminal 时打开独立 PowerShell 窗口。

从项目页“设置 → 危险区域”可“从项目列表移除”，只移除注册信息，不删除源码。

## 4. 项目类型预设

项目类型有四种，决定新建/导入时默认激活哪些技能，以及 `PROJECT.md` 里的“工作上下文”提示：

| 类型 | 说明 |
| --- | --- |
| `real` 实际项目 | 默认只激活项目本地技能，不套用作业交付流程；`PROJECT.md` 会提示不要使用作业/报告/展板/提交包类流程，除非已明确激活这类技能。 |
| `coursework` 课程作业 | 默认激活项目本地技能，外加 ID/名称/描述里匹配作业、实验、报告、交付、PPT、展板、竞赛、文创等关键词的技能。 |
| `experiment` 实验项目 | 默认只激活项目本地技能，适合算法/实验代码。 |
| `other` 其他 | 不自动添加任何全局技能。 |

在项目页“技能”标签点击“应用项目类型预设”可按当前类型重新计算并激活技能；创建/导入项目时也会自动应用预设，并在同步开启时写入配置。

## 5. 技能激活、同步与预览

项目页“技能”标签是激活中心：

- 点击技能卡片切换激活状态；内置技能单独由“允许 OpenCode 内置技能”复选框控制，不在卡片里切换。
- “全部激活文件技能 / 清空文件技能”批量操作文件类技能；内置技能由右侧复选框单独控制。
- 勾选“激活”后约 700ms 会自动同步；也可点“同步”立即写入。
- 项目“设置”标签里还有：允许内置技能、严格模式、同步到 OpenCode、注入项目介绍。

**同步**会把激活状态写成项目 OpenCode 配置文件里的 `skill.use` policies：

- 默认（非严格）模式：为每个未激活技能写入 `deny`。
- 严格模式：先写一条 `deny *`，再为已激活技能（以及允许时的内置技能）写 `allow`。
- 目标配置文件优先复用已记录的路径，否则依次探测 `.opencode/opencode.jsonc`、`.opencode/opencode.json`、`opencode.jsonc`、`opencode.json`，都没有则创建 `.opencode/opencode.json`。写入前会备份原文件，并用 jsonc-parser 保留文件里的注释和无关字段。
- 开启“注入项目介绍”且存在介绍时，会把 `.writ/PROJECT.md` 路径加入配置的 `instructions`。

**预览 diff**：点“预览 diff”显示即将写入配置的 before/after 差异（CLI 为 `writ preview [project]`），写入前可先核对。

## 6. 验证：策略检查与深度验证

在“技能”标签的状态栏有两个按钮：

- **策略检查**：静态读取项目配置，确认每个未激活技能最终命中的是 `deny`；同时检查全局 OpenCode 配置和项目根目录其它 `opencode.json(c)` 里是否有更宽的 `allow` 把技能重新放行。不启动模型会话。
- **深度验证**：调用免费模型 `opencode-go/hy4-flash-free` 在目标项目目录列出当前会话里真实可见的技能 ID，再与期望列表比对，报告“未激活但仍可见”和“已激活但模型未列出”的技能。它会创建一个 OpenCode 会话，依赖 OpenCode 已安装且模型可用。默认模型可通过 `WRIT_VERIFY_MODEL` 或 CLI `--model` 覆盖。

状态栏还会显示最近同步/验证时间、目标配置路径，以及模型可见技能列表。若提示“仍有未激活技能可见”，常见原因是全局 policy 覆盖或 OpenCode 尚未重载，可先用策略检查定位，再用深度验证复核。

## 7. 项目介绍

项目页“概览”标签展示由 `.writ/intro.json` 渲染的项目首页。可以：

- “自动识别生成”：根据项目文件推测技术栈、目录、快速开始等，生成草稿供检查；
- “编辑介绍”：在表单或 JSON 模式编辑，支持“复制 AI 提示词”交给模型生成，也可 JSON 粘贴；保存前会校验；
- 保存介绍会同时更新 `.writ/intro.json` 与 `.writ/PROJECT.md`；若项目同步开启，还会顺带同步 OpenCode 配置。

介绍格式、字段、枚举与规则见 `docs/INTRO_FORMAT.md`；可复制提示词见 `docs/AI_PROMPTS.md`。模板文件在 `resources/templates/`。

## 8. 用量统计

侧边栏“用量统计”（`Ctrl+4`）读取本机 OpenCode 的 SQLite 会话库，并把结果写入羽书自己的本地数据库，展示：

- **技能调用**：模型通过 `skill` 工具成功加载，或用户在提示词里 `@技能`；仅出现在可用列表不算调用。
- **来源拆分**：模型加载 / 用户 @ 提及。
- **文件访问**：技能目录内被 `read`、`edit`、`write`、`grep`、`glob` 或 `shell` 命令明确引用的文件；`shell` 为近似解析，会显示“近似”标记。
- **筛选**：全部 / 7 天 / 30 天 / 90 天；按项目过滤；按调用次数、文件数或最近使用排序。
- **项目分布**：每个技能主要被哪些项目使用。

首次打开会建立本地索引，界面显示扫描阶段、已处理行数、百分比和预计剩余时间；之后只按 `rowid` 增量扫描新增行和未完成工具行，不再每次完整扫描 OpenCode 数据库。扫描分页执行，窗口保持可操作；可以取消，下次从最后提交的位置继续。

技能详情页的“用量”标签展示单个技能的总调用、来源、文件明细和最近使用时间；打开过用量统计后，技能卡片会显示累计调用次数徽标。

数据来源与边界：

- 默认读取 `~/.local/share/opencode/opencode.db`（可用 `OPENCODE_DB` 覆盖；也支持 channel 数据库）。
- OpenCode 数据库始终以 SQLite 只读模式打开；羽书只写自己的 `data/writ.db`，不修改技能文件，不上传数据。
- 只提取技能 ID、文件路径、时间、会话目录和项目；**不读取提示词正文或工具输出**。
- fork 会话复制的同一 `call_id` 会去重。
- 内置技能只有调用次数，没有文件明细。
- 技能正文直接内嵌的文件内容不会产生文件级记录；只有实际工具访问才算。
- OpenCode 升级导致表结构变化时，页面会显示“不支持”，不影响其他功能。
- 设置页可关闭“允许读取 OpenCode 会话数据库”，默认开启；数据管理页可清除本地用量历史。

## 8.1 数据管理与技能备份

侧边栏“数据管理”（`Ctrl+5`）展示本地数据库大小、WAL、表行数、用量索引状态和技能备份列表。

技能备份：

- **备份技能**：把全局或指定项目的文件技能打包到 `%APPDATA%\羽书\backups\skills`；不含 OpenCode 内置技能。
- **导出备份**：把归档另存为 `.zip`。
- **导入备份**：选择外部 zip，先进入备份仓库，不直接写技能目录。
- **恢复备份**：恢复到全局或项目 `.opencode/skills`；支持跳过、覆盖或重命名。
- 覆盖前自动创建“恢复前”备份；删除技能前自动创建“删除前”备份。
- 恢复前可先“预览”，只显示将新增/覆盖/跳过的技能，不写文件。

## 8.2 背景与主题

设置页顶部“外观”可以自定义背景：

- 背景来源：无、纯色、渐变、图片。
- 选择图片后会缩放到最长边 2560，转为 WebP 存入 `%APPDATA%\羽书\backgrounds`；支持 PNG、JPEG、WebP、AVIF 和 GIF 首帧。
- 可调适配方式、模糊、遮罩、亮度和饱和度；预设“沉浸/均衡/清晰”可以快速切换。
- 主题色支持“跟随背景”“经典青色”“手动选色”。跟随背景会提取主色并在 OKLCH 空间生成整套深色主题，自动检查文字对比度；灰度图片会回退到经典主题。
- 修改会即时预览，点击“保存设置”后写入配置。移除背景或恢复默认外观后保存，旧背景文件会被清理。
- 图片和取色全部在本机完成，不上传。

## 9. API / CLI / MCP

在“设置”页：

- **CLI**：点“安装 CLI”把 `writ` 命令安装到本地目录，并显示/复制 CLI 路径。
- **MCP**：点“安装 MCP 到 OpenCode”写入 OpenCode 全局 MCP 配置；页面同时给出可手动粘贴的配置片段。MCP 以 stdio 方式运行（`writ mcp`）。CLI/MCP 与桌面应用是否打开无关，共用同一套 core。
- **API**：勾选“启用 API”，设置端口，复制 Bearer token；可轮换 token（旧 token 立即失效）。只允许本机 `127.0.0.1` 访问，带 `Origin` 头的浏览器跨域请求会被拒绝。

常用 CLI 命令：

```sh
writ skills list [project]            # 列出技能
writ skills show <key>                # 查看技能详情
writ skills create <id> --name ... --description ... [--scope global|project] [--project <path>] [--body-file <file>] [--files <json>] [--no-activate]
writ skills validate <key> [--project <project>]  # 静态检查，不执行脚本
writ skills update <key> --body-file <file> [--name ...] [--description ...]
writ skills trash <key> --confirm       # 移入回收站
writ projects list
writ projects import <path> [--type real|coursework|experiment|other]
writ projects create <parentDir> <name> [--type ...]
writ projects update [project] [--name ...] [--type ...] [--include-builtins true|false] [--strict true|false] [--sync true|false] [--inject-intro true|false]
writ projects remove [project] --confirm
writ skills-active [project] [--set id1,id2] [--no-sync]
writ intro get [project]
writ intro set [project] --file <文件.json>
writ intro template                   # 输出空白模板
writ intro detect [project] [--save]
writ preview [project]                # 查看配置 diff
writ sync [project]
writ verify [project] [--deep] [--model <模型>]
writ usage [--days 30] [--project <idOrPath>] [--skill <id>] [--refresh] [--rebuild] [--json]
writ usage-status [--json]
writ backup create [--scope global|project] [--project <idOrPath>] [--include-compat]
writ backup list [--json]
writ backup restore <id> [--target global|project] [--conflict skip|overwrite|rename] [--dry-run] [--yes]
writ backup export <id> <path>
writ backup import <path>
writ db info|backup|check|vacuum|clear-usage
writ doctor                           # 环境诊断
writ mcp                              # 启动 MCP stdio 服务器
```

MCP 提供的主要工具：技能类 `list_skills` / `get_skill` / `validate_skill` / `update_skill` / `read_skill_file` / `write_skill_file` / `create_skill`；项目类 `list_projects` / `get_project` / `create_project` / `import_project` / `update_project_settings` / `get_current_project`；介绍类 `get_project_intro` / `set_project_intro` / `validate_project_intro`；激活类 `get_project_skills` / `set_project_skills` / `sync_project_skills` / `verify_project_skills`；用量与数据类 `get_skill_usage` / `get_usage_status` / `scan_usage` / `get_database_info` / `list_skill_backups` / `create_skill_backup` / `restore_skill_backup` / `export_skill_backup` / `import_skill_backup` / `delete_skill_backup`。破坏性操作（删除/移入回收站/恢复覆盖）需要用户明确确认。

## 10. 备份与恢复

- 每次修改技能文件、创建/覆盖技能文件或写入 OpenCode 配置前，都会把原文件备份到数据目录的 `backups/`。
- “设置 → 数据与备份”可配置“备份保留天数”（默认 14）和“每个文件最大版本数”（默认 30），点“清理过期备份”按策略清理；也可“打开数据目录”手动查看。
- “数据管理 → 技能备份”提供整技能归档：备份技能、导出 zip、导入 zip、恢复到全局/项目技能目录；覆盖前会自动创建恢复前备份。
- “数据管理 → 数据库维护”可备份 `writ.db`、快速检查、VACUUM；数据库备份在 `backups/db`。
- 删除文件/技能走 `trash/`，不是直接永久删除。
- 需要恢复单个文件时，从 `backups/` 或 `trash/` 找到对应文件复制回原路径，然后在应用里“重新扫描”刷新状态。

## 11. 故障排查

- **找不到 OpenCode**：确认 `opencode` 在 PATH 中，设置页能看到版本/服务状态；必要时设置 `WRIT_OPENCODE_BIN`。深度验证还会检查后台服务与模型是否可用。
- **技能仍可见**：先用“策略检查”看是否有全局 policy 覆盖或项目其它配置里的 `allow`；再用“深度验证”看模型真实列表。也可能是 OpenCode 尚未重载配置。
- **技能没有被模型列出**：检查 description 是否为空或过于宽泛、`autoinvoke` 是否被关闭，以及技能是否处于“未注册 / 被覆盖”状态。
- **介绍显示不完整 / 有校验提示**：项目页会提示 `intro.json` 的校验问题；按 `docs/INTRO_FORMAT.md` 修正字段（尤其 `name` 非空、枚举取值、数组元素必填字段）。
- **用量统计显示“不可用”**：确认 OpenCode 至少运行过一次并生成了会话库；设置页“用量统计 → 检查数据源”会显示识别到的路径。若提示“不支持”，通常是 OpenCode 升级改了内部表结构，可先用 `writ usage --json` 确认；也可以到“数据管理 → 用量索引”点“重建索引”。
- **技能备份恢复失败**：先点“预览”确认目标目录和冲突策略；覆盖已有技能会自动创建恢复前备份。恢复只写 OpenCode 技能目录，不会修改项目配置或 `intro.json`。
- **数据库异常**：在“数据管理 → 数据库维护”先备份数据库，再点“检查”。需要压缩空间时用 VACUUM；不要直接删除 `data/writ.db`，否则会丢失本地用量索引和备份索引（技能文件仍在原目录）。
- **API 连不上**：确认 API 已启用，查看“实际监听”地址；请求 `/api/v1/*` 必须带 `Authorization: Bearer <token>`，且不能带 `Origin` 头。轮换 token 后旧 token 立即失效。
- **配置写入失败 / 解析错误**：目标 `opencode.json(c)` 若格式有误会报解析失败并给出偏移；先修正 JSON/JSONC 再重试同步。可用“预览 diff”确认改动内容。
- **路径丢失**：项目源码目录被移动或删除。更新项目路径或移除注册信息；从列表移除不会删除源码。
- **更多环境信息**：用“设置 → 诊断 → 运行诊断”或 `writ doctor` 查看版本、路径、OpenCode 状态与最近错误，并可复制诊断信息反馈问题。

## 12. 快捷键

| 操作 | 快捷键 |
|---|---|
| 返回 / 前进 | 鼠标侧键、`Alt+←` / `Alt+→`、左侧栏返回/前进按钮 |
| 打开技能详情 | `Enter` 或双击技能卡片 |
| 选中卡片 | 单击、`Space`、`↑↓←→`（卡片间移动） |
| 激活 / 取消项目技能 | 双击、`Enter`、`Space` |
| 聚焦技能搜索 | `Ctrl+F` 或 `/` |
| 重新扫描技能 | `F5` 或 `Ctrl+R`（不会整页重载） |
| 技能矩阵 / 项目 / 设置 | `Ctrl+1` / `Ctrl+2` / `Ctrl+3` |
| 用量统计 | `Ctrl+4` |
| 数据管理 | `Ctrl+5` |
| 打开设置 | `Ctrl+,` |
| 关闭详情 / 返回技能矩阵 | `Esc` |
