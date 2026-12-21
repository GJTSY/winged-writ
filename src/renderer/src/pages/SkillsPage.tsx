import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import { LayoutGroup } from 'motion/react'
import { AlertTriangle, Boxes, Plus, RefreshCw, Search } from 'lucide-react'
import type { SkillScope, SkillSummary } from '../../../shared/types'
import { useAppStore } from '../store'
import { Badge, Button, EmptyState, Field, Modal, Spinner } from '../components/ui'
import { SkillCard } from '../components/SkillCard'
import { cardColumns, focusCardAt, nextCardIndex, type CardDirection } from '../lib/card-nav'

const SCOPES: Array<{ value: 'all' | SkillScope; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'builtin', label: '内置' },
  { value: 'global', label: '全局' },
  { value: 'project', label: '项目' },
  { value: 'compat', label: '兼容' },
  { value: 'custom', label: '自定义' },
  { value: 'mcp', label: 'MCP' },
  { value: 'plugin', label: '插件' }
]

const LARGE_LIST_THRESHOLD = 60

export function SkillsPage(): ReactNode {
  const skills = useAppStore((state) => state.skills)
  const projects = useAppStore((state) => state.projects)
  const filter = useAppStore((state) => state.skillsFilter)
  const openSkill = useAppStore((state) => state.openSkill)
  const refreshSkills = useAppStore((state) => state.refreshSkills)
  const notify = useAppStore((state) => state.notify)
  const setSkillsFilter = useAppStore((state) => state.setSkillsFilter)
  const setSkillsScrollTop = useAppStore((state) => state.setSkillsScrollTop)
  const selectedKey = useAppStore((state) => state.skillsSelectedKey)
  const setSkillsSelectedKey = useAppStore((state) => state.setSkillsSelectedKey)
  const usageBySkillId = useAppStore((state) => state.usageBySkillId)
  const { query, scope, onlyWarnings } = filter
  const searchRef = useRef<HTMLInputElement>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [newSkill, setNewSkill] = useState({
    id: '',
    name: '',
    description: '',
    scope: 'global' as 'global' | 'project',
    projectId: projects[0]?.id ?? '',
    template: 'blank' as 'blank' | 'code-review' | 'docs' | 'data',
    activate: true
  })

  const deferredQuery = useDeferredValue(query)
  const filtered = useMemo(() => {
    const needle = deferredQuery.trim().toLowerCase()
    return skills
      .filter((skill) => scope === 'all' || skill.scope === scope)
      .filter((skill) => !onlyWarnings || skill.warnings.length > 0)
      .filter(
        (skill) =>
          !needle ||
          `${skill.id} ${skill.name} ${skill.description} ${skill.sourceLabel} ${skill.ownerLabel ?? ''}`.toLowerCase().includes(needle)
      )
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  }, [skills, scope, onlyWarnings, deferredQuery])
  const filteredRef = useRef(filtered)
  filteredRef.current = filtered
  const useLayoutAnimations =
    skills.length <= LARGE_LIST_THRESHOLD && filtered.length <= LARGE_LIST_THRESHOLD

  useLayoutEffect(() => {
    const main = document.querySelector('.main')
    if (main) main.scrollTop = useAppStore.getState().skillsScrollTop
  }, [])

  useEffect(() => {
    const main = document.querySelector('.main')
    if (!main) return
    const onScroll = () => setSkillsScrollTop(main.scrollTop)
    main.addEventListener('scroll', onScroll, { passive: true })
    return () => main.removeEventListener('scroll', onScroll)
  }, [setSkillsScrollTop])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const editable = Boolean(target?.closest('input, textarea, select, [contenteditable="true"], .cm-editor'))

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        if (editable) return
        event.preventDefault()
        searchRef.current?.focus()
        searchRef.current?.select()
        return
      }

      if (event.key === '/' && !editable) {
        event.preventDefault()
        searchRef.current?.focus()
        return
      }

      if (event.key === 'Escape' && !document.querySelector('.modal-backdrop')) {
        if (document.activeElement === searchRef.current) {
          searchRef.current?.blur()
          return
        }
        setSkillsSelectedKey(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [setSkillsSelectedKey])

  const openSkillFromCard = useCallback(
    (key: string) => {
      const main = document.querySelector('.main')
      if (main) setSkillsScrollTop(main.scrollTop)
      setSkillsSelectedKey(key)
      openSkill(key)
    },
    [openSkill, setSkillsScrollTop, setSkillsSelectedKey]
  )

  const handleSelect = useCallback(
    (skill: SkillSummary) => {
      setSkillsSelectedKey(skill.key)
    },
    [setSkillsSelectedKey]
  )

  const handleOpen = useCallback(
    (skill: SkillSummary) => {
      openSkillFromCard(skill.key)
    },
    [openSkillFromCard]
  )

  const handleMove = useCallback(
    (skill: SkillSummary, direction: CardDirection) => {
      const list = filteredRef.current
      const index = list.findIndex((item) => item.key === skill.key)
      if (index < 0) return
      const next = nextCardIndex(index, list.length, cardColumns(), direction)
      if (next == null) return
      setSkillsSelectedKey(list[next].key)
      focusCardAt(next)
    },
    [setSkillsSelectedKey]
  )

  const counts = useMemo(() => {
    const result = new Map<string, number>()
    for (const skill of skills) result.set(skill.scope, (result.get(skill.scope) ?? 0) + 1)
    return result
  }, [skills])

  const create = async () => {
    if (!newSkill.id.trim() || !newSkill.name.trim() || !newSkill.description.trim()) {
      notify('ID、名称和 description 不能为空', 'warning')
      return
    }
    const project = projects.find((item) => item.id === newSkill.projectId)
    if (newSkill.scope === 'project' && !project) {
      notify('请选择一个项目', 'warning')
      return
    }
    setCreating(true)
    try {
      const result = await window.writ.skills.create({
        id: newSkill.id.trim(),
        name: newSkill.name.trim(),
        description: newSkill.description.trim(),
        scope: newSkill.scope,
        projectPath: newSkill.scope === 'project' ? project?.path : undefined,
        template: newSkill.template,
        activate: newSkill.scope === 'project' ? newSkill.activate : undefined
      })
      setCreateOpen(false)
      setNewSkill({
        id: '',
        name: '',
        description: '',
        scope: 'global',
        projectId: projects[0]?.id ?? '',
        template: 'blank',
        activate: true
      })
      await refreshSkills()
      const activationMessage =
        result.activation === 'active'
          ? '，已激活'
          : result.activation === 'sync-disabled'
            ? '，已加入激活列表（策略同步已关闭）'
            : result.activation === 'error'
              ? '，但激活失败'
              : ''
      if (result.warnings.length) {
        notify(`技能已创建${activationMessage}，检查发现 ${result.warnings.length} 个提示`, 'warning')
      } else {
        notify(`技能已创建${activationMessage}`, result.activation === 'error' ? 'warning' : 'success')
      }
      setSkillsSelectedKey(result.key)
      openSkill(result.key)
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <div className="page-eyebrow">Library</div>
          <h1 className="page-title">技能矩阵</h1>
          <p className="page-subtitle">
            扫描 OpenCode 的全局、项目、兼容目录，以及内置、MCP、插件运行时技能。所有来源统一管理；单击选中，双击进入详情；所有写入都会先备份。
          </p>
        </div>
        <div className="header-actions">
          <Button variant="ghost" onClick={() => void refreshSkills()}>
            <RefreshCw /> 重新扫描
          </Button>
          <Button variant="primary" onClick={() => setCreateOpen(true)}>
            <Plus /> 新建技能
          </Button>
        </div>
      </div>

      <div className="toolbar">
        <div className="search-wrap">
          <Search />
          <input
            ref={searchRef}
            className="input"
            placeholder="搜索技能名、ID、description…"
            value={query}
            onChange={(event) => setSkillsFilter({ query: event.target.value })}
          />
        </div>
        <div className="chip-row">
          {SCOPES.map((item) => (
            <button
              key={item.value}
              type="button"
              className={`chip ${scope === item.value ? 'active' : ''}`}
              onClick={() => setSkillsFilter({ scope: item.value })}
            >
              {item.label}
              {item.value !== 'all' ? <span className="ml-1 text-[10px] opacity-60">{counts.get(item.value) ?? 0}</span> : null}
            </button>
          ))}
          <button
            type="button"
            className={`chip ${onlyWarnings ? 'active' : ''}`}
            onClick={() => setSkillsFilter({ onlyWarnings: !onlyWarnings })}
          >
            <AlertTriangle size={12} /> 只看问题
          </button>
        </div>
        <span className="spacer" />
        <Badge tone="slate">{filtered.length} / {skills.length}</Badge>
      </div>

      {(() => {
        const grid = (
          <div className="skill-grid">
            {filtered.map((skill) => (
              <SkillCard
                key={skill.key}
                skill={skill}
                mode="library"
                layoutAnimation={useLayoutAnimations}
                selected={selectedKey === skill.key}
                usageCount={usageBySkillId[skill.id] ?? 0}
                onSelect={handleSelect}
                onOpen={handleOpen}
                onMove={handleMove}
              />
            ))}
          </div>
        )
        return useLayoutAnimations ? <LayoutGroup>{grid}</LayoutGroup> : grid
      })()}

      {!filtered.length ? (
        <div className="mt-4">
          <EmptyState
            icon={<Boxes />}
            title={skills.length ? '没有匹配的技能' : '还没有扫描到技能'}
            description={
              skills.length
                ? '换个搜索词或筛选条件。'
                : '检查 ~/.config/opencode/skills 是否存在，或 OpenCode 内置 / MCP / 插件运行时技能是否可用，然后点击重新扫描。'
            }
            action={
              <Button variant="primary" onClick={() => void refreshSkills()}>
                <RefreshCw /> 重新扫描
              </Button>
            }
          />
        </div>
      ) : null}

      <Modal
        open={createOpen}
        title="新建技能"
        subtitle="目录形式：<id>/SKILL.md + scripts/ + references/"
        onClose={() => setCreateOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button variant="primary" loading={creating} onClick={() => void create()}>
              <Plus /> 创建
            </Button>
          </>
        }
      >
        <div className="form-grid">
          <Field label="技能 ID" hint="小写 kebab-case，例如 my-skill">
            <input
              className="input mono"
              value={newSkill.id}
              onChange={(event) => setNewSkill({ ...newSkill, id: event.target.value })}
              placeholder="my-skill"
            />
          </Field>
          <Field label="技能标题" hint="建议用简短中文；目录和技能 ID 不变">
            <input
              className="input"
              value={newSkill.name}
              onChange={(event) => setNewSkill({ ...newSkill, name: event.target.value })}
              placeholder="例如：项目改名"
            />
          </Field>
          <div className="md:col-span-2">
            <Field label="description" hint="告诉模型什么时候使用它">
              <textarea
                className="textarea"
                rows={3}
                value={newSkill.description}
                onChange={(event) => setNewSkill({ ...newSkill, description: event.target.value })}
              />
            </Field>
          </div>
          <Field label="位置">
            <select
              className="select"
              value={newSkill.scope}
              onChange={(event) => setNewSkill({ ...newSkill, scope: event.target.value as 'global' | 'project' })}
            >
              <option value="global">全局（~/.config/opencode/skills）</option>
              <option value="project">项目（.opencode/skills）</option>
            </select>
          </Field>
          {newSkill.scope === 'project' ? (
            <Field label="项目">
              <select
                className="select"
                value={newSkill.projectId}
                onChange={(event) => setNewSkill({ ...newSkill, projectId: event.target.value })}
              >
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
          <Field label="模板">
            <select
              className="select"
              value={newSkill.template}
              onChange={(event) =>
                setNewSkill({ ...newSkill, template: event.target.value as typeof newSkill.template })
              }
            >
              <option value="blank">空白</option>
              <option value="code-review">代码审查</option>
              <option value="docs">文档</option>
              <option value="data">数据处理</option>
            </select>
          </Field>
          {newSkill.scope === 'project' ? (
            <label className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border)] px-3 py-2 md:col-span-2">
              <span>
                <span className="block text-[12px] font-semibold">创建后立即激活</span>
                <span className="block text-[11px] text-[var(--muted-2)]">
                  加入项目 activeSkillIds（注入集合）并同步项目注入配置
                </span>
              </span>
              <input
                type="checkbox"
                checked={newSkill.activate}
                onChange={(event) => setNewSkill({ ...newSkill, activate: event.target.checked })}
              />
            </label>
          ) : null}
        </div>
        {newSkill.scope === 'project' && !projects.length ? (
          <div className="mt-3 text-[12px] text-[var(--muted)]">还没有项目，请先在“项目”页导入或创建项目。</div>
        ) : null}
        <div className="mt-4 flex flex-wrap gap-2">
          <Badge tone="slate">提示：全局技能会影响所有项目，修改前羽书会备份原文件。</Badge>
          <Badge tone="slate">内置、MCP、插件技能来自 OpenCode 运行时，只读；在项目中加入注入集合即可控制是否注入。</Badge>
        </div>
      </Modal>
    </div>
  )
}
