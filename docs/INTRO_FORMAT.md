# `.writ/intro.json` 格式规范（schemaVersion 1）

羽书把每个项目的介绍统一存成项目根目录下的 `.writ/intro.json`。应用读取它并在项目首页渲染；保存时还会生成同目录的 `.writ/PROJECT.md`。`PROJECT.md` 顶部带有“由 intro.json 生成、请勿直接编辑”的注释，应始终以 `intro.json` 为数据源。

写入途径（任选其一）：

- 羽书 MCP 工具 `set_project_intro`（推荐给 LLM）；可先用 `validate_project_intro` 只校验不写入。
- CLI：`writ intro set --file <文件.json>`（`-` 表示从 stdin 读取）。
- 应用内“编辑介绍”对话框的表单或 JSON 模式；保存前会调用校验。

相关实现：`src/shared/types.ts` 的 `ProjectIntro`、`src/core/intro.ts` 的 `ProjectIntroSchema` / `validateIntro` / `writeProjectIntro`。

## 顶层字段

下表对照 Zod 校验（`src/core/intro.ts`）与 TypeScript 类型（`src/shared/types.ts`）。“必填”指 Zod 是否要求该键出现；带默认值的键省略时会被自动补上。`string().trim()` 表示值会先去掉首尾空白，因此“非空”指去空白后长度至少 1。

| 字段 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `schemaVersion` | `1` 字面量 | 否（默认补 1） | `1` | 必须是 `1`；其它值校验失败。 |
| `name` | `string`，trim 后非空 | **是** | 无 | 项目名称，不能为空。 |
| `tagline` | `string` | 否 | `""` | 一句话简介。 |
| `summary` | `string` | 否（Zod 默认 `""`） | `""` | 项目简介，支持 Markdown。TS 类型里写作必填 `string`，校验层允许省略。 |
| `status` | 枚举 `IntroStatus` | 否 | `"active"` | 见下方枚举。 |
| `techStack` | `TechItem[]` | 否 | `[]` | 技术栈列表。 |
| `features` | `FeatureItem[]` | 否 | `[]` | 核心功能列表。 |
| `architecture` | `string` | 否 | `""` | 架构说明，支持 Markdown。 |
| `directoryGuide` | `DirectoryItem[]` | 否 | `[]` | 目录导览。 |
| `gettingStarted` | `GettingStartedItem[]` | 否 | `[]` | 快速开始步骤。 |
| `conventions` | `string[]` | 否 | `[]` | 开发约定，每行/每项一条。 |
| `roadmap` | `string[]` | 否 | `[]` | 路线图 / 待办。 |
| `links` | `LinkItem[]` | 否 | `[]` | 相关链接。 |
| `updatedAt` | `string` | 否 | 无 | ISO 时间字符串。**写入时会被应用用当前时间覆盖**，无需手写。 |

Zod 的 `z.object(...)` 对未知字段采取“忽略/剥离”策略：多余键不会导致校验失败，但不会保留到输出数据中。

## 枚举

- `status`（`IntroStatus`）：`planning`（规划中）、`active`（进行中，默认）、`paused`（暂停）、`done`（已完成）、`archived`（已归档）。
- `features[].status`（`FeatureStatus`）：`planned`（计划中，默认）、`in-progress`（进行中）、`done`（已完成）。

## 数组元素结构

`TechItem`：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `name` | `string`，trim 后非空 | **是** | 技术名称，如 `Electron`。 |
| `category` | `string` | 否 | 分类，如 `桌面框架`；生成 Markdown 时空值归入“其他”。 |
| `version` | `string` | 否 | 版本，如 `45.x`。 |
| `note` | `string` | 否 | 备注。 |

`FeatureItem`：

| 字段 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `title` | `string`，trim 后非空 | **是** | 功能名。 |
| `description` | `string` | 否 | 无 | 功能说明。 |
| `status` | 枚举 `FeatureStatus` | 否 | `"planned"` | TS 类型里必填，校验层允许省略并补默认值。 |

`DirectoryItem`：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `path` | `string`，trim 后非空 | **是** | 真实存在的目录路径。 |
| `purpose` | `string`，trim 后非空 | **是** | 该目录的用途。 |

`GettingStartedItem`：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `step` | `string`，trim 后非空 | **是** | 步骤名称。 |
| `command` | `string` | 否 | 可执行命令。 |
| `note` | `string` | 否 | 补充说明。 |

`LinkItem`：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `label` | `string`，trim 后非空 | **是** | 链接显示名。 |
| `url` | `string`，trim 后非空 | **是** | URL 或相对路径，如 `README.md`。相对路径按项目根解析并校验不越界；可执行/脚本文件不会直接打开。 |

> 注：项目页的“工作上下文”提示只对 `real` 和 `coursework` 项目类型输出，`experiment`/`other` 不强制提示作业流程。

## Markdown 能力

`summary` 与 `architecture` 在编辑界面标注为“Markdown”，渲染时经 Markdown 预览处理（项目首页用 `react-markdown`）。其余字段按普通文本或列表渲染；`directoryGuide` 渲染为表格时会对 `purpose` 中的 `|` 做转义。写 Markdown 时记得在 JSON 字符串里把换行写成 `\n`。

## 示例

```json
{
  "schemaVersion": 1,
  "name": "My Electron App",
  "tagline": "一个基于 Electron + React 的桌面工具",
  "summary": "## 简介\n\n这是一个用于演示羽书介绍格式的示例项目。\n\n- 主进程负责窗口与文件系统\n- 渲染进程使用 React 构建界面",
  "status": "active",
  "techStack": [
    { "name": "Electron", "category": "桌面框架", "version": "45.x" },
    { "name": "React", "category": "前端框架", "version": "19.x" },
    { "name": "TypeScript", "category": "语言" }
  ],
  "features": [
    { "title": "技能矩阵", "description": "扫描并展示本机可用的 OpenCode 技能", "status": "done" },
    { "title": "项目介绍", "description": "统一格式的 markdown 项目首页", "status": "in-progress" }
  ],
  "architecture": "主进程（Node.js）通过 IPC 暴露 core 层能力，渲染进程（React）通过 preload 的 `window.writ` 调用。\n\n- `src/main`：Electron 主进程\n- `src/renderer`：React 界面\n- `src/core`：与平台无关的业务逻辑",
  "directoryGuide": [
    { "path": "src/main", "purpose": "主进程入口与 IPC" },
    { "path": "src/renderer", "purpose": "React 渲染进程" },
    { "path": "src/core", "purpose": "核心业务逻辑" },
    { "path": "docs", "purpose": "项目文档" }
  ],
  "gettingStarted": [
    { "step": "安装依赖", "command": "npm install" },
    { "step": "开发模式", "command": "npm run dev" },
    { "step": "构建", "command": "npm run build" }
  ],
  "conventions": [
    "使用 UTF-8 编码，不写 BOM",
    "共享类型放在 src/shared/types.ts"
  ],
  "roadmap": [
    "补充自动化测试",
    "完善离线文档"
  ],
  "links": [
    { "label": "README", "url": "README.md" }
  ],
  "updatedAt": "2026-01-01T00:00:00.000Z"
}
```

可直接复制的模板文件见 `resources/templates/intro.example.json`；机器可读的 JSON Schema（draft 2020-12）见 `resources/templates/intro.schema.json`。

## 内容规则（写给 LLM / 自动化）

1. **只写能从项目文件验证的事实。** 先读 `README.md`、`package.json`、`pom.xml`、`requirements.txt`、`Cargo.toml` 等清单，再决定 `techStack`、`summary`、`gettingStarted`。
2. **不要编造功能、指标或技术栈。** 不确定的特性不要写进 `features`；没有数字的指标不要凭空生成。
3. `summary` 用 2–5 句话；`architecture` 用 Markdown；`directoryGuide` 只列真实存在的目录；`gettingStarted` 给可执行的命令。
4. 输出必须是**符合上面格式的 JSON**，不要只输出 Markdown 或自然语言描述。
5. 生成后**调用 `set_project_intro` 工具写入**（或由用户执行 `writ intro set --file <文件>`）；不要只把 JSON 贴在对话里就结束。可先用 `validate_project_intro` 检查。
6. 如果当前工作目录属于某个羽书项目，可省略 `project` 参数；否则传入项目路径或项目 ID。
7. 写入会同时刷新 `.writ/PROJECT.md`；若项目开启了同步，还会维护 OpenCode 配置的 `instructions` 并清理羽书托管旧策略（不再写新的 `policies` deny）。`updatedAt` 由应用覆盖，不需要提供。

## 完整度计算

项目卡片上的“介绍完整度”共 10 项检查：`tagline`、`summary` 是否非空；`techStack`、`features`、`architecture`、`directoryGuide`、`gettingStarted`、`conventions`、`roadmap`、`links` 是否非空。`name` 是必填字段，不参与完整度计算。按命中比例四舍五入成百分比，仅作填写进度提示，不影响校验通过与否。
