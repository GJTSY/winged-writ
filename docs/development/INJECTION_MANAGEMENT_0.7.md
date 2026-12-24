# 羽书 0.7 注入式技能管理

0.7 将技能可见性从“在项目配置写 `skill.use deny` 遮盖”改为“全局 OpenCode 注入插件按允许集合控制模型可见列表”。未纳入羽书的项目也受默认技能集合管理，不再自动看到全部全局/兼容技能。

## 核心机制

- 全局插件：`~/.config/opencode/plugins/winged-writ-injection.js`（遵循 `XDG_CONFIG_HOME`，插件 ID `winged-writ.injection`，纯 ESM，无外部依赖，不修改用户 `opencode.json`）。
- 保留允许技能、移除未注入技能（0.7.1 起）：插件在 OpenCode 激活完成后追加最终 `ctx.skill.transform`，对每个注册技能（同时兼容 2.6.6 真实 `{location,data}` 与旧数组形状）：
  - 允许集合内：`autoinvoke = true`
  - 其余：调用 `editor.remove(id)` 从该 location 的技能注册表移除（OpenCode 内置 policy 插件使用同一能力）；若旧版编辑器不支持 `remove`，回退为 `autoinvoke = false`
  - 因此真实项目与未托管目录的 `/api/skill` 及 TUI `@` 补全都只包含当前注入集合，模型提示词同样只看到允许技能。
- 目录探测：羽书在 `%APPDATA%\羽书\injection-catalog-probe`（尊重 `WRIT_HOME`，随状态文件同步创建）保留一个空探测目录；插件仅对词法路径等于探测目录的 location 本身跳过过滤（不接受其任意后代；探测目录被替换为指向项目的 junction/符号链接时不会豁免真实项目）；羽书创建/同步探测目录时也拒绝符号链接/junction，让 `/api/skill`、`/api/plugin`、`/api/mcp` 仍返回完整目录，供羽书统一管理文件、内置、MCP、第三方插件与羽书自身来源的技能。正常项目只把 `viewPath` 指定的项目 location 注册表作为有效可见性，完整目录缓存写入全局 location。
- OpenCode 2.6.6 的 `opencode api get --param "location[directory]=..."` 会忽略该参数并返回默认目录；项目级查询必须把 `location[directory]` 编码进请求路径（`/api/skill?location%5Bdirectory%5D=...`）。
- 闸门：
  - 模型提示词 `<available_skills>` 由 OpenCode 仅渲染 `autoinvoke !== false` 且有 description 的技能。
  - `ctx.permission.hook("evaluate")` 对 `action === "skill"` 且资源不在允许集合（含 MCP `id@sha256:*` 版本资源）的调用强制 `deny`。
  - `ctx.session.hook("prompt")` 过滤不允许的 `prompt.skills` 附件（`@技能`）。
- MCP 技能 resolver 仍可能先触发一次 `skills/get` 再被 permission hook 拦截（不返回/泄漏技能正文）。
  - 最终 transform 顺序（0.7.2 修复）：OpenCode 2.6.6 每个 location 依次激活内置 pre、外部插件、内置 post（`opencode.config.compatibility` → `opencode.config.skill` → `opencode.config.policy` 等）；skill 注册表每次 reload 都从空重建并按 transform 注册顺序执行，外部插件若排在 `opencode.config.skill` 之前，其移除结果会被后者重新 `editor.add` 的全部技能覆盖。0.7.2 在 setup 最开始（任何 await 之前）订阅 `skill.updated` 并保存 transform 句柄；每次 `skill.updated` 事件、prompt/context/compaction/generate hook 与状态文件变化后调用 `ctx.skill.list()` 检查注册表，若发现未允许技能或允许技能 `autoinvoke !== true`，先注册新 transform（追加到末尾）成功后再 `dispose` 旧 transform（OpenCode 的 register/dispose 自身会重载，不再额外调用 `ctx.skill.reload()`）；setup 末尾也注册一次兜底 transform。权限校准只对 `action === "skill"` 触发。若内置 transform 在当前插件之后才注册，其产生的 `skill.updated` 会再次把插件 transform 移到末尾。全程不使用定时器，也不热替换已运行的插件模块。启动/重载存在宿主时序导致的短暂时序窗口（已知边界）：稳定后只出现注入集合；瞬态期间 permission/prompt 闸门不依赖 transform，仍拒绝未允许技能并过滤 `@` 附件；不承诺瞬态期间 `/api/skill` 元数据绝不出现全量。
  - 插件更新（0.7.1 起）：插件只在 OpenCode 正常启动与状态文件变化时注册/应用 transform，不再尝试热替换已经运行的插件模块。插件文件更新后羽书记录 `restartRequired`，由用户在界面/CLI/REST 显式确认重启 OpenCode 共享服务（`opencode service restart`，会中断共享该服务的所有会话与运行中任务）后生效。插件 setup 原子写 `%APPDATA%\羽书\opencode-injection-runtime.json`（`pluginVersion`/`loadedAt`/`processStartedAt`/`pid`/`instanceId`）；主进程核对活跃共享服务 PID/启动时间：只有 marker 版本一致、PID 等于活跃共享服务、启动时间与活跃服务一致且不早于插件文件更新时间（允许 2 秒误差）时 `restartRequired` 才为 false；仅 `opencode service status` 明确退出 0 且无服务 URL 时判为未运行并允许 false；`service status` 失败/超时、找不到 CLI、非 Windows 或无法取到活跃服务 PID/时间、marker 缺失/损坏/来自其他临时进程时一律保守保持 `restartRequired=true` 并在 `restartReason` 说明。服务进程查询缓存 30 秒（失败/未知 60 秒）并合并并发请求。
- 状态文件：`%APPDATA%\羽书\opencode-injection.json`（尊重 `WRIT_HOME`）：

```json
{
  "schemaVersion": 1,
  "revision": "内容哈希",
  "updatedAt": "ISO",
  "enabled": true,
  "defaultSkillIds": ["opencode", "report", "browser"],
  "projects": [
    {
      "id": "prj_...",
      "path": "项目登记路径",
      "canonicalPath": "项目真实路径",
      "injectionEnabled": true,
      "activeSkillIds": ["文件/内置/MCP/插件技能 ID"]
    }
  ]
}
```

- 项目匹配：OpenCode `location.directory` / `project.directory` / `project.canonical` 经 realpath 后按 Windows 大小写不敏感最长前缀匹配；命中的已启用项目使用 `activeSkillIds`，未托管项目、未匹配目录或项目关闭注入使用 `defaultSkillIds`。未在集合中的新技能默认隐藏。
- 插件通过 `fs.watchFile` 轮询监听状态文件，无需重启 OpenCode；状态从有效变为缺失/损坏/版本不符/`enabled=false` 时 dispose 旧 transform 触发宿主 reload 恢复 fail-open，不再残留旧过滤。
- 全局注入开关 `config.injection.enabled=false` 时状态文件 `enabled=false`，插件保留但所有过滤停用；`remove-plugin` 会关闭开关并把插件文件移入回收站。
- 状态文件缺失、损坏或版本不匹配时插件 fail-open（不做过滤），避免残留插件锁死 OpenCode；插件侧 `normalizeState` 与宿主 `InjectionStateSchema` 一致地严格校验字段类型，非法状态按 disabled fail-open，`writ doctor` 与设置页会报告。
- 插件 cleanup 显式、幂等地 dispose 保存的 transform 与 hook 句柄（OpenCode 关闭 activation scope 时也会自动释放）；探测目录按词法路径等值豁免且创建/同步时拒绝 junction；MCP 资源只剥离精确 `@sha256:<64位小写hex>` 后缀；状态/诊断元信息写入失败通过 `metaErrors` 暴露。
- 不把技能视为安全沙箱；隐藏不等于阻止模型通过 shell/read 访问磁盘文件。

## 统一技能目录

- `SkillScope` 新增 `mcp`、`plugin`；`SkillSummary` 新增 `sourceKind`、`ownerId`、`ownerLabel`、`provenanceConfidence`、`available`、`stale`、`lastSeenAt`。
- 扫描器继续扫描文件来源，并从探测 location 通过 `/api/skill`、`/api/plugin`、`/api/mcp` 刷新完整注册表目录；项目扫描另外用真实项目 location 的 `/api/skill` 作为当前有效注册表：
  - 文件技能：与扫描路径匹配时 `sourceKind=file`、`provenanceConfidence=exact`。
  - 内置技能：已知内置 ID（`opencode`/`report`/`browser`）识别为 `builtin`；待将来 OpenCode 新内置技能归入运行时/插件并仍可统一开关。
  - MCP 技能：ID 为 `<server>:<name>`、path 为 `skill://...` 时归为 `mcp`，按服务器分组；离线时保留上次缓存并标记 `available=false`/`stale=true`。
  - 第三方插件/运行时技能：其余 `skill://` 或未匹配扫描路径的磁盘技能归为 `plugin`，能匹配本地插件路径时记录归属（exact），否则标记未归属/推断；带冒号但不在 MCP 服务器列表中的 `skill://` ID 归为插件命名空间（inferred）而非一律判 MCP。
  - 同 ID 以 OpenCode 注册表生效定义为准；羽书独立扫描获取的文件 shadowing 信息保留（被注册表非文件定义覆盖时标 `shadowed=true`）。
- SQLite schema v4 新增 `registry_skill_cache` 与 `registry_plugin_cache`，统一目录的完整注册表缓存写入全局 location（内容来自探测目录）。按 API 来源独立判定离线/部分失败：`/api/skill` 失败保留技能缓存行并在返回时标 `available=false/stale=true`；`/api/plugin` 失败保留插件缓存不 DELETE 并标 stale（`RegistryPluginSummary.available/stale`）；`/api/mcp` 失败保留上次 MCP 服务器列表缓存并标 stale、不降级已归类 MCP 技能；失败来源与错误在 `InjectionStatus.catalogSources` 与技能响应 `opencodeError` 中可见，恢复后清除 stale；`/api/skill` 失败而 `/api/plugin` 成功时从缓存回填 `registryPlugins[].skillIds`，项目 view 失败不污染全局 skill 来源状态；malformed JSON/缺 `data` 数组按来源失败处理并保留缓存；插件 `skillIds` 仅含 `available=1` 技能；view 查询与探针并行。缓存 key 统一按 kind/owner/id/path slug（Windows 路径小写），离线读取与在线扫描一致。
- 所有来源（文件、内置、MCP、第三方插件、羽书自身技能）使用同一 `activeSkillIds` / `defaultSkillIds` 集合和同一套开关，不作豁免。插件本身启停仍由 OpenCode 配置管理，羽书展示其状态与错误；羽书注入插件可在设置页修复/移除。

## 默认技能与项目注入

- 顶级“默认技能”页面（`Ctrl+7`）：
  - 展示注入开关、插件安装/版本/运行时状态、状态文件与路径（路径支持一键复制）、修复/重装、待重启提示与“重启 OpenCode 服务”（需确认）、停用并移除插件（需确认）、刷新目录；应用启动若发现插件已更新且待重启，侧边栏“默认技能”显示提示标记并弹 toast。
  - 选择未托管项目默认注入集合 `config.injection.defaultSkillIds`（含内置、MCP 服务器分组、插件分组、全局/兼容/自定义文件技能分组；支持搜索、组开关、单技能开关）；外部 CLI/MCP/REST 修改默认集合时以上下文基线/冲突校验拒绝静默覆盖。
  - 新建/导入项目的初始 `activeSkillIds = defaultSkillIds ∪ 项目内技能预设`，项目 manifest 记录 `presetSkillIds`（只含 `scope==="project"` 的项目自有预设）。显式“应用项目类型预设”按 `(当前 active − 旧 presetSkillIds) ∪ 新预设` 重算，保留默认集合与用户手选；旧项目缺少 `presetSkillIds` 时首次应用只追加新预设，不猜测旧预设删除手选。
  - 展示第三方插件与羽书插入插件信息、状态、版本、错误与推断提供的技能 ID。
- 项目页：`activeSkillIds` 统一包含所有来源技能；移除单独的 `includeBuiltins`/`strictSkills` 特殊 UI；`syncEnabled` 文案改为“启用注入管理与项目介绍同步”。旧 `includeBuiltins`/`strictSkills` 字段保留读取兼容，`includeBuiltins` 写入会映射为内置 ID 批量增删，`strictSkills` 忽略。
- 配置 `config.injection = { enabled: true, defaultSkillIds: ['opencode','report','browser'] }`；设置页旧 `config.activation.*` 占位面板移除。

## 配置同步与验证

- 0.7 不再写入 `policies` deny/allow。`syncProjectConfig` 只负责：
  - 仅移除 sidecar 记录的羽书托管旧 policies/instructions（保留未记录在 sidecar 的用户手写 `.writ/PROJECT.md` instruction）；
  - 重新写入 `.writ/PROJECT.md` 的 `instructions`（如开启 `injectIntro`）；
  - 更新 sidecar `managedPolicies=[]`、`managedInstructions`、`target`/`hash`/`state`。
- 静态注入检查：
  - 全局注入开启、插件已安装且版本一致、状态文件有效并包含当前项目最新 `activeSkillIds`；
  - sidecar 不残留旧托管策略；
  - 从真实项目 location 读取的 OpenCode `/api/skill` 注册表中，允许且有 description 的技能必须存在且 `autoinvoke !== false`；
  - 任何不在 `activeSkillIds` 中的技能仍出现在项目注册表都判定为问题（即使 `autoinvoke=false`）；旧插件或未生效会被检出。
- 深度验证：`expectedVisible = 允许且存在且有 description 的技能`；`unexpectedVisibleSkillIds`（兼容 `stillVisibleInactiveSkillIds`）为模型列出但不在期望集合的 ID；`missingActiveSkillIds` 为期望却未被模型列出的 ID；`injectedSkillIds` 返回当前允许列表。仅 `unexpectedVisible`、`missingActive`、`staticIssues` 均为空才通过；负向数组持久化到 sidecar 并由 overview/ActivationStatus 透传，重开页面仍显示；验证抛错写 `state:"error"` 并清空通过标记，不得显示“通过”。

## 0.6 → 0.7 迁移

GUI 启动时 `ensureInjectionSetup()` 幂等执行；repair/sync 与所有会写 `config.injection`/项目 `activeSkillIds`/项目技能文件的写入口先确保幂等迁移；纯只读 CLI/MCP 命令（`--help`/`--version`/`injection status`/`doctor` 等）不触发迁移副作用：

1. 校验/迁移项目 manifest：`injectionSchemaVersion < 1` 时把旧 `includeBuiltins=true` 映射为加入 `opencode/report/browser` 到 `activeSkillIds`，写入 `injectionSchemaVersion=1`。
2. 对 sidecar 仍有 `managedPolicies` 的项目在项目锁内清理旧托管策略（保留用户策略、字段与注释；保留 `PROJECT.md` instructions），写前备份；失败在 sidecar 标 error 并记录日志，不静默成功。
3. 写入注入状态文件并安装/更新全局插件（`enabled=true`）；若插件文件内容发生变化，标记 `restartRequired` 提示用户重启 OpenCode 服务（若 OpenCode 尚未加载新版本）。
4. 注册表/配置/状态/运行时标记/插件文件监听与项目移动/重定位/清理/恢复等操作同步刷新状态文件；迁移错误与插件安装失败写入 meta 并随 `InjectionStatus.migrationErrors` 输出；`sync`/`repair` 返回 `migration` 明细。
5. 跨进程锁顺序固定为 **project lock → injection-state lock → config lock**；config.json 读改写、项目 manifest 修改与状态重建均在锁内读取最新源并核对 revision，错误不再吞掉；DB 写失败抛 `CONFIG_WRITE_FAILED`；`reconcileInjectionSetup`/`removePluginAndDisable` 纳入注入状态临界区；持有 registry 锁时不等待项目锁；项目写后状态同步失败保留提交并写 sidecar error 与 `stateSync` 元信息错误，成功同步后清除。

## 接口

- IPC：`injection:status|repair|restart-opencode|remove-plugin|set-defaults|set-enabled`；`injection:restart-opencode` 需显式 `confirm=true`；`skills.scan` 返回 `registryPlugins`；Bootstrap 含 `injection` 与 `registryPlugins`。
- REST：
  - `GET /api/v1/injection/status`（含 `restartRequired`/`restartReason`/`loadedPluginVersion`/`migrationErrors`/`catalogSources`/`metaErrors`）
  - `POST /api/v1/injection/repair`、`POST /api/v1/injection/sync`（二者同义：幂等迁移、强制重建状态并安装/更新插件，可能置 `restartRequired`，响应含 `migration` 明细）
  - `POST /api/v1/injection/restart-opencode?confirm=true`（需要确认；会中断所有共享 OpenCode 会话与运行中任务）
  - `POST /api/v1/injection/remove-plugin?confirm=true`（需要确认）
  - `GET/PUT /api/v1/default-skills`
  - `PATCH /api/v1/settings` 支持 `injection.*`，仍拒绝 `api.*`
  - OpenAPI 同步并由路由测试校验。
  - 诊断：GUI `settings:diagnostics`、CLI `doctor` 与 MCP `get_injection_status` 统一读取最近 80 条错误（历史日志读取时再次脱敏）；MCP `lastErrors` 不新增工具，维持 44 个。
- CLI：
  - `writ injection status|sync|repair|restart-opencode --yes|remove-plugin --yes`
  - `writ default-skills list|set [ids...]|set --clear|add <id>|remove <id>`
  - `writ doctor` 输出 `injection`。
- MCP：新增 `get_injection_status`、`sync_injection`、`get_default_skills`、`set_default_skills`（工具总数 44）；不提供移除插件或自动重启 OpenCode 服务能力，只在状态里返回 `restartRequired` 并提示用户显式重启。

## 测试

- `tests/unit/injection.test.ts`：状态文件/修订稳定、探测目录创建、插件安装/移除、`restartRequired` 与运行时版本标记、插件运行时 transform（`editor.remove` 与回退 `autoinvoke=false`）/permission/prompt、探测 location 豁免、OpenCode location 查询参数编码、无效状态 fail-open、0.6→0.7 迁移与幂等；以及 0.7.2 顺序回归：外部插件先于内置 `config.skill` 注册时经 `skill.updated` 移到末尾、内置先注册时不重复移动、内置再次追加时重新移到末尾、状态文件热更新后保持末尾、重复事件不震荡。
- `tests/unit/skill-catalog.test.ts`：探测 location 返回完整目录、项目 location 只返回有效注入集合、完整目录缓存写入全局 location。
- `tests/unit/api-injection.test.ts`：REST 注入状态/默认技能/修复/确认重启 OpenCode/确认移除/settings 注入开关。
- `tests/unit/cli.test.ts`、`tests/unit/mcp.test.ts`：新命令与 44 个 MCP 工具。
- 0.7.5 时点 `npm test`：45 个测试文件 / 281 个用例全部通过（0.7.4 补齐锁并发、配置/元信息错误、post-commit 同步失败、清理日志、损坏无 projectId 日志、错误码/日志路径脱敏、缓存部分失败、服务进程识别与解析、scanner live 优先级、renderer store 与 073 回归；0.7.5 补齐用量增量指纹/VACUUM 幂等、清空后重建、查询聚合对照/多来源与索引基准，以及 Worker 刷新入口）。0.8.0 时点更新为 46 个测试文件 / 292 个用例，并新增 `set_skill_classification` 等 MCP 工具至 45 个；详见 `REVIEW_DECISIONS_2026-12.md` 第 9 节与 `SKILL_LEVEL_AND_CLASSIFICATION.md`。
- 隔离真实 OpenCode 2.6.6 冒烟（本地 `scripts/smoke-injection.ts`）：旧插件启动只设置 `autoinvoke` → 写入新插件并重启隔离服务 → 6 个托管项目首次启动加载完成后均只出现各自 active（并持续稳定）、未托管项目只出现默认集合、探测目录保留完整目录、状态文件原子更新后热重载且其他项目保持正确、插件的 `winged-writ.injection` active。
