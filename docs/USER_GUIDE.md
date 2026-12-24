# 羽书使用指南

羽书是一个 Windows 桌面应用（Electron + React），用于统一管理本机 OpenCode 技能与项目。它本地优先、无遥测；技能与核心逻辑共用一套代码，应用、CLI 和 MCP 调用的是同一份实现。当前版本 0.8.1。

> 安全边界：**扫描技能和用量统计不会调用模型**，只读本地技能目录、本机 OpenCode API 和 OpenCode 会话库；只有手动点击“深度验证”或技能详情“评鉴 → 模型评鉴”并确认时才会调用模型；模型评鉴会在项目目录创建归档会话并发送临时技能快照。技能可见性由羽书安装的 OpenCode 全局注入插件按默认/项目注入集合控制；该机制不是安全沙箱，隐藏技能不等于阻止模型通过 shell/read 访问磁盘文件。完整的敏感操作、联网/模型调用范围和自动化说明见项目根目录 `README.md` 的“敏感操作与自动化边界”章节。

> 从旧版本升级：新版使用独立安装标识，请先卸载旧版；首次启动会把旧数据目录复制到 `%APPDATA%\羽书`，旧目录保留。旧项目里的 `.skilldeck` 仍可读取，首次保存或同步后生成 `.writ`。旧 `skilldeck` 命令不再提供，统一使用 `writ`。从 0.6 升级到 0.7 时，启动会自动把旧项目托管的 `skill.use` deny/allow 策略清理（备份后只移除羽书托管项，保留用户策略/注释与 `PROJECT.md` instructions），把旧 `includeBuiltins` 并入 `activeSkillIds`，并安装 `winged-writ-injection` 全局注入插件；旧“严格模式”开关被忽略。0.7.1 起插件会从普通 location 注册表移除未注入技能，使 TUI `@` 补全也只显示当前注入集合；0.7.2 修复插件 transform 与 OpenCode 内置 `config.skill` transform 的注册顺序竞争，所有项目 location 启动后都稳定只显示注入集合；升级后首次启动会自动更新已安装插件，并提示重启 OpenCode 共享服务后加载新版本（只绑定正在运行的共享服务 PID/启动时间，无法确认时保守提示）；统一目录通过 `injection-catalog-probe` 保留完整技能清单。0.7.3 修复复核问题：状态文件严格 fail-open 与转换 reload；重启检测绑定活跃共享服务 PID/启动时间，无法确认时保守提示；注入状态/配置写操作跨进程串行；CLI/MCP 首次写入前自动迁移；离线/部分失败按来源保留缓存并标记过期；验证负向结果持久化；移除插件需确认；日志轮转并脱敏路径；GUI/MCP 诊断读取历史错误；项目恢复失败时阻塞同项目写操作。0.7.4 按复核收口：CLI 默认技能原子并发更新，跨进程配置/注入状态锁与插件安装移除原子化，项目写后状态同步失败保留已提交状态并记录 sidecar/元信息错误；只读 CLI/MCP 不触发迁移，写入口/repair/GUI 启动执行幂等迁移；错误码补齐 4xx 与恢复阻塞 409；缓存按来源保留并修复 view 失败、malformed JSON、插件 skillIds 回填；日志含空格路径/历史日志二次脱敏；三端诊断统一 80 条；默认技能页外部变更冲突保护，设置页同步注入状态，窗口隐藏暂停文件监听。0.7.5 优化用量统计：增量指纹仅对 schema/文件身份/行锚点/page_count 缩小等异常保守重扫，普通源库增长不再误触发全量重扫；扫描页与重建交给后台 Worker，查询使用覆盖索引 SQL 聚合，清空历史后也会重置源状态以便下次同步恢复索引。0.8.0 新增技能等级与分级：等级只看累计调用次数、只升不降；`道/法/术/器/专` 单/双字分级表示适用半径，可配方向/场景并在详情或 MCP 人工修改；分类存本地 `writ.db`（schema v6），不写技能文件、不影响注入。0.8.1 把等级口径升级为累计使用回合（显式调用与 `read/grep/glob` 读用型访问按 15 分钟归并，`shell` 不计入等级；`edit/write` 与羽书内更新归入“打磨足迹”）；方向词表归并为 15 类 + 自定义别名映射，提示词升级到 v2；套印双字改为等大并排；新增五阁浏览页（`Ctrl+8`）、复杂筛选、适用半径尺、进度条/纹章动效与技能关系图谱；新增人工口碑、显式模型评鉴、自动启用/注入规则（需预览确认、只加不删手动项、手动移出记豁免）、跨机分类导出导入与 CLI/REST 分类写入；数据库升级到 schema v7。

## 1. 首次启动

1. 启动应用后，左侧分为“技能矩阵”“五阁”“项目”“默认技能”“用量统计”“数据管理”“资源”“设置”几个入口。
2. 首次会扫描技能来源：
   - 全局技能：`~/.config/opencode/skills`（若设置 `XDG_CONFIG_HOME` 则为其下的 `opencode/skills`）；
   - 兼容来源：`~/.claude/skills`、`~/.agents/skills`；
   - 项目技能：每个项目的 `.opencode/skills`；
   - OpenCode 内置、MCP 服务器与第三方插件/运行时技能：通过本机 OpenCode API `/api/skill`、`/api/plugin`、`/api/mcp` 刷新统一目录；离线 MCP 技能保留缓存并标记不可用/过期。
3. 到“设置”页查看 **OpenCode** 状态：是否找到可执行文件、版本、后台服务是否运行，以及“注入式技能管理”卡片的注入开关与插件状态。同步和深度验证需要可用的 OpenCode；找不到时可确认它已在 PATH 中，或用环境变量 `WRIT_OPENCODE_BIN` 指定路径。
4. 应用数据默认放在 `%APPDATA%\羽书`（可用 `WRIT_HOME` 覆盖），其中包含 `config.json`、`projects.json`、`opencode-injection.json`、`backups/`、`trash/`、`logs/`、`cli/`。OpenCode 注入插件默认位于 `~/.config/opencode/plugins/winged-writ-injection.js`（遵循 `XDG_CONFIG_HOME`）。在“设置 → 数据与备份”可“打开数据目录”。

本地 API 默认启用，绑定 `127.0.0.1`，默认端口 47831，访问 `/api/v1/*` 需要 Bearer token（设置页可切换明文/掩码查看、复制、轮换；轮换后旧 token 立即失效）。`/health` 和 `/openapi.json` 不需要 token，`/openapi.json` 可打开完整 API 文档（含实际路由、安全声明和基础 schema）。`PATCH /api/v1/settings` 不允许修改 `api.*` 字段，API 开关/端口/token 请在桌面应用设置页管理。若端口被占用，应用会尝试后续最多 12 个端口，并把实际端口写回配置；设置页的“实际监听”显示当前地址。CLI/MCP 需要 Node.js 22.13+。

## 2. 技能矩阵

“技能矩阵”页展示扫描到的所有技能卡片，支持：

- 按名称、ID、description、来源搜索；
- 按范围筛选：全部 / 内置(builtin) / 全局(global) / 项目(project) / 兼容(compat) / 自定义(custom) / MCP(mcp) / 插件(plugin)；
- “只看问题”筛出带警告的技能；
- “重新扫描”刷新列表；
- “新建技能”：填写小写 kebab-case ID（如 `my-skill`，同时决定技能目录名）、中文技能标题、description，选择位置（全局或某个项目）与模板（空白 / 代码审查 / 文档 / 数据处理）。创建会生成 `<id>/SKILL.md` 以及 `scripts/`、`references/`、`examples/` 目录。项目技能默认勾选“创建后立即激活”，创建后会加入 `activeSkillIds` 并同步注入状态；取消勾选则只创建文件、不加入项目允许集合，因此不会被注入（项目开启同步时仍会维护配置）。重复技能 ID 会被拒绝，不隐式覆盖其他来源同名技能；空白模板带 TODO 占位提示。
- 如果技能自带脚本，脚本放在 `scripts/` 等目录，不会自动变成 OpenCode 工具；必须在 `SKILL.md` 里写清楚调用命令、参数、输入输出和示例。羽书只做静态检查，不执行脚本。

技能标题（frontmatter `name`）只影响显示，目录名和技能 ID 不变；标题可以用中文，调用和管理仍按 ID。内置技能由羽书映射中文标题，不改 OpenCode 自带文件。统一目录会标出每个技能的来源类型（文件/内置/MCP/插件）、归属与置信度；第三方插件/运行时技能无法精确匹配本地插件路径时标为推断，MCP 离线时保留缓存并标不可用/过期。非文件来源只读展示，不能编辑内容，但仍可在默认技能与项目页统一开关注入。

卡片上的标记含义：`被覆盖`（shadowed）、`未注册`、`不自动展示`、`警告数`、分级套印（双字等大并排）、`境界 · 累计使用回合`。单击卡片选中，双击进入独立技能详情页；左上角“技能矩阵”可返回，搜索、筛选和滚动位置会保留。详情页包含六个标签页：

- **提示词**：编辑 frontmatter（技能标题、description、是否自动展示给模型、license、compatibility），编辑 SKILL.md 正文；正文有“提示词”/“原文”模式和 Markdown 预览；
- **代码工具**：列出 `scripts/` 等代码文件，可新建、查看、编辑、删除（移入回收站）；
- **参考与资源**：查看 `references/`、`examples/`、`assets/` 等文件；
- **技能信息**：编辑“分级与标签”、查看 frontmatter JSON、文件清单、来源类型/归属/置信度与可用状态；非文件来源技能内容只读，但仍可编辑分级元数据。
- **用量**：查看该技能的等级境界、使用回合、显式调用、模型加载、用户 @ 提及、打磨足迹、技能内文件访问、项目分布与最近使用时间；等级进度条按使用回合动画显示。
- **评鉴**：编辑 1–5 档人工口碑与短评；显式触发模型评鉴并查看结论、优点、风险、建议与历史（内容变更后提示可能过期，不自动重判）。

### 技能等级与分级

- **等级**只按该技能累计使用回合计算（显式调用与 `read/grep/glob` 读用型文件访问在同一来源/会话/技能内按 15 分钟归并；同一回合里 `@` 后再加载只算一次；`shell` 近似解析不计入），不排名、不代表质量，也不因一段时间不用而降级。显示为境界：未入门（0）→ 初窥（1–4）→ 小成（5–14）→ 大成（15–49）→ 圆满（50–199）→ 化境（200+），阈值集中在代码中，可按真实用量调整。技能详情用量页签显示当前境界与进度条。
- **分级**用道/法/术/器/专表示适用半径，和等级是两个独立维度；不是高低贵贱。单字表示纯档（如 `道`=跨领域通用基底、`器`=某个技术栈/平台/工具/设备、`专`=只对单个项目/流程成立）；双字为“首字主范围 + 次字范围内核性质”（如 `器术`=平台内专项技法，如 Android OTA 降级与 Root；`器道`=某个技术栈内的通用基底，如 Spring 框架通用基础）。
- 可在技能详情“技能信息”页编辑：主范围（五选一）、可选内核性质、1–3 个方向/技术栈标签（优先从规范词表选，旧别名自动归并到 15 类规范方向，未识别的自定义标签保留）、适用场景多选（学习/作业、个人/兴趣、生产/团队、开源/协作、开山创制、研究/实验、竞赛/面试、设备/生活折腾），或清除分级。分级只写羽书本地数据库，**不修改 SKILL.md**，不会直接改变模型可见性或技能注入；只读的内置/MCP/插件技能也可标注。只有你显式创建并启用“自动启用/注入规则”时，规则才会按条件自动加入对应集合。创建提示词 v2（规则版本 2）引导方向优先选规范词表、双字只在确实存在内核差异时使用、场景不要全选。
- 来源会标为“创建时判定 / 旧技能补录 / 人工修改”。创建技能时如通过 MCP/模型创建，模型可依工具参数顺带填写分级；不确定可留空（未分档），之后再手动补。人工修改保留，不会被重新扫描、项目移动或补录覆盖；技能正文变化后在详情提示“内容已变更，建议复核”，但不自动改分级。编辑技能文件时不会触发模型判别。CLI `writ skills classify` 与 REST `PUT/DELETE /api/v1/skills/{key}/classification` 提供同一人工写入能力。

### 五阁（Ctrl+8）与技能关系图谱

- 五阁按主分级分为道阁/法阁/术阁/器阁/专阁（附“镇派内功/通用心法/百家绝学/神兵谱/本门秘录”别名）及未入阁；双字技能归首字阁，可按次字内核筛选。
- 支持搜索与组合筛选：次字、方向、场景、形态（纯提示词/提示词+参考/提示词+脚本/外接能力）、来源、状态（未启用/活跃≤14 天/低频15–90 天/沉寂>90天或启用后未使用）、等级境界、人工口碑；排序可按使用回合、最近使用、最近打磨、人工口碑或名称。单击卡片显示适用半径尺与使用回合进度，双击打开详情。
- 页头“阁览 / 图谱”切换；图谱边来自共同方向、共同场景、同套印/同内核或同项目启用，是本地确定性关系而非模型语义相似度；节点颜色按主分级、大小按使用回合，可开关边类型，默认显示选中技能邻域（最多 10 条关系），点击节点切换焦点，双击打开详情。
- 五阁与详情中的视觉动效遵守系统“减少动态效果”设置，不影响数据口径。

所有写入都会先备份原文件，备份失败会中止写入；删除类操作会把文件或整个技能移入羽书回收站（删除前备份失败会中止删除），而不是立即永久删除。技能文件接口不能通过空路径、`.`、`..` 或 Windows 大小写变体绕过 `SKILL.md` 保护删除整个技能目录。应用不执行技能里的脚本，二进制文件也不在应用内预览（可“打开目录”在系统里查看）。静态检查同时覆盖正文与附属文本文件（有上限、不执行脚本）。嵌入项目页“技能”标签的详情在切标签/离开前同样会拦截未保存修改。

## 3. 项目：创建、导入与管理

“项目”页提供两个入口：

- **导入项目**：选择或输入一个已有文件夹，可指定显示名称（默认用文件夹名）与项目类型。导入只在该文件夹写入 `.writ/project.json`，缺少介绍时才生成介绍草稿；**不会移动、复制或删除源码**。若 `.writ/intro.json` 已存在但校验失败或 JSON 错误，会保留原文件并在项目页显示问题，不会用草稿覆盖。点击“选择”时目录选择器会从默认项目根目录开始。新建/导入项目的初始注入集合 = 当前“默认技能”集合 ∪ 项目类型预设。
- **新建项目**：父目录默认填入“设置 → 项目默认值”中的**默认项目根目录**，填写项目名后创建空文件夹；默认会写入一个 `README.md`，并生成项目元数据与介绍草稿。可为本次创建改选其他父目录。初始注入集合同样包含默认技能集合与项目类型预设。
- 默认项目根目录可在“设置 → 项目默认值”中配置、修改或清空。旧安装首次启动时若尚未配置，羽书会根据已登记项目的共同父目录推断一次（至少 2 个项目、同一父目录占比 ≥ 60%）；之后以保存的值为准，清空后不会再次自动推断。
- 父目录必须是已存在的文件夹（可在选择器中新建）；不存在的父目录不会再被自动创建。

项目卡片显示：项目类型、同步状态、激活技能数，以及“介绍完整度”进度条；路径不存在时显示“路径丢失”标记。项目页顶部有“打开文件夹”“在 OpenCode 打开”“编辑介绍”按钮。“在 OpenCode 打开”会在项目目录用 PowerShell 启动 `opencode`，优先使用 Windows Terminal 的 PowerShell 标签；未安装 Windows Terminal 或路径/命令含 Windows Terminal 元字符（例如 `;`）时回退独立 PowerShell 窗口，并监测启动失败后回退。

**项目管理操作：**

- 列表支持按名称/介绍标题/路径搜索，按类型与状态（路径丢失、同步异常、待同步、已同步、同步关闭）筛选，以及按最近打开、名称、新建时间排序。侧边栏“最近项目”按真实打开时间排序。
- 卡片右上角“更多”菜单提供：打开文件夹、编辑名称、从列表移除。
- **编辑名称**只修改羽书列表与侧边栏的显示名；不修改文件夹名和路径。若项目已有介绍，可在弹窗中勾选“同时更新项目介绍标题”，同步修改 `.writ/intro.json` 的 `name` 并重写 `.writ/PROJECT.md` 标题（默认不勾选会覆盖自定义标题的情况）。
- **移动 / 重命名文件夹**在项目详情“设置 → 路径与同步”或卡片“更多”菜单进入：选择目标父目录与文件夹名即可重命名或移动到其他目录。项目 ID、激活技能、介绍内容保持不变，羽书会同步更新 `.writ/project.json`、注册表、数据库路径历史、技能与注册表缓存、OpenCode 配置目标、注入状态文件并重新同步。移动前会校验源元数据、目标冲突、嵌套项目、磁盘空间和配置目标；期间项目会被锁定，请先关闭占用目录的终端、OpenCode 和编辑器。
  - **同卷**：直接原子重命名；仅大小写改名走临时名两步完成。
  - **跨盘**：复制到目标盘临时目录，逐文件校验后再切换项目路径；成功后旧源目录作为**同盘隔离副本**保留（不自动删除），可在“数据管理 → 迁移保留副本”查看、打开或永久删除（删除前校验隔离标记）。阶段 2 不提供成功后撤销。
  - 包含其他登记项目的父项目默认禁止移动；可先把子项目移到所有登记项目之外，再移动父项目。
- **重新定位**：项目目录已被外部移动/改名后，详情页显示“路径丢失”，点击“重新定位…”选择新目录；新目录必须包含同一项目 ID 的 `.writ/project.json`。羽书只更新登记路径、配置目标、注入状态文件与用量归属，不搬动文件。原路径仍存在时会拒绝重新定位。
- **从列表移除**只移除注册信息，不删除源码、`.writ` 元数据或 OpenCode 配置；之后重新导入同一文件夹可恢复。路径丢失的项目仍可打开详情页并按项目 ID 移除。
- **移除并清理羽书痕迹**位于项目“设置 → 危险区域”：先预览将清理的旧托管策略/instructions 数量与将移入回收站的 `.writ/.skilldeck` 目录，确认后移除项目 OpenCode 配置中羽书托管的旧策略/说明（0.7 起不再写入新策略，仅清理 sidecar 记录的旧项，保留用户其他配置与注释），同步从注入状态文件移除项目，把元数据移入集中回收站，再移除注册记录。源码、`.opencode/skills`、用量历史和技能备份都会保留；OpenCode 配置目标越界或配置损坏时会拒绝清理。
- **未完成操作恢复**：“项目”页若检测到未完成的移动/重定位/清理操作会显示提示，可点击“重试恢复”；应用启动时也会自动尝试恢复。旧操作恢复失败时会阻止同项目新操作；损坏/截断的日志会保留并以“需要恢复”显示，不能静默忽略。跨盘旧源被占用时会先完成项目迁移并保留警告，之后可重试把旧源移入隔离副本且保留已同步/验证状态；恢复后会同步注入状态文件。

## 4. 项目类型预设

项目类型有四种，决定新建/导入时默认激活哪些技能，以及 `PROJECT.md` 里的“工作上下文”提示（工作上下文只对 `real` 和 `coursework` 输出，`experiment`/`other` 不强制）：

| 类型 | 说明 |
| --- | --- |
| `real` 实际项目 | 默认只激活项目自有 `.opencode/skills` 技能，不套用作业交付流程；`PROJECT.md` 会提示不要使用作业/报告/展板/提交包类流程，除非已明确激活这类技能。 |
| `coursework` 课程作业 | 默认激活项目自有技能，外加 ID/名称/描述里匹配作业、实验、报告、交付、PPT、展板、竞赛、文创等关键词的技能；`PROJECT.md` 输出工作上下文。 |
| `experiment` 实验项目 | 默认只激活项目自有技能，适合算法/实验代码。 |
| `other` 其他 | 不自动添加任何全局技能。 |

预设不自动激活项目内 `.claude/.agents` 兼容技能。新建/导入项目时初始注入集合 = 当前“默认技能”集合 ∪ 项目内技能预设。手动修改项目类型不会自动重算激活列表，保留你的手动选择；点击“应用项目类型预设”时才按当前类型重新计算（只重算项目类型预设）。创建/导入项目时会应用一次预设，并在同步开启时维护配置与注入状态。

## 5. 默认技能、项目注入与同步

### 默认技能（Ctrl+7）

侧边栏“默认技能”管理全局注入与未托管项目集合：

- **全局注入状态**：开关“启用全局注入管理”；查看羽书注入插件是否安装/版本一致、运行时插件状态（active/failed/missing/unknown）、状态文件是否有效、最近同步时间与修订号、插件与状态文件路径（可复制）；提供“修复/重装插件”“停用并移除插件”“刷新目录”。关闭“启用全局注入管理”后状态文件 `enabled=false`，插件保留但停用（不按集合过滤）；“停用并移除插件”需要确认：会关闭注入开关并把羽书注入插件文件移入回收站。
- **默认注入技能**：仅影响未托管项目，以及未匹配目录或关闭注入的项目；支持搜索，按 OpenCode 内置、MCP 服务器、插件/运行时、文件来源分组，支持整组开关与单技能开关，OpenCode 内置技能也可以单独关闭。改动自动保存；已选但当前不在技能列表中的 ID 会保留并提示。
- **自动注入规则**：按主范围、次字内核、方向、场景、最低等级境界等条件，自动把命中技能加入默认注入集合。规则默认空；新建/编辑规则可先“预览命中”查看命中和将加入/移除项，启用规则保存前必须先预览。只自动加入、不删除手动加入项；不再满足条件或停用规则时只移除该规则此前自动加入的项；你手动移出某个自动启用技能后记为手动豁免，规则不再自动加回，可在规则列表“清除豁免”。规则重算不会自动重启 OpenCode 服务。
- **OpenCode 插件目录**：展示本地/第三方插件及羽书注入插件的信息、版本、状态、错误与推断提供的技能 ID；不会列出 OpenCode 内置插件。
- **项目自动启用规则**：项目页“技能”标签也提供同类自动规则面板，目标为该项目激活列表；`syncEnabled=false` 的项目会跳过规则应用并提示。
- 新建/导入项目的初始注入集合使用这里的“默认注入技能”加上项目类型预设。
- “设置”页的“注入式技能管理”卡片提供同一注入开关、状态、修复/重装与移除入口；旧“技能激活默认值”占位面板已移除。

注入插件安装到 `~/.config/opencode/plugins/winged-writ-injection.js`（遵循 `XDG_CONFIG_HOME`，插件 ID `winged-writ.injection`），读取 `%APPDATA%\羽书\opencode-injection.json`（尊重 `WRIT_HOME`）。状态文件变化会触发热重载，无需重启 OpenCode。插件通过 `ctx.skill.transform` 设置每个注册技能的 `autoinvoke`，从普通 location 移除未注入技能（TUI `@` 补全同步隐藏），并用 permission hook 拦截未允许的 `skill` 工具调用（含 MCP 版本资源），prompt hook 过滤未允许的 `@技能` 附件；插件在 setup 最开始订阅 `skill.updated`，在内置 `config.skill` 等 transform 之后把自身 transform 重新追加到末尾，保证启动顺序稳定；统一目录通过 `injection-catalog-probe` 探测目录读取完整清单。插件文件更新后需要重启 OpenCode 共享服务才能加载新版本：羽书会显示待重启提示和“重启 OpenCode 服务”按钮（需确认，会中断共享会话与运行中任务），手动执行 `opencode service restart` 也会被运行时版本标记识别。状态文件缺失、损坏或版本不匹配时插件 fail-open（不过滤），设置页、默认技能页与 `writ doctor` 会提示修复。

### 项目注入与同步

项目页“技能”标签是项目注入中心：

- 统一点击技能卡片切换注入状态；文件、内置、MCP（按服务器分组）、第三方插件/运行时技能都在同一列表中，不再单独区分“允许 OpenCode 内置技能”或严格模式。
- “全部注入 / 清空注入”批量操作全部来源；内置技能也可以单独开关。仅勾选的技能注入当前项目，其余（含内置、MCP、插件）不会被模型看到。
- 切换后约 700ms 自动同步；也可点“同步项目”立即写入。项目“设置”标签只有“启用注入管理与项目介绍同步”“注入项目介绍”；关闭“启用注入管理与项目介绍同步”后，OpenCode 对该项目回退默认技能集合，同时项目配置清理羽书托管项。
- 兼容旧字段：`includeBuiltins` 写入会映射为内置技能 ID 的批量增删，`strictSkills` 被忽略；新项目页不再提供这两个开关。

**同步**会把统一注入集合写入全局注入状态文件 `%APPDATA%\羽书\opencode-injection.json`，并维护项目配置：

- 不再向项目 OpenCode 配置写入 `skill.use` deny/allow 策略。
- 目标配置文件优先复用已记录路径，否则依次探测 `.opencode/opencode.jsonc`、`.opencode/opencode.json`、`opencode.jsonc`、`opencode.json`，都没有则创建 `.opencode/opencode.json`。写入前会备份原文件，备份失败中止写入；用 jsonc-parser 只删除旧 sidecar 记录的羽书托管策略/说明，保留用户策略、注释与无关字段。
- 开启“注入项目介绍”且存在介绍时，会把 `.writ/PROJECT.md` 路径加入配置的 `instructions`；关闭时移除羽书托管的旧说明。
- 配置目标经过符号链接/junction 或不在真实项目目录内会拒绝写入。

**预览同步 diff**：点“预览同步 diff”显示将维护的项目配置 before/after 差异（CLI 为 `writ preview [project]`），写入前可先核对。

## 6. 验证：注入检查与深度验证

在“技能”标签的状态栏有两个按钮：

- **注入检查**：静态检查全局注入开启、注入插件已安装且版本一致、状态文件有效并包含当前项目最新 `activeSkillIds`、无旧托管策略残留，以及真实项目 location 的 OpenCode `/api/skill` 注册表中允许且有 description 的技能存在且自动展示开启、未注入技能已从注册表移除。不启动模型会话。
- **深度验证**：调用免费模型 `opencode-go/hy4-flash-free` 在目标项目目录列出当前会话里真实可见的技能 ID，再与期望列表比对。返回 `injectedSkillIds`、`unexpectedVisibleSkillIds`（未注入但仍可见；旧字段 `stillVisibleInactiveSkillIds` 同值保留）和 `missingActiveSkillIds`（已注入但模型未列出）。只有未注入仍可见、已注入缺失、静态注入问题三者都为空时才显示“通过/synced”；否则显示未通过原因。它会创建一个 OpenCode 会话，依赖 OpenCode 已安装且模型可用。默认模型可通过 `WRIT_VERIFY_MODEL` 或 CLI `--model` 覆盖（CLI 未显式传 `--model` 时不会覆盖环境变量）。

状态栏还会显示最近同步/验证时间、目标配置路径，以及模型可见技能列表。若提示“未注入但仍可见”，常见原因是注入插件未加载/版本不一致、状态文件未同步或 OpenCode 尚未重载，可先用注入检查定位，再点“修复/重装插件”或重新同步，最后用深度验证复核。

## 7. 项目介绍

项目页“概览”标签展示由 `.writ/intro.json` 渲染的项目首页。可以：

- “自动识别生成”：根据项目文件推测技术栈、目录、快速开始等，生成草稿供检查；覆盖已有内容前会确认；
- “编辑介绍”：在表单或 JSON 模式编辑，支持“复制 AI 提示词”交给模型生成，也可 JSON 粘贴；保存前会校验；JSON 非法时不会静默切换表单丢掉原文，取消/Esc/关闭会提示未保存修改；
- 保存介绍会先备份原 `intro.json`，同时更新 `.writ/intro.json` 与 `.writ/PROJECT.md`；若项目同步开启，还会顺带同步 OpenCode 配置；
- “相关链接”支持 `http(s)` 与项目内相对路径（如 `README.md`）；相对链接按项目根解析并校验不越界后安全打开，无法解析或可执行/脚本类文件会禁用并说明。

介绍格式、字段、枚举与规则见 `docs/INTRO_FORMAT.md`；可复制提示词见 `docs/AI_PROMPTS.md`。模板文件在 `resources/templates/`。

## 8. 用量统计

侧边栏“用量统计”（`Ctrl+4`）读取本机 OpenCode 的 SQLite 会话库，并把结果写入羽书自己的本地数据库，展示：

- **使用回合（等级口径）**：显式调用（模型通过 `skill` 工具成功加载，或用户在提示词里 `@技能`）与读用型文件访问（`read`/`grep`/`glob`）在同一来源/会话/技能内按 15 分钟归并；仅出现在可用列表不算调用，`shell` 近似解析不计入等级。
- **显式调用拆分**：模型加载 / 用户 @ 提及 / 其他激活消息。
- **打磨**：对话内 `edit`/`write` 命中技能目录，以及羽书内更新技能的 `update`、文件写入/新增/删除、恢复备份等成功写入事件，按 15 分钟归并成打磨回合（`create` 单独记为创制，不计打磨）；只作维护足迹，不影响等级。
- **文件访问**：技能目录内被 `read`、`edit`、`write`、`grep`、`glob` 或 `shell` 命令明确引用的文件；`shell` 为近似解析，会显示“近似”标记。
- **筛选**：全部 / 7 天 / 30 天 / 90 天；按项目过滤；按使用回合、文件数或最近使用排序。
- **项目分布**：每个技能主要被哪些项目使用。

用量统计开启时，应用启动约 3.5 秒后会在后台检查并增量扫描；首次扫描建立本地索引，界面显示扫描阶段、已处理行数、百分比和预计剩余时间；之后按 `rowid` 增量扫描新增行和未完成工具行，不再每次完整扫描 OpenCode 数据库。GUI 的扫描/重建/API刷新在 `worker_threads` Worker 中执行，窗口保持可操作；可以取消，下次从最后提交的位置继续。普通源库 `page_count` 增长不会重置游标；只有 schema_version/文件身份变化、page_count 缩小、rowid 下降或游标行锚点失配时才保守重扫，依赖事件键幂等且不会自动清空本地历史。手动“重建索引”才清空并重建；清空历史会重置源状态，下次同步会重新建立索引。查询在本地 SQLite 中按技能/来源/项目/文件聚合，并走覆盖索引。

技能详情页的“用量”标签展示单个技能的等级境界与进度条、使用回合、显式调用、打磨足迹、文件明细、项目分布和最近使用时间；打开过用量统计后，技能卡片会显示累计使用回合徽标。用量索引在 schema v7 中新增 `usage_episodes` 派生回合表与 `usage_episode_dirty` 脏分组队列：触发器随事件/触达变化登记分组，扫描结束、取消/崩溃后的下次扫描或重建时补算，不重扫全量历史。

数据来源与边界：

- 默认读取 `~/.local/share/opencode/opencode.db`（可用 `OPENCODE_DB` 覆盖；也支持 channel 数据库）。
- OpenCode 数据库始终以 SQLite 只读模式打开；羽书只写自己的 `data/writ.db`，不修改技能文件，不上传数据。
- 只持久化技能 ID、技能内文件相对路径（文件/目录类型、是否近似解析）、时间、会话目录和项目；**不持久化完整 shell 命令或 workdir，不读取提示词正文或工具输出**。
- fork 会话复制的同一 `call_id` 会去重；多来源事件按事件键去重并集，会话归属支持 OpenCode worktree 与父会话回退。
- 内置/MCP/插件技能只有显式调用记录，没有文件明细；没有可识别技能目录时不记录任何文件触达（fail-closed）。
- 技能正文直接内嵌的文件内容不会产生文件级记录；只有实际工具访问才算；缺失状态或 running/pending 的工具行进入待回查，不提前计数。
- OpenCode 升级导致表或必需列变化时，页面会显示“不支持”，不影响其他功能。
- 设置页可关闭“允许读取 OpenCode 会话数据库”，默认开启；关闭后启动/刷新/重建/扫描都不会读取源库，数据管理页会禁用扫描/重建并提示已关闭；数据管理页可清除本地用量历史。

## 8.1 数据管理与技能备份

侧边栏“数据管理”（`Ctrl+5`）展示本地数据库大小、WAL、表行数、用量索引状态和技能备份列表。

技能备份：

- **备份技能**：把全局或指定项目的文件技能打包到 `%APPDATA%\羽书\backups\skills`；不含 OpenCode 内置技能。
- **导出备份**：把归档另存为 `.zip`；默认拒绝覆盖已有 zip，需显式覆盖（CLI `--overwrite`/`overwrite: true`）。
- **导入备份**：选择外部 zip，先进入备份仓库，不直接写技能目录；校验归档 sha256、中央目录条目/大小/压缩比、manifest 与逐文件哈希，拒绝 Zip Slip、ADS、Windows 保留设备名和 Zip Bomb。
- **恢复备份**：恢复到全局或项目 `.opencode/skills`；支持跳过、覆盖或重命名；先暂存并校验完整文件再替换，失败保留原目标。
- 覆盖前按实际恢复目标范围创建“恢复前”备份，备份失败会中止恢复；删除技能前创建“删除前”备份，备份失败中止删除。
- 恢复前可先“预览”，只显示将新增/覆盖/跳过的技能，不写文件；修改恢复目标/冲突策略会清空旧预览，恢复/预览期间不能关闭弹窗；预览与写入共享互斥锁，避免手动操作与后台预览参数不一致。
- 备份保留设置中的“每个文件最大版本数”与保留天数共同生效；清理过期备份会同时裁剪超出版本数的文件。
- 技能等级、分级、打磨事件、口碑、评鉴与自动规则保存在 `data/writ.db`（schema v7）中，随数据库备份/恢复一起保留；技能 zip 备份只含技能文件，不含分级标签或口碑/评鉴。数据管理页提供“技能分类导出 / 导入”：导出 JSON 只含分类元数据，导入先预览，默认 `keep-local` 只补空缺，需显式选择 `prefer-incoming` 才覆盖本地已有分类；项目归属不同时 CLI 可用 `--project-map old=new` 映射，不按名称自动猜测。

## 8.2 背景与主题

设置页顶部“外观”可以自定义背景：

- 背景来源：无、纯色、渐变、图片。
- 选择图片后会缩放到最长边 2560，转为 WebP 存入 `%APPDATA%\羽书\backgrounds`；支持 PNG、JPEG、WebP、AVIF 和 GIF 首帧。
- 可调适配方式、模糊、遮罩、亮度和饱和度；预设“沉浸/均衡/清晰”可以快速切换。
- 主题色支持“跟随背景”“经典青色”“手动选色”。跟随背景会提取主色并在 OKLCH 空间生成整套深色主题，自动检查文字对比度；灰度图片在自动模式下回退到经典主题，手动选色模式保留用户选择并提示。
- 修改会即时预览，点击“保存设置”后写入配置。移除背景或恢复默认外观后保存，旧背景文件会被清理。
- 图片和取色全部在本机完成，不上传。

## 8.3 资源（只读）

侧边栏“资源”（`Ctrl+6`）在普通权限下查看本机资源；只读，不结束进程、不调整优先级，也不需要管理员权限。

页面包含三个页签：

- **概览**：系统 CPU（100% = 全部逻辑核心）、物理内存、固定磁盘卷可用空间；羽书自身合计与进程明细；羽书后台状态（文件监听、本地 API、用量扫描、资源采集器）；共享与未归属摘要。OpenCode 共享服务可展开查看进程，但不会摊入任何项目合计。
- **项目资源**：每个登记项目的关联进程数、CPU 与内存合计；点击箭头展开进程明细，点击“查看项目”跳转详情。每个项目可点击“统计磁盘占用”按需统计字节数、文件数、目录数和跳过项；统计在后台单任务队列执行，可取消，离开页面或暂停采样时会中止；结果仅保存在内存中，不写入数据库，也不做历史趋势。
- **系统进程**：只读进程列表，支持按进程名或 PID 搜索、按归属筛选（全部/羽书自身/项目/共享/未归属）、按 CPU/内存/名称排序，以及“平铺/进程树”视图。列表不显示命令行、可执行文件路径或用户名。

归属与数值口径：

- **羽书自身**：Electron 主进程、渲染进程、GPU、实用进程，以及资源采集器本身；不摊入项目。
- **项目进程（近似归属）**：进程命令行中明确出现已登记项目路径。匹配按路径边界进行（支持常见 cmd/PowerShell 分隔符与 `--cwd:` 形式），避免 `D:\a` 命中 `D:\ab`；嵌套项目按最长路径优先归给更具体的项目；同时明确命中多个不同项目时不归给任何项目，并在未归属/多项目歧义中计数告警。
- **OpenCode 共享服务**：共享常驻服务根进程及其未明确命中项目路径的 PTY/MCP 后代；单独展示，不重复计入项目。若后代进程命令行明确命中单个项目路径，则归入该项目；同时命中多个项目时归入“未归属/多项目歧义”并告警，不并入共享合计。
- **其余进程**：计入未归属，不猜测。普通权限下 CPU、命令行、工作集、私有内存四项都可用才显示“完整”；部分或全部不可读显示“受限”或“无权限”；缺失的 CPU/内存显示“—”，不会显示成 0。

采样行为：

- 只有资源页打开且窗口可见、未最小化时才采样；离开资源页、最小化或隐藏窗口、点击“暂停采样”、关闭应用时停止采样并退出采集器，恢复窗口或点击“继续采样”会重新开始。
- 默认约每 2 秒采样一次；物理内存和固定磁盘卷约每 10 秒刷新一次，界面会显示真实采样时间/旧数据提示。CPU 差值使用采集脚本读取 CPU 前后的 `cpuAtMs` 时间戳作为锚点；首帧只建立基线，约 0.6 秒后出现 CPU 数值，不用 0 冒充。
- 暂停采样时保留的旧快照会标注“已暂停/旧快照”，不会把暂停前的后台状态显示为实时运行。
- 磁盘统计根目录无法读取时只显示固定错误文案，不透传含本机路径的底层错误。
- 资源数据只通过桌面界面展示，不提供 CLI、MCP 或 REST 接口；不写入本地数据库；不采集/传输可执行文件路径。

## 9. API / CLI / MCP

在“设置”页：

- **CLI**：点“安装 CLI”把 `writ` 命令安装到本地目录，并显示/复制 CLI 路径；安装前检查 Node.js 版本（22.13+），使用原子替换并在失败时回滚/保留旧版。
- **MCP**：点“安装 MCP 到 OpenCode”写入 OpenCode 全局 MCP 配置；页面同时给出可手动粘贴的配置片段。MCP 以 stdio 方式运行（`writ mcp`）。CLI/MCP 与桌面应用是否打开无关，共用同一套 core（首次写入前自动执行幂等迁移）；二者也有恢复未完成项目操作的能力（CLI `writ projects operations recover`、MCP `recover_project_operations`）。
- **API**：勾选“启用 API”，设置端口，输入框可切换明文/掩码查看 token 并复制；可轮换 token（旧 token 立即失效）。只允许本机 `127.0.0.1` 访问，带 `Origin` 头的浏览器跨域请求会被拒绝；`PATCH /api/v1/settings` 允许修改非 `api` 设置（含 `projects.defaultRoot` 与 `injection.*`）但拒绝修改 `api.*`，请在设置页管理 API；`POST /api/v1/projects/:id/skills/verify` 默认只做静态检查，仅显式 `deep=true` 才调用模型。
- **注入与默认技能 API**：`GET /api/v1/injection/status`、`POST /api/v1/injection/repair`、`POST /api/v1/injection/sync`、`POST /api/v1/injection/restart-opencode?confirm=true`、`POST /api/v1/injection/remove-plugin?confirm=true`、`GET/PUT /api/v1/default-skills`；项目 skills 响应包含 `registryPlugins`。
- **资源**：资源页的只读采样仅通过桌面界面 IPC 提供，不通过 REST、CLI 或 MCP 暴露。

常用 CLI 命令：

```sh
writ skills list [project]            # 列出技能
writ skills show <key>                # 查看技能详情
writ skills create <id> --name ... --description ... [--scope global|project] [--project <idOrPath>] [--body-file <file>] [--files <json>] [--no-activate]
writ skills validate <key> [--project <idOrPath>]  # 静态检查，不执行脚本
writ skills classify <key> [--tier 器术] [--domains Android,数据库] [--scenarios 学习/作业] [--clear] [--project <idOrPath>] [--json]
writ skills classification export <file> [--overwrite] [--json]
writ skills classification import <file> [--mode keep-local|prefer-incoming] [--project-map old=new]... [--dry-run] [--json]
writ skills update <key> --body-file <file> [--name ...] [--description ...]
writ skills trash <key> --confirm       # 移入回收站
writ injection status [--json]
writ injection sync [--json]      # 与 repair 同义：幂等迁移、强制重建状态并安装/修复注入插件
writ injection repair [--json]    # 同 sync
writ injection restart-opencode --yes [--json]  # 重启 OpenCode 共享服务以加载更新后的注入插件
writ injection remove-plugin --yes [--json]  # 关闭注入并移除羽书注入插件
writ default-skills list [--json]
writ default-skills set <id...> [--json]    # 设置默认技能集合
writ default-skills set --clear [--json]    # 清空默认技能集合
writ default-skills add <id> [--json]
writ default-skills remove <id> [--json]
writ projects show <idOrPath> [--json]
writ projects list
writ projects import <path> [--type real|coursework|experiment|other]
writ projects create <parentDir> <name> [--type ...]     # 显式父目录
writ projects create <name> [--type ...]                 # 单参数：使用默认项目根目录
writ projects update [project] [--name ...] [--sync-intro-title] [--type ...] [--include-builtins true|false] [--strict true|false] [--sync true|false] [--inject-intro true|false]  # include-builtins 映射为内置 ID 增删，strict 忽略（兼容保留）
writ projects remove [project] --confirm                 # 只移除注册；支持路径丢失项目按 ID 移除
writ projects move [project] --to <parentDir> [--folder-name <name>] [--dry-run] [--confirm] [--no-sync]
writ projects relocate [project] <path> [--dry-run] [--confirm] [--no-sync]
writ projects clean [project] [--dry-run] [--confirm]    # 清理托管配置 + .writ 进回收站，保留源码
writ projects operations [--json]                        # 未完成/待恢复项目操作
writ projects operations recover [project] [--json]      # 恢复未完成项目操作；project 可省略
writ projects leftovers [--json]                         # 跨盘迁移保留的旧源副本
writ projects leftover-remove <id> --confirm             # 永久删除保留副本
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
writ backup create [--scope global|project] [--project <idOrPath>] [--include-compat] [--json]
writ backup list [--json]
writ backup restore <id> [--target global|project|original] [--conflict skip|overwrite|rename] [--dry-run] [--yes] [--json]
writ backup export <id> <path> [--overwrite]
writ backup import <path> [--json]
writ backup delete <id> --yes
writ db info|backup|check|vacuum|clear-usage
writ doctor                           # 环境诊断（含注入状态 injection 与最近错误 lastErrors）
writ mcp                              # 启动 MCP stdio 服务器
```

MCP 提供的主要工具（共 45 个）：技能类 `list_skills` / `get_skill` / `validate_skill` / `update_skill` / `read_skill_file` / `write_skill_file` / `create_skill`（可选 `tier`、`domains`、`scenarios`，由创建模型顺带判定）/ `set_skill_classification`（人工局部更新或 `clear: true` 清除，返回 `classification`）；项目类 `list_projects` / `get_project` / `create_project`（`parentDir` 可省略以使用默认根目录）/ `import_project` / `update_project_settings`（支持 `syncIntroTitle`）/ `remove_project`（需 `confirm: true`，只移除注册、保留源码与 `.writ`）/ `preview_project_move` / `move_project`（需 `confirm: true`）/ `preview_project_relocate` / `relocate_project`（需 `confirm: true`）/ `preview_project_cleanup` / `clean_project_traces`（需 `confirm: true`，清理托管配置与元数据但保留源码）/ `list_project_operations` / `recover_project_operations` / `list_project_leftovers`（只读，MCP 不提供删除保留副本）/ `get_current_project`；介绍类 `get_project_intro` / `set_project_intro` / `validate_project_intro`；注入类 `get_project_skills` / `set_project_skills` / `sync_project_skills` / `verify_project_skills` / `get_injection_status` / `sync_injection` / `get_default_skills` / `set_default_skills`；用量与数据类 `get_skill_usage` / `get_usage_status` / `scan_usage` / `get_database_info` / `list_skill_backups` / `create_skill_backup` / `restore_skill_backup` / `export_skill_backup` / `import_skill_backup` / `delete_skill_backup`。破坏性操作（删除/移入回收站/恢复覆盖）需要用户明确确认；MCP 不提供移除注入插件能力（需在桌面应用、CLI 或 REST 显式确认）。`get_injection_status` 返回 `lastErrors`（与 GUI/CLI 统一最多 80 条，历史日志读取时再次脱敏）以及 `restartReason`/`migrationErrors`/`catalogSources`/`metaErrors`；`sync_injection` 返回 `migration` 迁移明细。CLI 所有项目参数支持 ID/登记路径/向上发现；`validate`/`verify` 等未通过会以非 0 退出（含 `--json`）。

## 10. 备份与恢复

- 每次修改技能文件、创建/覆盖技能文件、写入 OpenCode 配置或更新已存在的羽书注入插件前，都会把原文件备份到数据目录的 `backups/`；备份失败会中止覆盖写入（不会在无回滚点的情况下继续写）。
- “设置 → 数据与备份”可配置“备份保留天数”（默认 14）和“每个文件最大版本数”（默认 30），点“清理过期备份”按两类策略同时清理；也可“打开数据目录”手动查看。
- 原子写使用临时文件 + fsync + rename；Windows 占用类错误回退时先保留原文件副本，不原地截断覆盖；不承诺断电级原子性。
- “数据管理 → 技能备份”提供整技能归档：备份技能、导出 zip、导入 zip、恢复到全局/项目技能目录；覆盖前会自动创建恢复前备份。
- “数据管理 → 数据库维护”可备份 `writ.db`、快速检查、VACUUM；数据库备份在 `backups/db`。
- 删除文件/技能走 `trash/`，不是直接永久删除；清理项目羽书痕迹时 `.writ/.skilldeck` 移到 `trash/project-cleanup/<opId>/`。
- “数据管理 → 迁移保留副本”列出跨盘迁移保留的旧源隔离副本；删除是永久删除，会先校验目录内的 `.writ-quarantine.json` 标记。删除前请确认新位置项目可正常使用。
- 需要恢复单个文件时，从 `backups/` 或 `trash/` 找到对应文件复制回原路径，然后在应用里“重新扫描”刷新状态。

## 11. 故障排查

- **找不到 OpenCode**：确认 `opencode` 在 PATH 中，设置页能看到版本/服务状态；必要时设置 `WRIT_OPENCODE_BIN`。深度验证还会检查后台服务与模型是否可用。
- **技能仍可见**：先确认该技能在“默认技能”（未托管项目）或项目“技能”页中已被注入；再用“注入检查”查看注入插件/版本、状态文件、旧托管策略残留或未注入但 `autoinvoke` 仍可见的技能；最后用“深度验证”看模型真实列表。若刚改过集合，确认状态文件已同步或等待 OpenCode 重新加载。
- **技能没有被模型列出**：检查它是否在当前默认/项目注入集合中（新技能未加入集合默认隐藏）、description 是否为空或过于宽泛、是否处于“未注册 / 被覆盖”状态，以及注入插件是否处于 active；MCP 技能离线或插件加载失败时也会不可用/缺失。
- **注入插件异常 / 状态文件缺失或损坏**：此时插件会 fail-open（不按集合过滤）；状态文件被严格校验，字段类型异常也按无效状态 fail-open，默认技能页、设置页与 `writ doctor` 会显示错误。点击“修复/重装插件”或运行 `writ injection repair` 重新写入状态文件并安装插件；若插件文件更新或提示 `restartRequired`，需要重启 OpenCode 共享服务（界面按钮、`writ injection restart-opencode --yes` 或 `opencode service restart`；会中断共享会话与运行中任务）；需要彻底停用时用“停用并移除插件”（CLI `writ injection remove-plugin --yes`、REST `confirm=true`），该操作会把插件文件移入回收站并关闭注入开关。不要手工编辑 `opencode-injection.json`。
- **介绍显示不完整 / 有校验提示**：项目页会提示 `intro.json` 的校验问题；按 `docs/INTRO_FORMAT.md` 修正字段（尤其 `name` 非空、枚举取值、数组元素必填字段）。
- **用量统计显示“不可用”**：确认 OpenCode 至少运行过一次并生成了会话库；设置页“用量统计 → 检查数据源”会显示识别到的路径。若提示“不支持”，通常是 OpenCode 升级改了内部表结构，可先用 `writ usage --json` 确认；也可以到“数据管理 → 用量索引”点“重建索引”。
- **技能备份恢复失败**：先点“预览”确认目标目录和冲突策略；覆盖已有技能会自动创建恢复前备份。恢复只写 OpenCode 技能目录，不会修改项目配置或 `intro.json`。
- **数据库异常**：在“数据管理 → 数据库维护”先备份数据库，再点“检查”。需要压缩空间时用 VACUUM；不要直接删除 `data/writ.db`，否则会丢失本地用量索引和备份索引（技能文件仍在原目录）。
- **API 连不上**：确认 API 已启用，查看“实际监听”地址；请求 `/api/v1/*` 必须带 `Authorization: Bearer <token>`，且不能带 `Origin` 头。轮换 token 后旧 token 立即失效。
- **配置写入失败 / 解析错误**：目标 `opencode.json(c)` 若格式有误会报解析失败并给出偏移；先修正 JSON/JSONC 再重试同步。清理旧托管策略时若备份失败会中止并保留原配置；路径经过 junction/符号链接或配置目标越界会被拒绝。可用“预览同步 diff”确认改动内容。
- **日志与诊断**：`logs/app.log` 按大小轮转（最多保留 5 份历史）并保留错误；日志对 token、Authorization、密码、secret、cookie 等字段与 Bearer 串脱敏，同时将项目绝对路径、用户目录/用户名与 UNC 路径替换为 `<path>`；Error 保留名称/消息/栈/错误码并截断。`writ doctor`、GUI 设置页诊断与 MCP `get_injection_status.lastErrors` 均可查看注入状态与跨重启最近错误；三端历史错误统一最多保留 80 条，读取历史日志时再次脱敏。
- **路径丢失**：项目源码目录被移动或删除。若目录只是被移动/改名，在项目详情页点“重新定位…”选择新目录（需包含同一项目 ID 的 `.writ/project.json`）；也可从详情页或列表“更多”菜单“从列表移除”（不删除源码，也不会改动任何文件）。项目目录存在但 `.writ` 缺失/损坏时显示“元数据异常”，请先修复元数据或移除后重新导入。
- **移动失败 / 目录被占用**：关闭占用该目录的终端、OpenCode、编辑器后重试；若提示“需要恢复”，在项目页点击“重试恢复”或重启应用。不要手工删除 `data/` 下的 `project-ops` 日志目录；其中记录了跨盘临时目录与旧源隔离位置。
- **跨盘迁移后磁盘占用变大**：旧盘保留了同盘隔离副本；确认新位置项目正常后，到“数据管理 → 迁移保留副本”永久删除即可。
- **资源页显示“系统采集降级 / 暂不可用”**：表示本地 PowerShell 采集器尚未就绪、超时或异常退出；页面仍会显示羽书自身进程，并自动重试。可点击“立即刷新”或切换到其他页面再返回；若持续失败，检查系统是否禁用 Windows PowerShell 5.1。资源页不要求管理员权限，部分系统/高权限进程显示“受限/无权限”属于正常降级。
- **资源页停止更新 / 显示已暂停**：资源采样只在资源页可见且窗口未最小化时运行；离开页面、最小化窗口或手动暂停会停止采样并退出采集器，回到页面或点击“继续采样”即可恢复。首帧 CPU 显示“—”是基线采样，约 0.6 秒后出现数值；内存/磁盘卷约 10 秒刷新一次，卡片会显示真实采样时间；暂停时旧快照会标注“旧快照/暂停前”。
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
| 五阁 | `Ctrl+8` |
| 默认技能 | `Ctrl+7` |
| 用量统计 | `Ctrl+4` |
| 数据管理 | `Ctrl+5` |
| 资源 | `Ctrl+6` |
| 打开设置 | `Ctrl+,` |
| 关闭详情 / 返回技能矩阵 | `Esc` |
