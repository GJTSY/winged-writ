/**
 * 方向/技术栈规范词表与别名映射。
 * 说明：词表仅用于归并相似方向，不影响分级、等级或技能注入。
 */
export const SKILL_DOMAIN_VOCABULARY = [
  '软件工程',
  '前端',
  '后端',
  '移动端',
  '桌面端',
  '数据库',
  '数据/AI',
  'LLM/Agent',
  '系统与安全',
  '网络',
  '图形/3D',
  '工具链',
  '文档/展示',
  '交付与协作',
  '设备与运维'
] as const

export type SkillDomain = (typeof SKILL_DOMAIN_VOCABULARY)[number]

const VOCABULARY_SET = new Set<string>(SKILL_DOMAIN_VOCABULARY)

/** 历史补录与常见别名 → 规范方向。键统一使用小写、去首尾空白。 */
export const SKILL_DOMAIN_ALIASES: Readonly<Record<string, SkillDomain>> = {
  // 软件工程
  软件工程: '软件工程',
  'software engineering': '软件工程',
  版本协作: '软件工程',
  架构设计: '软件工程',
  项目开发: '软件工程',
  重构迁移: '软件工程',
  '重构/迁移': '软件工程',
  审查质量: '软件工程',
  '审查/质量': '软件工程',
  验证测试: '软件工程',
  '验证/测试': '软件工程',
  测试: '软件工程',
  协作: '软件工程',
  '规划/协作': '软件工程',
  本地优先: '软件工程',
  // 前端
  前端: '前端',
  'front-end': '前端',
  frontend: '前端',
  // 后端
  后端: '后端',
  '后端/服务': '后端',
  服务端: '后端',
  'java/spring': '后端',
  spring: '后端',
  'java/spring/boot': '后端',
  // 移动端
  移动端: '移动端',
  android: '移动端',
  安卓: '移动端',
  ios: '移动端',
  // 桌面端
  桌面端: '桌面端',
  electron: '桌面端',
  windows: '桌面端',
  'windows 桌面': '桌面端',
  // 数据库
  数据库: '数据库',
  sqlite: '数据库',
  数据存储: '数据库',
  // 数据 / AI
  '数据/ai': '数据/AI',
  'ai/机器学习': '数据/AI',
  机器学习: '数据/AI',
  'yolo/视觉': '数据/AI',
  计算机视觉: '数据/AI',
  '脑电/数据采集': '数据/AI',
  数据采集: '数据/AI',
  数据处理: '数据/AI',
  ai: '数据/AI',
  // LLM / Agent
  'llm/agent': 'LLM/Agent',
  llm: 'LLM/Agent',
  agent: 'LLM/Agent',
  '大模型/agent': 'LLM/Agent',
  // 系统与安全
  系统与安全: '系统与安全',
  系统底层: '系统与安全',
  '逆向/hook': '系统与安全',
  逆向: '系统与安全',
  安全: '系统与安全',
  '安全/逆向': '系统与安全',
  '安全/逆向工程': '系统与安全',
  '刷机/系统改造': '系统与安全',
  刷机: '系统与安全',
  // 网络
  网络: '网络',
  '网络/协议': '网络',
  // 图形 / 3D
  '图形/3d': '图形/3D',
  '3d/图形': '图形/3D',
  '3d': '图形/3D',
  图形: '图形/3D',
  几何建模: '图形/3D',
  数学可视化: '图形/3D',
  可视化: '图形/3D',
  // 工具链
  工具链: '工具链',
  opencode: '工具链',
  'git/github': '工具链',
  git: '工具链',
  github: '工具链',
  浏览器: '工具链',
  自动化: '工具链',
  '自动化/脚本': '工具链',
  // 文档 / 展示
  '文档/展示': '文档/展示',
  文档: '文档/展示',
  '文档/视觉': '文档/展示',
  '文档/转换': '文档/展示',
  'word/pdf': '文档/展示',
  '演示/展示': '文档/展示',
  '教育/演示': '文档/展示',
  '试题/试卷': '文档/展示',
  本地化: '文档/展示',
  '竞赛/文创': '文档/展示',
  设计: '文档/展示',
  // 交付 / 协作
  '交付/协作': '交付与协作',
  交付: '交付与协作',
  '作业/实验': '交付与协作',
  项目盘点: '交付与协作',
  // 设备 / 运维
  '设备/运维': '设备与运维',
  系统运维: '设备与运维',
  设备折腾: '设备与运维',
  '设备/生活折腾': '设备与运维',
  '一加7/设备档案': '设备与运维',
  硬件: '设备与运维',
  运维: '设备与运维'
}

function aliasKey(value: string): string {
  return value.trim().toLowerCase()
}

/** 把任意方向标签映射到规范词；未命中别名时保留用户原始短标签。 */
export function canonicalizeSkillDomain(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (VOCABULARY_SET.has(trimmed)) return trimmed
  return SKILL_DOMAIN_ALIASES[aliasKey(trimmed)] ?? trimmed
}

export function isCanonicalSkillDomain(value: string): value is SkillDomain {
  return VOCABULARY_SET.has(value)
}

/** 仅规范化别名，用于历史数据迁移；不修改无法识别的自定义标签。 */
export function normalizeStoredDomainLabels(values: readonly string[]): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const raw of values) {
    if (typeof raw !== 'string') continue
    const canonical = canonicalizeSkillDomain(raw)
    if (!canonical) continue
    const key = canonical.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(canonical)
  }
  return result
}
