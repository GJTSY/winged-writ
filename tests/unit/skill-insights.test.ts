import { describe, expect, it } from 'vitest'
import {
  canonicalizeSkillDomain,
  normalizeStoredDomainLabels,
  SKILL_DOMAIN_VOCABULARY
} from '../../src/shared/skill-domains.js'
import {
  deriveSkillActivityState,
  deriveSkillForm,
  isSkillEnabledLocally,
  SKILL_ACTIVE_DAYS,
  SKILL_LOW_ACTIVITY_DAYS,
  SKILL_STATE_DAY_MS
} from '../../src/shared/skill-insights.js'
import { buildSkillGraph, buildSkillNeighborhood } from '../../src/shared/skill-graph.js'
import {
  matchesAutoInjectionRule,
  normalizeAutoInjectionConditions,
  normalizeAutoInjectionRuleInput,
  realmRank,
  ruleConditionsSummary,
  type AutoRuleCandidate
} from '../../src/shared/auto-injection.js'

const NOW = 1_800_000_000_000

describe('direction vocabulary', () => {
  it('maps aliases to canonical vocabulary and keeps unknown custom tags', () => {
    expect(SKILL_DOMAIN_VOCABULARY).toHaveLength(15)
    expect(canonicalizeSkillDomain(' Android ')).toBe('移动端')
    expect(canonicalizeSkillDomain('SQLite')).toBe('数据库')
    expect(canonicalizeSkillDomain('OpenCode')).toBe('工具链')
    expect(canonicalizeSkillDomain('自研方向')).toBe('自研方向')
    expect(normalizeStoredDomainLabels(['Android', '移动端', 'SQLite', '自定义'])).toEqual([
      '移动端',
      '数据库',
      '自定义'
    ])
  })
})

describe('skill form and activity state', () => {
  it('derives form from scope and file kinds', () => {
    expect(deriveSkillForm({ scope: 'global', sourceKind: 'file', files: [{ path: 'SKILL.md', kind: 'prompt' }] })).toBe(
      'prompt'
    )
    expect(
      deriveSkillForm({
        scope: 'global',
        sourceKind: 'file',
        files: [
          { path: 'SKILL.md', kind: 'prompt' },
          { path: 'references/a.md', kind: 'reference' }
        ]
      })
    ).toBe('references')
    expect(
      deriveSkillForm({
        scope: 'global',
        sourceKind: 'file',
        files: [
          { path: 'SKILL.md', kind: 'prompt' },
          { path: 'scripts/run.py', kind: 'code' }
        ]
      })
    ).toBe('tools')
    expect(deriveSkillForm({ scope: 'mcp', sourceKind: 'mcp' })).toBe('external')
    expect(deriveSkillForm({ scope: 'plugin', sourceKind: 'plugin' })).toBe('external')
  })

  it('uses documented day thresholds and enabled state', () => {
    const day = SKILL_STATE_DAY_MS
    expect(
      deriveSkillActivityState({ enabled: false, lastUsedAt: NOW, now: NOW })
    ).toBe('inactive')
    expect(
      deriveSkillActivityState({ enabled: true, lastUsedAt: NOW - 2 * day, now: NOW })
    ).toBe('active')
    expect(
      deriveSkillActivityState({
        enabled: true,
        lastUsedAt: NOW - SKILL_ACTIVE_DAYS * day,
        now: NOW
      })
    ).toBe('active')
    expect(
      deriveSkillActivityState({
        enabled: true,
        lastUsedAt: NOW - (SKILL_ACTIVE_DAYS + 1) * day,
        now: NOW
      })
    ).toBe('low')
    expect(
      deriveSkillActivityState({
        enabled: true,
        lastUsedAt: NOW - SKILL_LOW_ACTIVITY_DAYS * day,
        now: NOW
      })
    ).toBe('low')
    expect(
      deriveSkillActivityState({
        enabled: true,
        lastUsedAt: NOW - (SKILL_LOW_ACTIVITY_DAYS + 1) * day,
        now: NOW
      })
    ).toBe('dormant')
    expect(deriveSkillActivityState({ enabled: true, lastUsedAt: undefined, now: NOW })).toBe('dormant')
    expect(isSkillEnabledLocally({ id: 'a', activeInProjectIds: [] }, ['a'])).toBe(true)
    expect(isSkillEnabledLocally({ id: 'b', activeInProjectIds: ['p1'] }, [])).toBe(true)
    expect(isSkillEnabledLocally({ id: 'c', activeInProjectIds: [] }, ['a'])).toBe(false)
  })
})

describe('relationship graph', () => {
  it('builds deterministic shared-attribute edges and neighborhoods', () => {
    const graph = buildSkillGraph([
      {
        key: 'k1',
        id: 's1',
        name: '技能一',
        classification: { tier: '器术', domains: ['移动端', '数据库'], scenarios: ['学习/作业'] },
        activeInProjectIds: ['p1'],
        useEpisodes: 10
      },
      {
        key: 'k2',
        id: 's2',
        name: '技能二',
        classification: { tier: '器道', domains: ['数据库'], scenarios: ['学习/作业', '个人/兴趣'] },
        activeInProjectIds: ['p1'],
        useEpisodes: 3
      },
      {
        key: 'k3',
        id: 's3',
        name: '技能三',
        classification: { tier: '法', domains: ['软件工程'], scenarios: ['生产/团队'] },
        activeInProjectIds: ['p2'],
        useEpisodes: 0
      },
      { key: 'k4', id: 's4', name: '技能四' }
    ])
    expect(graph.nodes).toHaveLength(4)
    expect(graph.edges).toHaveLength(1)
    expect(graph.edges[0]).toMatchObject({
      source: 'k1',
      target: 'k2',
      sharedDomains: ['数据库'],
      sharedScenarios: ['学习/作业'],
      sharedProjects: ['p1']
    })
    expect(graph.edges[0]?.kinds).toEqual(expect.arrayContaining(['domain', 'scenario', 'project']))
    // 同首字不算同套印；只有完全相同分级或共同内核才算 seal。
    expect(graph.edges[0]?.kinds).not.toContain('seal')

    const sealed = buildSkillGraph([
      { key: 'a', id: 'a', name: 'A', classification: { tier: '器术', domains: [], scenarios: [] } },
      { key: 'b', id: 'b', name: 'B', classification: { tier: '法术', domains: [], scenarios: [] } }
    ])
    expect(sealed.edges[0]?.kinds).toEqual(['seal'])

    const neighborhood = buildSkillNeighborhood(
      buildSkillGraph(
        Array.from({ length: 6 }, (_, index) => ({
          key: `n${index}`,
          id: `n${index}`,
          name: `N${index}`,
          classification: { tier: '器', domains: ['工具链'], scenarios: [] },
          useEpisodes: index
        }))
      ),
      'n0',
      2
    )
    expect(neighborhood.nodes).toHaveLength(3)
    expect(neighborhood.edges).toHaveLength(2)
    expect(neighborhood.nodes.some((node) => node.key === 'n0')).toBe(true)
  })
})

describe('auto injection rule matching', () => {
  const candidate: AutoRuleCandidate = {
    classification: { tier: '器术', domains: ['移动端', '数据库'], scenarios: ['学习/作业'] },
    useEpisodes: 15
  }

  it('applies AND across fields and OR inside lists', () => {
    expect(matchesAutoInjectionRule({ primary: ['器'] }, candidate)).toBe(true)
    expect(matchesAutoInjectionRule({ primary: ['器', '道'], inner: ['术'] }, candidate)).toBe(true)
    expect(matchesAutoInjectionRule({ primary: ['法', '道'], inner: ['术'] }, candidate)).toBe(false)
    expect(matchesAutoInjectionRule({ primary: ['器'], domains: ['数据库'] }, candidate)).toBe(true)
    expect(matchesAutoInjectionRule({ primary: ['器'], domains: ['前端'] }, candidate)).toBe(false)
    expect(matchesAutoInjectionRule({ inner: ['道'] }, candidate)).toBe(false)
    expect(matchesAutoInjectionRule({ scenarios: ['学习/作业'] }, candidate)).toBe(true)
    expect(matchesAutoInjectionRule({ scenarios: ['研究/实验'] }, candidate)).toBe(false)
  })

  it('compares minimum realm thresholds using cumulative usage episodes', () => {
    expect(realmRank('small')).toBe(realmRank('小成'))
    expect(matchesAutoInjectionRule({ minRealm: 'great' }, candidate)).toBe(true)
    expect(matchesAutoInjectionRule({ minRealm: 'great' }, { ...candidate, useEpisodes: 14 })).toBe(false)
    expect(matchesAutoInjectionRule({ minRealm: 'small' }, { ...candidate, useEpisodes: 4 })).toBe(false)
    expect(matchesAutoInjectionRule({ minRealm: 'small' }, { ...candidate, useEpisodes: 5 })).toBe(true)
    expect(matchesAutoInjectionRule({ minRealm: 'great' }, { useEpisodes: 20 })).toBe(true)
  })

  it('normalizes conditions/input and rejects empty or invalid rules', () => {
    expect(normalizeAutoInjectionConditions({})).toMatchObject({ ok: false })
    expect(normalizeAutoInjectionConditions({ primary: ['道'], minRealm: '未入门' })).toMatchObject({
      ok: true,
      value: { primary: ['道'] }
    })
    expect(normalizeAutoInjectionConditions({ domains: ['Android', '移动端', 'SQLite'] })).toMatchObject({
      ok: true,
      value: { domains: ['移动端', '数据库'] }
    })
    expect(normalizeAutoInjectionConditions({ primary: ['仙'] })).toMatchObject({ ok: false })
    expect(normalizeAutoInjectionConditions({ minRealm: 'unknown' })).toMatchObject({ ok: false })
    const input = normalizeAutoInjectionRuleInput({
      name: ' 规则 ',
      targetKind: 'default',
      targetId: 'ignored',
      enabled: true,
      conditions: { scenarios: ['学习/作业'] }
    })
    expect(input).toMatchObject({
      ok: true,
      value: { name: '规则', targetKind: 'default', targetId: '', enabled: true }
    })
    expect(
      normalizeAutoInjectionRuleInput({
        name: '项目规则',
        targetKind: 'project',
        enabled: false,
        conditions: { primary: ['器'] }
      })
    ).toMatchObject({ ok: false })
    expect(
      ruleConditionsSummary({ primary: ['器'], domains: ['移动端'], minRealm: 'small' })
    ).toEqual(['主范围：器', '方向：移动端', '境界≥小成'])
  })
})
