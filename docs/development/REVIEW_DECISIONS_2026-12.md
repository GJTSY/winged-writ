# 2026-12 审查口径与契约决策

本文件记录 2026-12 代码审查（审查目录 `wire_E/sc-review`，发现编号 P0/P1/P2 与 Q1–Q16）的最终产品/开发口径。实现与文档（README、`docs/USER_GUIDE.md`、`docs/development/SKILLDECK_DB_PLAN.md`）发生冲突时，以本文件为准并同步修正文档。0.7 注入式技能管理对同步/验证/旧策略口径的调整见第 5 节与 [`INJECTION_MANAGEMENT_0.7.md`](INJECTION_MANAGEMENT_0.7.md)。

## 1. 目标口径总览（Q1–Q16）

| 问题 | 最终口径 |
|---|---|
| Q1 备份与恢复失败语义 | 写前、恢复前、删除前备份是安全前置条件，备份失败中止操作并报错；`pre-restore` 按解析后的恢复目标范围（global 或目标项目）创建；导入/恢复强制校验归档 `archive_sha256`、manifest、逐文件 `sha256`/大小/齐全性，先暂存校验再替换，失败保留原目标。 |
| Q2 `backups.maxVersionsPerFile` | 正式目标。按 `(category, key, relative file)` 保留最新 N 版，与按天数清理共同生效；设置项、默认 30 与文档保持一致。 |
| Q3 原子写强度 | 承诺“正常退出或被强杀后不出现半截文件”，不承诺 NTFS 断电级语义。写临时文件 + fsync + rename；仅对 Windows 占用类错误做回退，回退前保留原文件副本，禁止任意错误直接 `copyFile` 原地覆盖。 |
| Q4 用量隐私、历史与开关 | ① 无技能根时 fail-closed；不持久化完整 `command`/`workdir`，扫描期解析为技能内派生字段；旧表迁移清空旧敏感行并重扫。② 源库 `max(rowid)` 下降或 `page_count` 变化只重置游标/待查行并幂等重扫，不自动删除历史；仅显式重建/清除才清空。③ 多来源事件并集并按事件键去重；各源会话独立解析，工作树/父会话可用于项目归属。④ `usage.enabled=false` 时启动、refresh、rebuild、scan 全部不读源库，skipped 不写成错误。⑤ 默认启用时启动约 3.5 秒后台增量扫描（首次建立索引），文档写明；设置关闭后不读源库。 |
| Q5 路径边界 | 清理配置目标、移动目标父目录、默认根目录、技能源根、备份恢复目标必须做 realpath + 逐段 `lstat` 校验，拒绝 junction/symlink 越界；移动目标父目录非规范直接拒绝。 |
| Q6 保留注释 | “保留注释”包含 `policies`/`instructions` 数组内部及 `mcp` 段内部注释；只增删由羽书管理的元素，保留用户数组元素、顺序与注释。 |
| Q7 深度验证与 REST verify | `missingActive`、`staticIssues`、`stillVisible` 任一非空都不得显示“通过/synced”；REST `POST /projects/:id/skills/verify` 支持可选 `deep`/`model`，默认静态，仅显式 `deep=true` 才创建 OpenCode 会话调用模型，需写入敏感边界与 OpenAPI。（0.7 起 `stillVisible` 同值字段为 `unexpectedVisibleSkillIds`，通过要求 `unexpectedVisible`/`missingActive`/`staticIssues` 均为空，见第 5 节） |
| Q8 技能创建、重名、检查与配置基准 | ① `activate:false` 且同步开启时仍确保未激活技能不可见（0.6 写 deny；0.7 起改为注入式：只创建文件、不加入 `activeSkillIds`，不在允许集合即不可见，见第 5 节）。② 技能 ID 重名保持阻断，不隐式覆盖。③ 静态检查覆盖附属文本文件（限量、不执行、跳过二进制），`validate` 与创建预检共用规则。④ 全局 `opencode.json(c)` 的相对 `skills` 路径以配置文件所在目录为基准；同一作用域只取优先级最高的生效配置，不把多个候选并集，也不使用进程 cwd 兜底。 |
| Q9 预设与 PROJECT.md | 预设只自动激活项目自有 `scope==='project'`（`.opencode/skills`）技能，不自动激活项目内 `.claude/.agents` compat；手动改项目类型不自动重算，保留用户激活选择，用户显式点击“应用项目类型预设”才重算；创建/导入首次自动应用。`PROJECT.md` 的“工作上下文”只对 `real`/`coursework` 输出，`experiment`/`other` 不强制。 |
| Q10 跨入口契约 | Node 最低版本统一为 `>=22.13.0`，CLI 启动检查并提示；CLI/MCP 提供 `recover`；CLI 所有项目参数统一支持 ID/登记路径/向上发现，文档写 `<idOrPath>`；OpenAPI 补齐实际路由、参数/请求体/响应基础 schema 与安全声明并由测试校验路由无缺漏；CLI `validate`/`verify`/恢复等失败状态非 0 退出（含 `--json`）；REST `PATCH /settings` 拒绝任何 `api.*` 字段，不把 `***` 写回，token 轮换保留在 GUI，`api.enabled/port/token` 变化即时重启或由请求读取最新配置生效；错误码/状态码统一映射（未知异常 500，缺确认 `CONFIRM_REQUIRED`）。 |
| Q11 生命周期恢复 | 旧日志恢复失败以 `PROJECT_RECOVERY_REQUIRED` 硬阻塞同项目新操作；损坏/截断日志保留文件并在操作列表/恢复结果中显示为恢复必需，不静默忽略；pending 旧源重试保留已同步/验证状态；提交元数据前在注册表锁内按最新注册表复核嵌套/重叠；v1 路径回填只让当前登记路径保持开放，历史路径关闭区间。 |
| Q12 日志与诊断 | `token`/`secret`/`password`/`cookie`/`authorization` 等键与 `Bearer` 串永久脱敏；项目绝对路径、用户名、用户内容默认不写日志，诊断需要时用项目 ID/相对路径/哈希；Error 序列化保留 name/message/stack/code 并截断脱敏；日志文件轮转保留；CLI `doctor`、MCP 与 GUI 诊断可读取最近错误（含跨重启日志文件）。 |
| Q13 资源页 | OpenCode 共享服务后代同时命中多个项目时归“未归属/多项目歧义”并计数告警，不留在共享合计；内存/固定磁盘卷保留约 10 秒缓存可以接受，但界面必须显示真实采样时间/旧数据提示；资源页只读、仅 GUI IPC、不写数据库的边界不变。 |
| Q14 外观与界面 | API token 支持明文显示/隐藏（默认掩码）；灰度背景在自动模式下回退经典主题（classic 不被切成 auto），manual 模式尊重用户；OKLCH 取色/对比度不要求界面可调或数值展示；嵌入项目页技能详情同样拦截未保存修改；项目介绍与 Markdown 相对链接按项目根解析并安全打开（越界/非法路径禁用，禁止默认导航，不直接打开可执行/脚本文件）；主进程独立校验背景 WebP 尺寸/像素/体积，保存与旧背景清理串行、启动清理孤儿并保护当前引用。 |
| Q15 文件监听与 CLI 安装 | 监听缺失源目录的最近存在父目录/候选浅层以感知后续创建，`extraSources` 更新触发刷新，ignore 规则按相对路径；CLI 安装预检 Node 版本、临时文件原子替换、失败回滚/保留旧版，MCP 配置写前备份。 |
| Q16 旧目录迁移 | 旧 `skilldeck.db` 绝不以读写模式直接打开；先复制数据库及 `-wal/-shm` 到临时目录，对副本执行 `VACUUM INTO`，旧目录及其附属文件保持不变。 |

## 2. 已落地的数据与接口契约

### 2.1 `usage_file_touches`（schema v3）

不再保存原始 `workdir` 与完整 `command`。扫描时立即把工具输入解析为技能内目标，写入派生字段：

```sql
CREATE TABLE usage_file_touches (
  id INTEGER PRIMARY KEY,
  source_id INTEGER NOT NULL REFERENCES usage_sources(id) ON DELETE CASCADE,
  event_key TEXT NOT NULL,
  session_id TEXT NOT NULL,
  project_id TEXT,
  tool TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  file_path TEXT NOT NULL,      -- 技能内相对路径（目录带尾部 /）
  kind TEXT NOT NULL,           -- file | directory
  approximate INTEGER NOT NULL DEFAULT 0,
  timestamp INTEGER NOT NULL,
  UNIQUE (source_id, event_key)
);
```

- 技能根为空/扫描失败时 fail-closed，不写任何文件触达；仅保存能映射到技能目录或技能单文件的结果。
- 升级到 schema v3 会重建 `usage_file_touches`、清空旧游标/待查行并重置源扫描状态，下一次扫描重算文件明细；历史技能调用事件不因 rowid 下降或 VACUUM 被自动清空。
- 仅明确成功状态（`completed`/`success`/`done`）计完成；缺失状态与 running/pending 写入 `usage_pending_rows` 回查，error/failed/cancelled 不计调用。
- 多来源查询按事件键去重并集；会话按各源分别解析，OpenCode `project_id` 通过 `project` 表 worktree 回退归属。

### 2.2 备份、恢复与原子写

- `backupFile` 失败抛错，调用方不得继续覆盖写入；备份版本目录带随机后缀，默认与清理时都按 `maxVersionsPerFile` 裁剪；文件保留天数与版本数策略由设置页“清理过期备份”共同执行。
- 恢复技能备份：`pre-restore` 范围按解析后的目标 root/project；归档读取先做中央目录预检（条目数、声明解压大小、压缩比、重复条目、Windows 保留名/ADS/路径穿越），再按 manifest 白名单解压并校验逐文件大小与 sha256；单技能先写临时目录完整校验，再替换目标（覆盖前移入回收站，失败恢复原目标）。
- `exportSkillBackup` 默认拒绝覆盖已有 zip；显式 `overwrite`/`--overwrite` 才覆盖。
- 原子写 `atomicWriteText/Bytes` 使用临时文件 + fsync + rename；仅对 Windows 占用类错误回退，回退时先把原文件改名保留，成功后再删除，不原地截断覆盖。
- 备份/恢复错误码（REST/MCP 由 `resolveApiError` 映射）：`BACKUP_NOT_FOUND` 404、`CONFIRM_REQUIRED` 400、`BACKUP_INVALID`/`EXPORT_TARGET_EXISTS` 409 等。

### 2.3 项目生命周期与路径

- 项目/注册表锁：活进程锁不凭 mtime 过期；过期锁回收通过 `.reclaim` 互斥文件串行化，释放与心跳校验 nonce。
- 同卷大小写改名先落盘 `case-renaming` + `stagingPath` 再 rename；恢复支持从临时路径完成迁移或回滚原路径。
- 恢复失败的旧日志阻塞同项目新操作；损坏日志以 `corrupt`/`recovery-required` 记录暴露，保留文件不自动删除。
- 清理补偿按单条项目记录恢复注册表、仅当配置内容哈希仍等于清理后内容时才恢复配置备份。
- 路径 canonical 校验：项目父目录、默认根、relocate/配置目标、技能源根均要求真实路径且无 junction/symlink 越界；配置写入/清理目标必须位于真实项目根内。

### 2.4 入口契约

- REST `/health`、`/openapi.json` 公开；`/api/v1/*` 及 `/api/v1/openapi.json` 需 Bearer token，认证每次请求读取当前配置、常量时间比较；带 `Origin` 拒绝 403。
- REST `PATCH /api/v1/settings` 不接受 `api` 字段；`GET /settings` 继续打码 token 为 `***`；`api.*` 只能通过 GUI 管理/轮换。
- REST `verify`：`POST /api/v1/projects/:id/skills/verify` 可传 `{ deep?: boolean, model?: string }` 或查询参数；默认不调模型。
- CLI 失败状态（静态检查 `ok:false`、verify 非通过、恢复有失败项、备份恢复 errors、不可用用量等）退出码为 1；`--json` 不改变退出码语义。
- CLI 新命令：`writ projects operations recover [project] [--json]`；MCP 新工具：`recover_project_operations`。

### 2.5 日志、资源与界面

- 日志脱敏 + Error 字段规范化；`logs/app.log` 轮转；CLI `doctor` 输出 `lastErrors` 并读取历史日志 `[ERROR]` 行；MCP `get_project_skills` 返回 `sources` 与 `opencodeError`。
- 资源页 CPU 差值以采集脚本的 `cpuAtMs` 为锚点（与 Get-Process 读取对齐），首帧 CPU 继续为 `null`；访问状态要求 `cpuMs`/`commandLine`/`workingSetBytes`/`privateBytes` 四者全有才 `full`；不采集传输 `ExecutablePath`；共享服务后代多项目歧义归未归属并计数；磁盘根错误不透传路径；内存/磁盘卷展示真实采样时间；暂停时旧快照标旧数据。
- 渲染层：未保存修改守卫覆盖独立详情与项目页嵌入详情；异步加载/文件读取/项目同步使用请求序号或串行队列；灰度背景自动模式回退 classic；DataPage 写操作互斥且参数变化清空恢复预览；token 可切换明文/掩码；设置保存不覆盖保存期间的新编辑；Modal/Tabs/Menu 基础键盘与无障碍；相对链接安全解析并禁止默认导航（主进程拒绝符号链接和可执行/脚本扩展名）；大列表使用 memo/延迟搜索并关闭过量布局动画。
- 安全加固：开发模式 `will-navigate` 严格比较 origin；IPC 拒绝子框架/非主框架调用；渲染层加入 CSP meta（允许本地资源、`writ-media:`、blob/data 图片与本地 API 连接）；Electron `sandbox` 保持关闭并列入 roadmap 评估。

## 3. 审查发现的覆盖映射

- P0/P1、P2 问题按审查官《11-复核结论与最小修复批次》分批处理；新增 P2（`moveToTrash` 并发重名/回退、`backupFile` 同毫秒重名、`exportSkillBackup` 静默覆盖、资源暂停旧快照背景、旧日志损坏展示、`createSkillWithActivation` 半状态归入 M5 等）一并纳入。
- 原 05 F-03（WT `;`）按复核结论作为 Windows Terminal 兼容/加固修复：含 `;` 等元字符直接回退独立 PowerShell，并监测早期非零退出；不宣称已证实任意命令注入。
- 原 06 F3 的通过状态口径按 `cpuMs`/`commandLine`/`workingSetBytes`/`privateBytes` 四字段修正（不是仅检查工作集）。
- 统计口径：原始 93 条发现，P0=1；P1=34（含待确认 1）；P2=58（含待确认 3）；待确认目标 4 条归并为 16 组决策问题。

## 4. 验证约定

- 核心逻辑改动必须补 Vitest；界面/快捷键改动用 Playwright 或现有冒烟脚本；资源采集器/长跑测试按 `winged-writ-dev` 技能要求执行。
- 改架构、命令、数据格式或踩坑后同步更新全局技能 `winged-writ-dev`。
- 文档禁止写入 token、密码、个人邮箱与本机绝对路径。

## 5. 0.7 注入式技能管理补充

详细机制与数据/接口契约见 [`INJECTION_MANAGEMENT_0.7.md`](INJECTION_MANAGEMENT_0.7.md)。

- **控制方式**：0.7 起不再向项目 OpenCode 配置写入 `skill.use` deny/allow。羽书安装全局 OpenCode 插件 `~/.config/opencode/plugins/winged-writ-injection.js`（插件 ID `winged-writ.injection`，遵循 `XDG_CONFIG_HOME`），读取 `%APPDATA%\羽书\opencode-injection.json`（尊重 `WRIT_HOME`）；最终 `ctx.skill.transform` 对允许集合内技能设 `autoinvoke=true`，其余技能调用 `editor.remove(id)` 从该 location 注册表移除（旧编辑器回退 `autoinvoke=false`），因此 TUI `@` 补全与 `/api/skill` 也只显示注入集合；`permission.hook('evaluate')` 拦截未允许的 `skill` 工具调用（含 MCP `id@sha256:*` 资源），`prompt` hook 过滤未允许的 `@技能` 附件；状态文件变化热重载无需重启 OpenCode，缺失/损坏/版本不匹配时 fail-open 并报告。0.7.1 增加 `%APPDATA%\羽书\injection-catalog-probe` 探测 location 供统一目录读取完整注册表，并把 OpenCode location 查询从 CLI `--param` 改为路径查询（2.6.6 的 `--param` 会回退默认目录）；插件文件更新后不再做热替换，标记 `restartRequired` 并提示用户显式重启 OpenCode 共享服务（`opencode service restart`，会中断共享会话与运行中任务），插件启动时写运行时版本标记供检测。0.7.2 修复外部插件与内置 `config.compatibility`/`config.skill`/`config.policy` 的 transform 注册顺序竞争：插件在 setup 最开始订阅 `skill.updated`，通过 `ctx.skill.list()` 检查并按“先注册新 transform 到末尾、成功后 dispose 旧 transform”的方式保持自身始终在内置 transform 之后（不使用定时器），状态变化与请求 hook 同样触发位置校正。
- **统一集合与目录**：`activeSkillIds` / `config.injection.defaultSkillIds` 统一涵盖文件、OpenCode 内置、MCP（按服务器分组）、第三方插件/运行时与羽书自身技能；未托管项目或关闭注入的项目使用默认集合；新建/导入项目初始集合 = 默认集合 ∪ 项目类型预设；`SkillScope` 新增 `mcp`/`plugin`，归属无法精确匹配时标推断置信度，MCP 离线保留缓存并标 `unavailable/stale`。
- **对 Q6 的延续**：旧托管策略清理继续用 `jsonc-parser` 只删 sidecar 记录的托管 policies/instructions，保留用户策略、字段与注释；写前备份，失败中止或标 sidecar error。`strictSkills` 忽略；`includeBuiltins` 写入映射为内置技能 ID 批量增删。
- **对 Q7/Q8 的调整**：`syncEnabled` 语义改为“启用注入管理与项目介绍同步”；`activate:false` 只创建文件、不加入 `activeSkillIds`，不在允许集合即不可见；静态检查改为注入检查（插件安装/版本、状态文件、项目 active 一致、无旧托管策略、真实项目 location 的 `/api/skill` 中允许技能存在且 `autoinvoke !== false`、任何未注入技能仍出现在注册表都算问题）；深度验证新增 `injectedSkillIds` 与 `unexpectedVisibleSkillIds`（`stillVisibleInactiveSkillIds` 同值兼容保留），通过要求 unexpectedVisible/missingActive/staticIssues 均为空。
- **0.6 → 0.7 迁移**：启动时幂等执行 `ensureInjectionSetup()`：`injectionSchemaVersion<1` 的项目把旧 `includeBuiltins=true` 映射为加入 `opencode/report/browser` 到 `activeSkillIds` 并写入版本 1；清理 sidecar 记录的旧托管策略（写前备份，失败标 error）；写入状态文件并安装/更新插件；项目移动/重定位/清理/恢复与注册表监听会同步状态文件。
- **数据与接口**：SQLite schema v4 新增 `registry_skill_cache`、`registry_plugin_cache`；新增 REST `/api/v1/injection/status|repair|sync|restart-opencode?confirm=true|remove-plugin?confirm=true` 与 `GET/PUT /api/v1/default-skills`，`PATCH /api/v1/settings` 支持 `injection.*` 并继续拒绝 `api.*`；IPC `injection:status|repair|restart-opencode|remove-plugin|set-defaults|set-enabled`；CLI `writ injection status|sync|repair|restart-opencode --yes|remove-plugin --yes` 与 `writ default-skills list|set|add|remove`，`doctor` 输出 `injection`；MCP 新增 `get_injection_status`/`sync_injection`/`get_default_skills`/`set_default_skills`（总数 44，不提供移除插件或自动重启共享服务）。

## 6. 0.7.3 复核修复口径（2026-12-22）

- **验收基线**：`wire_E/sc-review-0.7.2` 复核报告与 `11-开发方确认问题回复.md`。
- **启动瞬态**：接受 OpenCode 2.6.6 宿主时序导致启动/重载短暂时序窗口，不要求第一次 `/api/skill` 就过滤；稳定后多次采样只含注入集合；瞬态期间 permission/prompt 闸门不依赖 transform，仍拒绝未允许技能并过滤 `@` 附件；文档不再声称完全无瞬态快照。
- **重启判定**：插件原子写运行时标记（含 pid/processStartedAt/instanceId）；主进程核对活跃共享服务 PID/启动时间，无法确认时保守保持 `restartRequired=true` 并给出原因；不再依赖 restartRequired meta 必须存在；插件状态字段严格校验，非法状态 fail-open；探测目录只等值豁免；cleanup 幂等 dispose transform/hooks。
- **跨进程一致性**：固定锁顺序 project lock → injection-state lock → config lock；config.json 读改写、项目写后状态同步与状态重建都在锁内读最新源并核对 revision；错误上抛；GUI 启动、repair 与所有写入口先执行幂等 0.6→0.7 迁移（纯只读 CLI/MCP 命令不触发迁移），迁移与插件安装错误通过 `InjectionStatus.migrationErrors` 可查询，`injection sync` 与 `repair` 保持同义并返回 `migration` 明细，统一文档/OpenAPI/CLI/MCP 描述。
- **离线与部分失败**：按 skill/plugin/mcp 来源独立缓存；失败保留对应缓存不 DELETE、返回 `available=false/stale=true`（MCP 服务器列表保留并标 stale，不降级已归类技能），错误汇总到 `InjectionStatus.catalogSources`/项目 `opencodeError`；恢复后清除 stale。
- **诊断**：`logs/app.log` 轮转并保留错误，日志脱敏 token/Bearer 与绝对路径/用户目录/UNC；GUI 诊断合并历史日志；MCP `get_injection_status` 返回 `lastErrors`，工具总数保持 44。
- **验证与 UI**：深度验证/静态检查负向数组持久化到 sidecar 并透传 overview；验证抛错写 error 并清空通过标记；UI 不客户端推导通过；移除注入插件 IPC/preload/设置页需 confirm；默认页/设置页反馈与 store 单一来源；watcher 监听 config/注入状态/runtime marker/插件文件；默认页保存前 flush 并串行化设置写。
- **生命周期/恢复**：M3/M5 同步失败保留已保存设置/登记与 sidecar error（可重试，不强制整笔回滚）；Q11 阻塞下沉到项目写原语并覆盖设置/激活/预设/介绍/验证/同步/技能创建/仅移除注册，统一 `PROJECT_RECOVERY_REQUIRED` 409（恢复内部 bypass）；大小写改名崩溃恢复转发 staging 或回滚，绝不删除唯一副本；alreadyCommitted 恢复仍幂等修正 DB 路径/区间/缓存。
- **预设与数据**：项目 manifest 记录可选 `presetSkillIds`；显式应用预设按 `(当前 active − 旧预设) ∪ 新预设` 保留默认/手选，coursework 关键词仅匹配 `scope==="project"`；v3 迁移清 pending 并 VACUUM/secure_delete/checkpoint 清除旧敏感字节；查询优先已存 `project_id`，按 `(source_id, session_id)` 关联多源会话。
- **其它 P2**：旧日志 pending 阻止新移动；备份清理分类目录不按 mtime 删除；恢复目标与全局技能创建 canonical 校验；同 ID 注册表生效定义优先、离线缓存 key 对齐；备份导出同秒唯一命名/覆盖原子性、原子写回滚失败抛出保留路径、恢复回滚失败提示副本位置；错误码映射、输入空白归一化、文档漂移与测试补齐。

## 7. 0.7.4 复核修复口径（2026-12-22）

- **验收基线**：`wire_E/sc-review-0.7.3` 复核报告与开发方确认口径（按推荐方案收口）。
- **服务进程与重启判定（Q1）**：`opencode service status` 失败/超时、找不到 CLI、非 Windows 或无法确认活跃共享服务 PID/启动时间统一归 `unknown` 并保守保持 `restartRequired=true` 且在 `restartReason` 说明；仅明确退出 0 且无 URL 判为 `not-running`。服务查询缓存 30s（失败 60s）并合并在途请求；真实 OpenCode 2.6.6 冒烟继续验证。
- **同 ID 与目录优先级（Q2）**：live 项目视图中项目注册表若选中项目文件技能，该文件保持生效且不被探针非文件定义 shadowed；view 失败不污染全局 skill 来源状态；插件 `skillIds` 在 skill 失败/plugin 成功时从缓存回填，且只输出 `available=1`；malformed JSON/缺 data 视为来源失败。
- **Q11 恢复阻塞范围（Q3）**：项目技能编辑、删除、移入回收站与 `createSkillWithActivation` 创建均纳入项目恢复守卫；`createSkillWithActivation` 在单次项目锁内完成守卫、创建与激活；无法解析 projectId 的损坏日志保守阻塞所有项目写；`writeProjectSidecar` 无 projectId 且存在日志时拒绝。
- **迁移与 sync/repair（Q4）**：`sync=repair` 同义，REST/CLI/MCP 统一返回状态 + `migration` 明细；启动迁移仅发生于 GUI 启动、repair 与写入口，只读命令不迁移；`ensureInjectionSetup` 的插件安装失败持久化到 `migrationErrors`，成功 repair 后清除。
- **诊断三端统一（Q5）**：CLI doctor / MCP get_injection_status / GUI 诊断统一最多 80 条最近错误；读取历史日志时再次脱敏；路径脱敏覆盖含空格路径、正斜杠盘符、UNC、`/root|/opt|/mnt|...` 等 POSIX 路径与短用户名；MCP 工具描述与文档补充 `lastErrors`。
- **并发与失败路径**：固定锁顺序 project → registry → injection-state → config；`syncInjectionStateLocked` 仅供已持锁/内部调用避免队列自阻塞；config DB 写失败抛 `CONFIG_WRITE_FAILED`；`reconcileInjectionSetup`/`removePluginAndDisable` 整段注入状态锁；registry 锁内守卫立即返回恢复 409 不等待项目锁；CLI `default-skills add/remove` 使用核心原子操作；项目 post-commit 状态同步失败写 sidecar error 与持久化 `stateSync` 错误且不伪装失败/回滚已提交内容；清理在 sync 失败时只记录 warning 并删除恢复日志；大小写改名 `alreadyCommitted` 使用精确保留大小写路径比较。
- **错误映射与隐私**：`PROJECT_RECOVERY_REQUIRED`/`PROJECT_OPERATION_RECOVERY_REQUIRED` 统一 409；恢复目标符号链接/junction、备份范围/清单/缺技能等用户错误文案映射 4xx；v3 迁移拆分 VACUUM 与 WAL checkpoint，检查 busy 并重试/显式报错。
- **缓存、用量与实时目录**：用量查询按 `(source_id, event_key)` 分组；项目 view 查询与探针并行；探针目录词法豁免且拒绝 junction；项目文件技能在 live 视图不被探针定义反向覆盖；`createSkill` 冷缓存仍拒绝已知内置 ID，key 解析大小写不敏感且 Windows 路径 slug 统一小写。
- **UI / watcher / 文档**：默认技能页保存携带基线校验，外部默认集变化时刷新并提示冲突，不静默覆盖；设置页订阅 `store.injection` 并显示目标/已加载版本、`restartReason`、迁移/来源/元信息错误；关闭同步时禁用并拦截项目批量操作；详情面板切换上下文重置操作态；页面共享 repair 健康判定 helper；watcher 监听新文件并抑制自身写入回环、窗口隐藏/最小化暂停并在恢复时刷新；文档同步清理 0.7.3 残留漂移；测试修正假通过/弱断言并补充 44 文件/277 用例。

## 8. 0.7.5 用量统计查询与增量索引优化（2026-12-23）

- **增量指纹（schema 兼容）**：`usage_sources.fingerprint` 升级为 JSON v2，记录 schema_version、源文件身份、page_count/page_size、各表上限与游标行锚点。普通 `page_count` 增长不再重置游标；仅在旧版指纹、schema_version/文件身份变化、page_count 缩小、rowid 上限下降或游标行锚点失配时重置；重置只重扫不删历史，依赖唯一事件键幂等；重建/清空仍按显式语义执行。
- **扫描算法**：V2/V1 工具记录改为单次多路径 `json_extract`，一次性解析工具字段；缓存 prepared statements，只有实际进入 pending 的行才执行 DELETE，pending 分块批量处理；路径映射命中技能根后才做 stat 并复用目录缓存；扫描末尾只有路径区间签名变化时才运行归属校正（校正同时写入 meta 签名）；清空历史重置 source 扫描状态与 meta 签名，避免下次非强制同步被误跳过；新扫描把遗留 running 记录标为 interrupted。
- **Worker 与并发**：GUI 的扫描、重建、API/IPC 刷新移入 `src/main/usage-worker.ts`（`worker_threads`），主进程只转发进度/取消/终态并支持退出时终止；`syncUsageDb`/`clearUsageDb` 使用跨进程 `usage` 锁（409 `USAGE_BUSY`，清空等待 30s），GUI 清空先取消扫描；退出清理半途任务留下的 running 状态由下次扫描接管。
- **查询聚合与索引**：`getUsageOverviewFromDb`/`getSkillUsageFromDb` 不再把全部事件/文件访问/会话读入 Node，改在 SQLite 按技能/来源/项目/文件分组，移除了冗余 GROUP BY/ORDER BY；技能详情的文件访问直接在 SQL 中按 `skill_id` 过滤。新增覆盖索引 `usage_file_group_idx`、`usage_file_project_group_idx`、`usage_event_group_idx`、`usage_event_project_group_idx`（作为 schema v5 索引，先完成 v3 表迁移后创建）；查询按是否选项目使用对应索引，保留原有时间范围、项目、技能过滤与空 project_id 的会话目录/父会话回退语义，保留多来源并集与事件键去重。
- **验证**：新增 `tests/unit/usage-optimization.test.ts` 覆盖 page_count 正常增长不重置、VACUUM/旧指纹安全重扫且不重复、清空后重建、与 raw 聚合在时间/项目/技能/多来源/空归属下的等价性；全量 45 文件 / 281 用例通过。合成 10 万事件 + 50 万文件访问基准：优化前 overview 全部约 2.0s；覆盖索引/提示后约 155ms（7 天约 40ms、项目约 12ms、技能详情约 11ms）。真实本机 1.5GB 源库全量扫描由约 30s 降到约 2.5s，强制刷新无变化数据约 0.7s，普通无变化跳过约 1ms（Worker 启动另约 130ms）；以上为诊断数据，不作为硬性通过阈值。

## 9. 技能等级与分级（2026-12-24）

- **概念拆分**：等级只表示单个技能累计使用量，不跨技能比较、不代表质量、不因不用而降级；分级只表示适用半径与性质，不代表高低。等级不落库，由累计调用次数（模型加载 + 用户 @，事件去重）实时派生；阈值集中在 `src/shared/skill-level.ts`，初版按本机 18 个已用技能/99 次/最高 18 次校准为 `0 / 1–4 / 5–14 / 15–49 / 50–199 / 200+`（未入门→初窥→小成→大成→圆满→化境）。状态标签（活跃/低频/沉寂/未启用）与完整五阁/筛选留后续。
- **分级语法**：`道/法/术/器/专` 单字为纯档；双字为“首字主范围 + 次字该范围内核性质”；次字相对首字（`器道`=特定技术栈内通用基底，`器术`=平台内专项技法）。方向/领域标签 1–3 个短标签、8 个场景枚举（含“开山创制”“设备/生活折腾”）；与形态/体例体检/好用度分开。分级不自动影响启用或注入。
- **创建时判别**：MCP `create_skill` 新增可选 `tier/domains/scenarios`；字段描述即提示词常量，不另加系统提示或模型调用；强调“只表示适用半径、不代表质量或强弱；等级另行统计”，并按实际范围从严/不确定留空。提示词常量 v1 冻结在 `src/shared/skill-classification.ts`，待老技能补录后按经验再评估 v2。
- **存储**：schema v6 新增 `skill_classifications`，主键 `(owner_kind, owner_id, skill_id)`，字段含 `tier/domains_json/scenarios_json/origin/content_hash/rule_version/classified_at/updated_at`；不写 `SKILL.md`，不依赖 `skill_cache`；项目归属按项目 ID 解析（项目移动/改名保留），运行时技能按 owner 隔离。分类读取在扫描、缓存读取、bootstrap 合并与详情统一挂载并覆盖旧值；内容哈希只在详情读取时计算 `stale` 提示，不清空不重判。
- **人工与补录**：`origin` 为 `creator/backfill/manual`；补录只填未分档记录，已有任何记录跳过；人工局部更新/覆盖/清除并标记 `manual`；`set_skill_classification` 只改数据库，不要求技能可写文件；未知归属不落 `global` 兜底。项目技能需要项目上下文；空更新/非法分级/超限标签/未知场景返回 `VALIDATION_ERROR`，创建时在建文件前拒绝。
- **接口与 GUI**：core 提供校验/读写/挂载；MCP 新增 `set_skill_classification`（工具总数 45），`create_skill/list_skills/get_skill` 透出 `classification`；REST 创建技能同步接受可选字段、OpenAPI 补描述；CLI 读取表格显示分级。IPC 新增 `skills:set-classification`/`skills:clear-classification`；GUI 卡片显示套印与“境界 · 次数”，详情头部显示套印、信息页签提供分级/标签编辑（含清空/来源/更新时间/过期提示），用量页签显示境界；编辑器不因只读来源禁用、独立于文件编辑状态并带上下文守卫。
- **验证**：新增 `tests/unit/skill-classification.test.ts`（共享校验/提示词/等级/DB v5→v6/创建/缓存/项目移动/同 ID 隔离/人工保护/只读内置分类）；扩展 `mcp.test.ts`、`api-validation.test.ts`，schema 版本断言更新为 6。全量 **46 个测试文件 / 292 个用例通过**，`typecheck`、`build` 通过。老技能全来源补录由开发代理在功能验收后执行并交用户复核。

## 10. 0.8.1 扩展口径（2026-12-24）

- **等级口径切换**：等级改按“使用回合”派生：同一 `(source, session, skill)` 内显式激活与读用型触达（`read/grep/glob`）按时间排序，间隔 ≤15 分钟合并；同一回合内 `@` 后模型再加载只算一次；`shell` 近似不进入等级。旧 `calls/modelCalls/userMentions/otherCalls/fileTouches` 保留作明细；阈值不变。旧索引升级时从现有事件/触达回填，清空/重建/取消/崩溃后靠 `usage_episode_dirty` 触发器与扫描收尾补算；`getUsageOverviewFromDb` 用持久 `usage_episodes` 聚合。
- **打磨足迹**：OpenCode `edit/write` 维护回合与羽书内成功写入事件（`create/update/write_file/create_file/delete_file/restore`）按 15 分钟归并；`create` 记为创制不计打磨；本地日志 best-effort、失败不回滚技能写入。仅详情用量页签展示，卡片不加徽标；文案不称“优化次数”。
- **方向词表与提示词 v2**：规范词表 15 类 + 别名映射（`src/shared/skill-domains.ts`）；保存/导入统一规范化，未知自定义保留；v7 迁移只归并已有记录中的已知别名，不改来源/规则版本；`SKILL_CLASSIFICATION_RULE_VERSION=2`，提示词 v2 强调单字优先、双字克制、方向从词表选、场景别全选；旧记录不自动重判。套印双字改为等大并排，去掉右下小字。
- **五阁/筛选/视觉/图谱**：新增“五阁”页（`Ctrl+8`）与 `pavilions` 视图；复杂筛选覆盖次字/方向/场景/形态/来源/状态/境界/口碑与排序；派生形态/状态阈值在 shared；半径尺、进度条动画、套印光泽遵守 reduced-motion；关系图谱由共享方向/场景/同套印或共同内核/共同项目启用构造确定性边，非模型语义相似，无新表。
- **口碑与模型评鉴**：schema v7 新增 `skill_reputation` 与 `skill_evaluations`；口碑 1–5 档 + ≤500 短评；评鉴必须显式确认，通过 `opencode run --file <临时快照> --archived`（不支持时降级回退）实现，快照 SKILL.md 截断至 60,000 字符并只含文件清单；结果结构化存储、每技能保留 20 条，`content_hash` 变化仅提示 stale；不自动改分类/口碑/启用/注入，不新增 MCP 评鉴工具。
- **自动启用/注入规则**：schema v7 新增 `injection_rules`、`injection_rule_applications(auto_added)`、`injection_rule_exclusions`；条件主范围/次字/方向/场景/最低境界，字段间 AND、列表内 OR，至少一个条件；默认空且停用。UI 启用规则前必须预览；只自动加入，不删除手动项；不再满足/停用只移除该规则自动加入项；手动移出记豁免且不自动加回，可显式清除豁免；项目 `syncEnabled=false` 跳过；锁顺序以新的 `auto-injection` 锁最外层，不嵌套 usage 锁内调用；不自动重启 OpenCode。触发生命周期：启动、分类变更/创建/导入、用量扫描/重建、规则 CRUD/手动重算。
- **CLI/REST/跨机分类**：CLI 新增 `skills classify` 与 `skills classification export/import`；REST 新增 `PUT/DELETE /api/v1/skills/{key}/classification` 并更新 OpenAPI；导出 JSON 仅含分类元数据（无路径/正文/口碑/评鉴），导入默认 keep-local、支持显式 prefer-incoming 与 project-map，记录级非法跳过；写入单事务，导入后触发规则重算。
- **schema v7 迁移**：新增全部 0.8.1 表与触发器；事务内归并已知方向别名、从旧事件重建回合；真实库升级前单独备份（当前迁移代码不自动快照）；失败回滚由迁移单测验证。
- **验证**：`typecheck`；全量 Vitest **53 个测试文件 / 315 个用例**通过（新增用量回合、打磨、分类导出导入、口碑/评鉴、自动规则、洞察纯函数、REST+CLI 分类用例；既有分类/版本期望随 v2/v7 更新）；`npm run build` 通过；安装版与真实库副本迁移验证记录见交付说明。
