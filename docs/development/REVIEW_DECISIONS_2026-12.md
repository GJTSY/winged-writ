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
- **跨进程一致性**：固定锁顺序 project lock → injection-state lock → config lock；config.json 读改写、项目写后状态同步与状态重建都在锁内读最新源并核对 revision；错误上抛；CLI/MCP 启动及写入口先执行幂等 0.6→0.7 迁移，迁移错误通过 `InjectionStatus.migrationErrors` 可查询，`injection sync` 与 `repair` 保持同义并统一文档/OpenAPI/CLI/MCP 描述。
- **离线与部分失败**：按 skill/plugin/mcp 来源独立缓存；失败保留对应缓存不 DELETE、返回 `available=false/stale=true`（MCP 服务器列表保留并标 stale，不降级已归类技能），错误汇总到 `InjectionStatus.catalogSources`/项目 `opencodeError`；恢复后清除 stale。
- **诊断**：`logs/app.log` 轮转并保留错误，日志脱敏 token/Bearer 与绝对路径/用户目录/UNC；GUI 诊断合并历史日志；MCP `get_injection_status` 返回 `lastErrors`，工具总数保持 44。
- **验证与 UI**：深度验证/静态检查负向数组持久化到 sidecar 并透传 overview；验证抛错写 error 并清空通过标记；UI 不客户端推导通过；移除注入插件 IPC/preload/设置页需 confirm；默认页/设置页反馈与 store 单一来源；watcher 监听 config/注入状态/runtime marker/插件文件；默认页保存前 flush 并串行化设置写。
- **生命周期/恢复**：M3/M5 同步失败保留已保存设置/登记与 sidecar error（可重试，不强制整笔回滚）；Q11 阻塞下沉到项目写原语并覆盖设置/激活/预设/介绍/验证/同步/技能创建/仅移除注册，统一 `PROJECT_RECOVERY_REQUIRED` 409（恢复内部 bypass）；大小写改名崩溃恢复转发 staging 或回滚，绝不删除唯一副本；alreadyCommitted 恢复仍幂等修正 DB 路径/区间/缓存。
- **预设与数据**：项目 manifest 记录可选 `presetSkillIds`；显式应用预设按 `(当前 active − 旧预设) ∪ 新预设` 保留默认/手选，coursework 关键词仅匹配 `scope==="project"`；v3 迁移清 pending 并 VACUUM/secure_delete/checkpoint 清除旧敏感字节；查询优先已存 `project_id`，按 `(source_id, session_id)` 关联多源会话。
- **其它 P2**：旧日志 pending 阻止新移动；备份清理分类目录不按 mtime 删除；恢复目标与全局技能创建 canonical 校验；同 ID 注册表生效定义优先、离线缓存 key 对齐；备份导出同秒唯一命名/覆盖原子性、原子写回滚失败抛出保留路径、恢复回滚失败提示副本位置；错误码映射、输入空白归一化、文档漂移与测试补齐。
