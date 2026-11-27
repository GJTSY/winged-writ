import type { FeatureStatus, IntroStatus, ProjectIntro, ProjectType } from '../../../shared/types'

export function emptyIntro(name: string): ProjectIntro {
  return {
    schemaVersion: 1,
    name,
    tagline: '',
    summary: '',
    status: 'active',
    techStack: [],
    features: [],
    architecture: '',
    directoryGuide: [],
    gettingStarted: [],
    conventions: [],
    roadmap: [],
    links: [],
    updatedAt: new Date().toISOString()
  }
}

export function cloneIntro(intro: ProjectIntro | null, fallbackName: string): ProjectIntro {
  return intro ? structuredClone(intro) : emptyIntro(fallbackName)
}

export function introCompleteness(intro: ProjectIntro | null): number {
  if (!intro) return 0
  const checks = [
    Boolean(intro.tagline?.trim()),
    Boolean(intro.summary.trim()),
    intro.techStack.length > 0,
    intro.features.length > 0,
    Boolean(intro.architecture?.trim()),
    intro.directoryGuide.length > 0,
    intro.gettingStarted.length > 0,
    intro.conventions.length > 0,
    intro.roadmap.length > 0,
    intro.links.length > 0
  ]
  return Math.round((checks.filter(Boolean).length / checks.length) * 100)
}

export const introStatusOptions: Array<{ value: IntroStatus; label: string }> = [
  { value: 'planning', label: '规划中' },
  { value: 'active', label: '进行中' },
  { value: 'paused', label: '暂停' },
  { value: 'done', label: '已完成' },
  { value: 'archived', label: '已归档' }
]

export const featureStatusOptions: Array<{ value: FeatureStatus; label: string }> = [
  { value: 'planned', label: '计划中' },
  { value: 'in-progress', label: '进行中' },
  { value: 'done', label: '已完成' }
]

export const projectTypeOptions: Array<{ value: ProjectType; label: string; hint: string }> = [
  { value: 'real', label: '实际项目', hint: '默认只激活项目本地技能，不套用作业交付流程' },
  { value: 'coursework', label: '课程作业', hint: '默认激活作业、报告、PPT/交付类技能' },
  { value: 'experiment', label: '实验项目', hint: '默认只激活项目本地技能，适合算法/实验代码' },
  { value: 'other', label: '其他', hint: '不自动添加任何全局技能' }
]

export function aiIntroPrompt(projectName: string, projectPath: string): string {
  return `请为下面的项目生成一份项目介绍，并调用 SkillDeck 的 set_project_intro 工具写入；不要只输出 Markdown。

项目名称：${projectName}
项目路径：${projectPath}

要求：
1. 只写能从项目文件验证的事实，不要编造功能、指标或技术栈。
2. summary 用 2-5 句话；architecture 用 Markdown；features 列核心功能；directoryGuide 列真实存在的目录；gettingStarted 给可执行命令。
3. JSON 结构必须符合：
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
4. 先读取 README、package.json / pom.xml / requirements.txt / Cargo.toml 等清单，再决定 techStack。
5. 如果当前目录属于 SkillDeck 项目，可以省略 project 参数；否则传 project 为项目路径。`
}
