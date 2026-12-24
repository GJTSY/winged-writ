import type { ReactNode } from 'react'
import type { SkillGraph, SkillGraphEdge, SkillGraphEdgeKind, SkillGraphNode } from '../../../shared/skill-graph'
import { buildSkillNeighborhood } from '../../../shared/skill-graph'
import { EmptyState } from './ui'

export const SKILL_GRAPH_EDGE_LABELS: Record<SkillGraphEdgeKind, string> = {
  domain: '同方向',
  scenario: '同场景',
  seal: '同套印/内核',
  project: '同项目启用'
}

const WIDTH = 760
const HEIGHT = 480

function nodeRadius(episodes: number): number {
  return Math.max(26, Math.min(46, 26 + Math.log2(Math.max(1, episodes) + 1) * 3.2))
}

function edgeDescription(edge: SkillGraphEdge): string {
  const parts = edge.kinds.map((kind) => SKILL_GRAPH_EDGE_LABELS[kind])
  if (edge.sharedDomains.length) parts.push(`方向：${edge.sharedDomains.join('、')}`)
  if (edge.sharedScenarios.length) parts.push(`场景：${edge.sharedScenarios.join('、')}`)
  if (edge.sharedProjects.length) parts.push(`共同项目：${edge.sharedProjects.length} 个`)
  return parts.join('；')
}

function degreeMap(graph: SkillGraph): Map<string, number> {
  const map = new Map<string, number>()
  for (const edge of graph.edges) {
    map.set(edge.source, (map.get(edge.source) ?? 0) + 1)
    map.set(edge.target, (map.get(edge.target) ?? 0) + 1)
  }
  return map
}

export function SkillGraphView({
  graph,
  focusKey,
  onFocus,
  onOpen
}: {
  graph: SkillGraph
  focusKey?: string
  onFocus: (key: string) => void
  onOpen: (key: string) => void
}): ReactNode {
  if (!graph.edges.length) {
    return (
      <EmptyState
        title="暂时没有可连接的关系"
        description="技能之间需要共享方向/场景、相同套印或共同在某个项目中启用后才会出现关系边。也可以编辑分类标签后再来看。"
      />
    )
  }
  const degrees = degreeMap(graph)
  const nodeKeys = new Set(graph.nodes.map((node) => node.key))
  const fallbackFocus = [...degrees.entries()]
    .filter(([key]) => nodeKeys.has(key))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))[0]?.[0]
  const effectiveFocus = focusKey && nodeKeys.has(focusKey) ? focusKey : fallbackFocus
  if (!effectiveFocus) {
    return <EmptyState title="暂时没有可展示的关系" description="当前筛选条件下没有节点。" />
  }
  const neighborhood = buildSkillNeighborhood(graph, effectiveFocus, 10)
  const focusNode = neighborhood.nodes.find((node) => node.key === effectiveFocus)
  if (!focusNode) {
    return <EmptyState title="暂时没有可展示的关系" description="当前选中技能没有可展示的连接。" />
  }
  const neighbors = neighborhood.nodes.filter((node) => node.key !== effectiveFocus)
  const positions = new Map<string, { x: number; y: number }>()
  const center = { x: WIDTH / 2, y: HEIGHT / 2 }
  positions.set(effectiveFocus, center)
  const radius = Math.min(185, 110 + neighbors.length * 8)
  neighbors.forEach((node, index) => {
    const angle = (Math.PI * 2 * index) / Math.max(1, neighbors.length) - Math.PI / 2
    positions.set(node.key, {
      x: center.x + Math.cos(angle) * radius,
      y: center.y + Math.sin(angle) * (radius * 0.78)
    })
  })
  const nodeByKey = new Map<string, SkillGraphNode>(neighborhood.nodes.map((node) => [node.key, node]))
  const renderNode = (node: SkillGraphNode, isFocus = false): ReactNode => {
    const position = positions.get(node.key)
    if (!position) return null
    const size = nodeRadius(node.useEpisodes)
    return (
      <button
        key={node.key}
        type="button"
        className={`graph-node ${isFocus ? 'focus' : ''}`}
        data-primary={node.primary ?? 'none'}
        style={{
          left: `${(position.x / WIDTH) * 100}%`,
          top: `${(position.y / HEIGHT) * 100}%`,
          width: size,
          height: size
        }}
        title={`${node.name}（${node.id}）${node.tier ? ` · 分级 ${node.tier}` : ' · 未分档'} · ${node.useEpisodes} 次使用\n单击查看关系，双击打开详情`}
        onClick={() => onFocus(node.key)}
        onDoubleClick={(event) => {
          event.preventDefault()
          onOpen(node.key)
        }}
      >
        <span className="graph-node-char">{node.primary ?? '未'}</span>
        <span className="graph-node-label">{node.name}</span>
      </button>
    )
  }
  return (
    <div className="graph-canvas-wrap">
      <div className="graph-canvas" style={{ aspectRatio: `${WIDTH} / ${HEIGHT}` }}>
        <svg
          className="graph-edges"
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          {neighborhood.edges.map((edge) => {
            const from = positions.get(edge.source)
            const to = positions.get(edge.target)
            if (!from || !to) return null
            const primaryKind = edge.kinds[0] ?? 'domain'
            return (
              <line
                key={`${edge.source}-${edge.target}`}
                x1={from.x}
                y1={from.y}
                x2={to.x}
                y2={to.y}
                className={`graph-edge graph-edge-${primaryKind}`}
                strokeWidth={Math.min(4, 1.2 + edge.weight * 0.35)}
              >
                <title>{`${nodeByKey.get(edge.source)?.name ?? edge.source} ↔ ${nodeByKey.get(edge.target)?.name ?? edge.target}：${edgeDescription(edge)}`}</title>
              </line>
            )
          })}
        </svg>
        {neighbors.map((node) => renderNode(node))}
        {renderNode(focusNode, true)}
      </div>
      <div className="graph-relations-list">
        {neighborhood.edges
          .slice()
          .sort((a, b) => b.weight - a.weight)
          .map((edge) => {
            const otherKey = edge.source === effectiveFocus ? edge.target : edge.source
            const other = nodeByKey.get(otherKey)
            if (!other) return null
            return (
              <button
                key={`${edge.source}-${edge.target}`}
                type="button"
                className="graph-relation-row"
                onClick={() => onFocus(other.key)}
                onDoubleClick={() => onOpen(other.key)}
              >
                <span className="font-[600]">{other.name}</span>
                <span className="text-[var(--muted)]">{edgeDescription(edge)}</span>
              </button>
            )
          })}
      </div>
    </div>
  )
}
