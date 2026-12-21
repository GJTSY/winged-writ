# 可复制给 OpenCode / LLM 的提示词

下面三段提示词可直接复制使用。它们依赖羽书的 MCP 工具（或 CLI）。在羽书设置页点击“安装 MCP 到 OpenCode”可写入全局 MCP 配置；也可手动复制页面给出的配置片段。若当前工作目录本身是已导入的羽书项目，`project` 参数可以省略；否则请传入项目路径或项目 ID。

可用的相关 MCP 工具：`list_skills`、`get_skill`、`validate_skill`、`create_skill`、`write_skill_file`、`get_project_skills`、`set_project_skills`、`sync_project_skills`、`verify_project_skills`、`get_project`、`get_project_intro`、`set_project_intro`、`validate_project_intro`、`get_current_project`，以及 0.7 新增的 `get_injection_status`、`sync_injection`、`get_default_skills`、`set_default_skills`。

---

## (a) 生成项目介绍并写入

> 复制下面整段，把“项目名称 / 项目路径”替换为实际值。

```text
请为下面的项目生成一份项目介绍，并调用羽书的 set_project_intro 工具写入；不要只输出 Markdown。

项目名称：<项目名称>
项目路径：<项目路径>

要求：
1. 只写能从项目文件验证的事实，不要编造功能、指标或技术栈。
2. 先读取 README、package.json / pom.xml / requirements.txt / Cargo.toml 等清单，再决定 techStack。
3. summary 用 2-5 句话；architecture 用 Markdown；features 列核心功能；directoryGuide 只列真实存在的目录；gettingStarted 给可执行命令。
4. 输出必须是严格符合下面结构的 JSON：
{
  "schemaVersion": 1,
  "name": "项目名",
  "tagline": "一句话简介",
  "summary": "2-5 句简介",
  "status": "active | planning | paused | done | archived",
  "techStack": [{ "name": "Electron", "category": "桌面框架", "version": "45.x" }],
  "features": [{ "title": "功能名", "description": "说明", "status": "planned | in-progress | done" }],
  "architecture": "Markdown",
  "directoryGuide": [{ "path": "src/main", "purpose": "主进程" }],
  "gettingStarted": [{ "step": "安装依赖", "command": "npm install" }],
  "conventions": ["约定1"],
  "roadmap": ["下一步"],
  "links": [{ "label": "README", "url": "README.md" }]
}
5. 写入前可先调用 validate_project_intro 校验；写入时如果当前目录属于羽书项目可省略 project 参数，否则传项目路径。
6. 完成后告诉我写入是否成功，以及完整度是多少（可用 get_project_intro）。
```

字段含义、枚举和规则详见 `docs/INTRO_FORMAT.md`。CLI 等价写法：把上述 JSON 存成文件后执行 `writ intro set --file <文件>`。

---

## (b) 检查技能并激活 / 取消激活

```text
请使用羽书的 MCP 工具管理这个项目的技能激活：

1. 先调用 get_project_skills（必要时省略 project，使用当前项目）列出可用技能、当前 activeSkillIds 和同步状态；也可以调用 list_skills 按名称/ID/description 搜索。
2. 按下面的目标给出你打算激活的技能 ID 列表，并说明每个技能的用途（依据 get_skill 读到的 description / 提示词）。
   目标：<用自然语言描述哪些能力需要、哪些不需要，例如“只保留代码审查和文档技能，其余关闭”>
3. 我确认后再调用 set_project_skills，把 activeSkillIds 设置为最终列表（sync 保持默认 true）。0.7 起由全局 OpenCode 注入插件按 activeSkillIds 控制模型可见性，不再写新的 policies deny；未加入列表的文件、内置、MCP、插件技能都不会被模型看到。
4. 设置完成后调用 verify_project_skills 做一次验证，汇报注入状态、injectedSkillIds、unexpectedVisibleSkillIds、missingActiveSkillIds 和 staticIssues。

注意：内置、MCP、插件技能都是普通的 activeSkillIds 项，可以统一加入或移除；旧 includeBuiltins/strictSkills 仅兼容保留，不要依赖它们；删除/移动文件等破坏性操作不要在未经我确认时执行。
```

安全说明：`set_project_skills` 会改变项目激活列表并刷新注入状态；`write_skill_file` / `update_skill` / 删除类操作只在用户明确要求时使用。MCP 工具返回 `{ "ok": true, "data": ... }` 或 `{ "ok": false, "error": ... }`，失败时把 error 原样报告给我。

CLI 等价命令参考：`writ skills-active [project]` 查看、`writ skills-active <project> --set id1,id2` 设置、`writ sync [project]` 同步、`writ injection status --json` 查看注入状态、`writ default-skills list --json` 查看默认技能。

---

## (c) 诊断“某个技能为什么可见”

```text
请诊断为什么技能 <技能 ID> 在当前项目里仍然可见（或没有被模型列出）。按步骤排查并用证据回答：

1. 调用 list_skills 和 get_skill 查看该技能的 scope、sourceKind、ownerLabel、provenanceConfidence、registered、shadowed、autoinvoke 以及 description；description 写得太宽泛会让模型自动发现它。
2. 调用 get_project_skills 查看该项目的 activeSkillIds、注入状态与来源；如果它已激活，可见是预期行为；如果未激活，继续看下一步。未托管项目则用 get_default_skills 检查默认集合。
3. 调用 get_injection_status 查看全局注入插件是否已安装、版本一致、状态文件是否有效和 runtimePlugin 状态；必要时先用 sync_injection 同步/修复。
4. 调用 verify_project_skills 先做静态注入检查（deep=false），确认注入插件/状态文件同步、旧托管策略已清理，且 OpenCode 注册表中期望技能 autoinvoke=true、未注入技能隐藏。
5. 再做深度验证：调用 verify_project_skills，参数 deep=true，model 使用免费模型 opencode-go/hy4-flash-free（默认即此模型；可通过环境变量 WRIT_VERIFY_MODEL 覆盖）。它会创建一个 OpenCode 会话，让模型列出当前真实可见的技能 ID。比较 unexpectedVisibleSkillIds（兼容 stillVisibleInactiveSkillIds）和 missingActiveSkillIds。
6. 结合结果给出结论：是 OpenCode 注入插件未加载/未重载、状态文件未同步、description/autoinvoke 配置问题，还是旧策略/用户权限 deny 阻断。需要修复时先告诉我方案，待我确认后再写配置或技能文件。

注意：深度验证会调用 `opencode run --auto --model opencode-go/hy4-flash-free`，需要一个可用的 OpenCode 可执行文件与后台服务；如果未安装或模型不可用，报告原始错误信息，不要猜测结果。
```

### 关于深度验证与免费模型

- **静态注入检查**：读取注入插件/状态文件状态、项目 activeSkillIds 与真实项目 location 的 OpenCode `/api/skill` 注册表，检查期望技能的注册与 autoinvoke 状态、未注入技能是否已从注册表移除，并检查旧托管策略是否清理。它不启动模型会话，速度快，但不能证明模型眼中的真实可见列表。
- **深度验证**：在目标项目目录执行 `opencode run --auto --model opencode-go/hy4-flash-free --format json`，让模型仅输出当前会话可见的技能 ID 数组，再与期望列表对比。默认模型是 `opencode-go/hy4-flash-free`（免费），CLI 用 `--model` 或环境变量 `WRIT_VERIFY_MODEL` 指定其它模型。该操作会创建 OpenCode 会话，且依赖 OpenCode 已安装、模型可用。
- 若报告 unexpectedVisibleSkillIds，常见原因是注入插件未加载/OpenCode 尚未重载、状态文件未同步，或用户自定义 deny 策略影响；可先用静态检查定位，再用深度验证复核。

CLI 等价命令：`writ verify [project]` 做静态检查，`writ verify [project] --deep` 做深度验证（可加 `--model <模型>`）。
