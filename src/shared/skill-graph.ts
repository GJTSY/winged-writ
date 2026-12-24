import { parseSkillTier, type SkillClassification } from './skill-classification.js'

export type SkillGraphEdgeKind = 'domain' | 'scenario' | 'seal' | 'project'

export interface SkillGraphInput {
  key: string
  id: string
  name: string
  classification?: Pick<SkillClassification, 'tier' | 'domains' | 'scenarios'>
  activeInProjectIds?: string[]
  useEpisodes?: number
}

export interface SkillGraphNode {
  key: string
  id: string
  name: string
  tier?: string
  primary?: string
  inner?: string
  domains: string[]
  scenarios: string[]
  useEpisodes: number
}

export interface SkillGraphEdge {
  source: string
  target: string
  kinds: SkillGraphEdgeKind[]
  weight: number
  sharedDomains: string[]
  sharedScenarios: string[]
  sharedProjects: string[]
}

export interface SkillGraph {
  nodes: SkillGraphNode[]
  edges: SkillGraphEdge[]
}

function normalizeLabel(value: string): string {
  return value.trim().toLowerCase()
}

/**
 * 基于本地分类标签、套印与项目启用集合生成关系图谱。
 * 边是确定性的“共同属性”，不是模型语义相似度；没有标签/共用项的技能不会连边。
 */
export function buildSkillGraph(skills: readonly SkillGraphInput[]): SkillGraph {
  const nodes: SkillGraphNode[] = skills.map((skill) => {
    const parsed = skill.classification ? parseSkillTier(skill.classification.tier) : null
    return {
      key: skill.key,
      id: skill.id,
      name: skill.name,
      tier: skill.classification?.tier,
      primary: parsed?.primary,
      inner: parsed?.inner,
      domains: [...new Set(skill.classification?.domains ?? [])],
      scenarios: [...new Set(skill.classification?.scenarios ?? [])],
      useEpisodes: Math.max(0, Math.floor(skill.useEpisodes ?? 0))
    }
  })
  const edges: SkillGraphEdge[] = []
  for (let i = 0; i < skills.length; i += 1) {
    for (let j = i + 1; j < skills.length; j += 1) {
      const a = skills[i]
      const b = skills[j]
      const aDomains = new Map((a.classification?.domains ?? []).map((d) => [normalizeLabel(d), d]))
      const sharedDomains: string[] = []
      for (const domain of b.classification?.domains ?? []) {
        const hit = aDomains.get(normalizeLabel(domain))
        if (hit && !sharedDomains.includes(hit)) sharedDomains.push(hit)
      }
      const bScenarios = new Set(b.classification?.scenarios ?? [])
      const sharedScenarios = [...new Set(a.classification?.scenarios ?? [])].filter((scenario) =>
        bScenarios.has(scenario)
      )
      const aProjects = new Set(a.activeInProjectIds ?? [])
      const sharedProjects = [...new Set(b.activeInProjectIds ?? [])].filter((id) => aProjects.has(id))
      const aTier = a.classification?.tier
      const bTier = b.classification?.tier
      const aParsed = aTier ? parseSkillTier(aTier) : null
      const bParsed = bTier ? parseSkillTier(bTier) : null
      const sameSeal =
        Boolean(aTier && bTier && aTier === bTier) ||
        Boolean(aParsed?.inner && bParsed?.inner && aParsed.inner === bParsed.inner)
      const kinds: SkillGraphEdgeKind[] = []
      let weight = 0
      if (sharedDomains.length) {
        kinds.push('domain')
        weight += 3 + sharedDomains.length
      }
      if (sharedScenarios.length) {
        kinds.push('scenario')
        weight += 1 + Math.min(3, sharedScenarios.length) * 0.5
      }
      if (sameSeal) {
        kinds.push('seal')
        weight += 2
      }
      if (sharedProjects.length) {
        kinds.push('project')
        weight += 2 + sharedProjects.length
      }
      if (!kinds.length) continue
      edges.push({
        source: a.key,
        target: b.key,
        kinds,
        weight,
        sharedDomains,
        sharedScenarios,
        sharedProjects
      })
    }
  }
  return { nodes, edges }
}

/** 取某节点的邻域（按权重取前 limit 条边，邻居节点一并保留）。 */
export function buildSkillNeighborhood(graph: SkillGraph, focusKey: string, limit = 8): SkillGraph {
  const incident = graph.edges
    .filter((edge) => edge.source === focusKey || edge.target === focusKey)
    .sort((a, b) => b.weight - a.weight || a.target.localeCompare(b.target, 'zh-CN'))
    .slice(0, Math.max(1, limit))
  const keep = new Set<string>([focusKey])
  for (const edge of incident) {
    keep.add(edge.source)
    keep.add(edge.target)
  }
  return {
    nodes: graph.nodes.filter((node) => keep.has(node.key)),
    edges: incident
  }
}
