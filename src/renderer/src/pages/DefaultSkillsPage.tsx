import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import {
  Boxes,
  Plug,
  Power,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  Trash2
} from 'lucide-react'
import type {
  InjectionStatus,
  RegistryPluginSummary,
  SkillProvenanceConfidence,
  SkillSummary
} from '../../../shared/types'
import { INJECTION_PLUGIN_FILENAME, INJECTION_PLUGIN_ID, summarizeInjectionRepair } from '../../../shared/injection'
import { useAppStore } from '../store'
import { Badge, Button, Callout, EmptyState, Modal, Spinner } from '../components/ui'
import { AutoRulesPanel } from '../components/AutoRulesPanel'
import { formatDate, relativeTime, scopeLabel, scopeTone, shortPath } from '../lib/format'

type BadgeTone = 'cyan' | 'violet' | 'green' | 'amber' | 'red' | 'slate'
type BusyAction = '' | 'enabled' | 'repair' | 'restart' | 'remove' | 'refresh'
type GroupKind = 'builtin' | 'mcp' | 'plugin' | 'file'

interface SkillGroup {
  key: string
  kind: GroupKind
  label: string
  skills: SkillSummary[]
}

const GROUP_ORDER: Record<GroupKind, number> = {
  builtin: 0,
  mcp: 1,
  plugin: 2,
  file: 3
}

const GROUP_KIND_LABEL: Record<GroupKind, string> = {
  builtin: '内置技能',
  mcp: 'MCP 服务器',
  plugin: '插件 / 运行时',
  file: '文件技能'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function normalizeSkillIds(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of ids) {
    const id = raw.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

function sameSkillIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(a)
  for (const id of b) {
    if (!set.has(id)) return false
  }
  return true
}

function confidenceMeta(confidence?: SkillProvenanceConfidence): { label: string; tone: BadgeTone } {
  if (confidence === 'exact') return { label: '来源精确', tone: 'green' }
  if (confidence === 'inferred') return { label: '来源推断', tone: 'amber' }
  return { label: '来源未知', tone: 'slate' }
}

function runtimeMeta(runtime?: InjectionStatus['runtimePlugin']): { label: string; tone: BadgeTone } {
  const state = runtime?.status ?? 'unknown'
  if (state === 'active') return { label: 'active（已加载）', tone: 'green' }
  if (state === 'failed') return { label: 'failed（加载失败）', tone: 'red' }
  if (state === 'missing') return { label: 'missing（未发现）', tone: 'amber' }
  return { label: 'unknown（未确认）', tone: 'slate' }
}

function pluginSourceLabel(sourceType: RegistryPluginSummary['sourceType']): string {
  if (sourceType === 'local') return '本地插件'
  if (sourceType === 'package') return '包插件'
  if (sourceType === 'sdk') return 'SDK 插件'
  return '内置插件'
}

function groupMetaForSkill(skill: SkillSummary): { kind: GroupKind; key: string; label: string } {
  if (skill.scope === 'builtin' || skill.sourceKind === 'builtin') {
    return { kind: 'builtin', key: 'builtin', label: 'OpenCode 内置' }
  }
  if (skill.scope === 'mcp' || skill.sourceKind === 'mcp') {
    const ownerServer = skill.ownerId ? skill.ownerId.replace(/^mcp:/i, '').trim() : ''
    const colon = skill.id.indexOf(':')
    const prefix = colon > 0 ? skill.id.slice(0, colon).trim() : ''
    const server = ownerServer || prefix || skill.ownerLabel?.trim() || ''
    return {
      kind: 'mcp',
      key: `mcp:${server || 'unknown'}`,
      label: skill.ownerLabel?.trim() || (server ? `MCP 服务器 ${server}` : 'MCP 服务器（未知）')
    }
  }
  if (skill.scope === 'plugin' || skill.sourceKind === 'plugin') {
    const label = skill.ownerLabel?.trim() || skill.ownerId?.trim() || 'OpenCode 插件/运行时'
    return { kind: 'plugin', key: `plugin:${label}`, label }
  }
  const label = skill.sourceLabel?.trim() || '文件技能'
  return { kind: 'file', key: `file:${label}`, label }
}

function buildSkillGroups(skills: SkillSummary[], needle: string): SkillGroup[] {
  const groups = new Map<string, SkillGroup>()
  for (const skill of skills) {
    if (needle) {
      const haystack = [skill.id, skill.name, skill.description, skill.ownerLabel ?? '', skill.sourceLabel]
        .join(' ')
        .toLowerCase()
      if (!haystack.includes(needle)) continue
    }
    const meta = groupMetaForSkill(skill)
    let group = groups.get(meta.key)
    if (!group) {
      group = { ...meta, skills: [] }
      groups.set(meta.key, group)
    }
    group.skills.push(skill)
  }
  const result = [...groups.values()]
  for (const group of result) {
    group.skills.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id))
  }
  result.sort(
    (a, b) => GROUP_ORDER[a.kind] - GROUP_ORDER[b.kind] || a.label.localeCompare(b.label, 'zh-CN')
  )
  return result
}

function SelectionCheckbox({
  checked,
  indeterminate = false,
  disabled = false,
  label,
  onChange
}: {
  checked: boolean
  indeterminate?: boolean
  disabled?: boolean
  label: string
  onChange: (checked: boolean) => void
}): ReactNode {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate && !checked
  }, [indeterminate, checked])
  return (
    <input
      ref={ref}
      type="checkbox"
      className="h-4 w-4 shrink-0"
      style={{ accentColor: 'var(--accent)' }}
      checked={checked}
      disabled={disabled}
      aria-label={label}
      onChange={(event) => onChange(event.target.checked)}
    />
  )
}

function GroupIcon({ kind }: { kind: GroupKind }): ReactNode {
  if (kind === 'builtin') return <Sparkles size={14} className="text-[var(--violet)]" />
  if (kind === 'mcp') return <Server size={14} className="text-[var(--accent)]" />
  if (kind === 'plugin') return <Plug size={14} className="text-[var(--green)]" />
  return <Boxes size={14} className="text-[var(--muted)]" />
}

export function DefaultSkillsPage(): ReactNode {
  const skills = useAppStore((state) => state.skills)
  const registryPlugins = useAppStore((state) => state.registryPlugins)
  const config = useAppStore((state) => state.config)
  const storeInjection = useAppStore((state) => state.injection)
  const opencodeError = useAppStore((state) => state.opencodeError)
  const refreshSkills = useAppStore((state) => state.refreshSkills)
  const setConfig = useAppStore((state) => state.setConfig)
  const setStoreInjection = useAppStore((state) => state.setInjection)
  const notify = useAppStore((state) => state.notify)

  const [status, setStatus] = useState<InjectionStatus | null>(() => useAppStore.getState().injection)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState<BusyAction>('')
  const [restartOpen, setRestartOpen] = useState(false)
  const [removeOpen, setRemoveOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [expandedPlugins, setExpandedPlugins] = useState<Set<string>>(new Set())

  const [selectedIds, setSelectedIds] = useState<string[]>(() => {
    const state = useAppStore.getState()
    return normalizeSkillIds(
      state.config?.injection.defaultSkillIds ?? state.injection?.defaultSkillIds ?? []
    )
  })
  const [saving, setSaving] = useState(false)

  const selectedRef = useRef<string[]>(selectedIds)
  const persistedRef = useRef<string[]>(selectedIds)
  const dirtyRef = useRef(false)
  const savingRef = useRef(false)
  const savePromiseRef = useRef<Promise<void>>(Promise.resolve())
  const saveTimerRef = useRef<number | null>(null)

  const mountedRef = useRef(true)
  const loadSeqRef = useRef(0)
  const busyRef = useRef<BusyAction>('')

  const applyStatus = useCallback(
    (nextStatus: InjectionStatus): void => {
      setStatus(nextStatus)
      setStoreInjection(nextStatus)
    },
    [setStoreInjection]
  )

  // 将 store 中刷新后的注入状态同步到本页；本地操作后的状态以本地为准。
  useEffect(() => {
    if (storeInjection) setStatus(storeInjection)
  }, [storeInjection])

  const remoteDefaultIds = useMemo(
    () =>
      normalizeSkillIds(
        storeInjection?.defaultSkillIds ??
          config?.injection.defaultSkillIds ??
          status?.defaultSkillIds ??
          []
      ),
    [storeInjection, config, status]
  )
  const remoteDefaultsKey = remoteDefaultIds.join('\u0000')

  // 外部（如 bootstrap / 设置页 / watcher）更新默认集合时同步选中集合；未保存的本地修改优先，
  // 保存时通过 expected baseline 校验检测外部冲突，不静默覆盖。
  useEffect(() => {
    if (savingRef.current || dirtyRef.current || saveTimerRef.current != null) return
    persistedRef.current = remoteDefaultIds
    if (sameSkillIds(selectedRef.current, remoteDefaultIds)) return
    selectedRef.current = remoteDefaultIds
    setSelectedIds(remoteDefaultIds)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remoteDefaultsKey])

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    setLoadError(null)
    try {
      await Promise.all([refreshSkills(), useAppStore.getState().refreshConfig()])
      if (!mountedRef.current || seq !== loadSeqRef.current) return
      const nextStatus = await window.writ.injection.status()
      if (!mountedRef.current || seq !== loadSeqRef.current) return
      applyStatus(nextStatus)
    } catch (caught) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return
      setLoadError(errorMessage(caught))
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoading(false)
    }
  }, [applyStatus, refreshSkills])

  // 串行保存队列：同一时间只有一个 setDefaults 请求，期间的新改动合并到下一轮。
  async function drainSaveQueue(): Promise<void> {
    if (savingRef.current) return
    savingRef.current = true
    if (mountedRef.current) setSaving(true)
    try {
      while (dirtyRef.current) {
        dirtyRef.current = false
        const target = selectedRef.current
        if (sameSkillIds(target, persistedRef.current)) break
        let nextConfig: Awaited<ReturnType<typeof window.writ.injection.setDefaults>>
        try {
          nextConfig = await window.writ.injection.setDefaults(target, persistedRef.current)
        } catch (error) {
          if ((error as { code?: string }).code === 'DEFAULT_SKILLS_CONFLICT') {
            const latest = await window.writ.injection.status().catch(() => null)
            if (latest && mountedRef.current) {
              const ids = normalizeSkillIds(latest.defaultSkillIds ?? [])
              persistedRef.current = ids
              selectedRef.current = ids
              applyStatus(latest)
              setSelectedIds(ids)
            }
            if (mountedRef.current) {
              notify('默认技能集合已被其他入口修改，已刷新为最新值，请重新调整后保存', 'warning')
            }
            break
          }
          throw error
        }
        persistedRef.current = normalizeSkillIds(nextConfig.injection.defaultSkillIds)
        setConfig(nextConfig)
        if (!sameSkillIds(selectedRef.current, persistedRef.current)) {
          dirtyRef.current = true
          continue
        }
        if (mountedRef.current) {
          setStatus((previous) => (previous ? { ...previous, defaultSkillIds: persistedRef.current } : previous))
          const latestInjection = useAppStore.getState().injection
          if (latestInjection) {
            setStoreInjection({ ...latestInjection, defaultSkillIds: persistedRef.current })
          }
          notify('默认注入技能已保存', 'success')
        }
      }
    } catch (caught) {
      dirtyRef.current = false
      if (mountedRef.current) {
        notify(`保存默认注入技能失败：${errorMessage(caught)}`, 'error')
        selectedRef.current = persistedRef.current
        setSelectedIds(persistedRef.current)
      }
    } finally {
      savingRef.current = false
      if (mountedRef.current) setSaving(false)
    }
  }

  function requestSave(): void {
    dirtyRef.current = true
    if (saveTimerRef.current != null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    if (savingRef.current) return
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null
      savePromiseRef.current = drainSaveQueue()
    }, 280)
  }

  async function flushPendingSave(): Promise<void> {
    if (saveTimerRef.current != null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    if (dirtyRef.current && !savingRef.current) {
      savePromiseRef.current = drainSaveQueue()
    }
    await savePromiseRef.current.catch(() => undefined)
  }

  useEffect(() => {
    mountedRef.current = true
    void load()
    return () => {
      mountedRef.current = false
      loadSeqRef.current += 1
      if (saveTimerRef.current != null) {
        window.clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
        if (dirtyRef.current) savePromiseRef.current = drainSaveQueue()
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load])

  const beginAction = (action: BusyAction): boolean => {
    if (busyRef.current) return false
    busyRef.current = action
    if (mountedRef.current) setBusy(action)
    return true
  }

  const endAction = (action: BusyAction): void => {
    if (busyRef.current !== action) return
    busyRef.current = ''
    if (mountedRef.current) setBusy('')
  }

  const refreshCatalog = async (): Promise<void> => {
    if (!beginAction('refresh')) return
    setLoadError(null)
    try {
      await flushPendingSave()
      await refreshSkills()
      if (!mountedRef.current) return
      const nextStatus = await window.writ.injection.status()
      if (mountedRef.current) applyStatus(nextStatus)
    } catch (caught) {
      if (mountedRef.current) {
        const message = errorMessage(caught)
        setLoadError(message)
        notify(`刷新目录状态失败：${message}`, 'error')
      }
    } finally {
      endAction('refresh')
    }
  }

  const toggleEnabled = async (enabled: boolean): Promise<void> => {
    if (!beginAction('enabled')) return
    setLoadError(null)
    try {
      await flushPendingSave()
      const nextConfig = await window.writ.injection.setEnabled(enabled)
      setConfig(nextConfig)
      if (!mountedRef.current) return
      if (status) {
        const optimistic = {
          ...status,
          enabled: nextConfig.injection.enabled,
          defaultSkillIds: nextConfig.injection.defaultSkillIds
        }
        setStatus(optimistic)
        setStoreInjection(optimistic)
      }
      try {
        const nextStatus = await window.writ.injection.status()
        if (mountedRef.current) applyStatus(nextStatus)
      } catch {
        // 状态刷新失败不影响已经保存的开关结果。
      }
      notify(enabled ? '已启用全局注入管理' : '已停用全局注入管理', 'success')
    } catch (caught) {
      if (mountedRef.current) notify(`切换全局注入失败：${errorMessage(caught)}`, 'error')
    } finally {
      endAction('enabled')
    }
  }

  const repairPlugin = async (): Promise<void> => {
    if (!beginAction('repair')) return
    setLoadError(null)
    try {
      await flushPendingSave()
      const nextStatus = await window.writ.injection.repair()
      if (!mountedRef.current) return
      applyStatus(nextStatus)
      try {
        await refreshSkills()
      } catch {
        // 修复后的目录刷新失败不影响已经完成的修复结果。
      }
      const notice = summarizeInjectionRepair(nextStatus)
      notify(notice.message, notice.level)
    } catch (caught) {
      if (mountedRef.current) notify(`修复注入插件失败：${errorMessage(caught)}`, 'error')
    } finally {
      endAction('repair')
    }
  }

  const restartOpencode = async (): Promise<void> => {
    if (!beginAction('restart')) return
    setLoadError(null)
    try {
      await flushPendingSave()
      const nextStatus = await window.writ.injection.restartOpencode()
      if (!mountedRef.current) return
      applyStatus(nextStatus)
      setRestartOpen(false)
      try {
        await refreshSkills()
      } catch {
        // OpenCode 服务刚重启，目录刷新失败可由用户稍后手动重试。
      }
      try {
        const latest = await window.writ.injection.status()
        if (mountedRef.current) applyStatus(latest)
      } catch {
        // 状态刷新失败不影响已经完成的服务重启结果。
      }
      notify('已重启 OpenCode 服务并重新加载注入插件', 'success')
    } catch (caught) {
      if (mountedRef.current) notify(`重启 OpenCode 服务失败：${errorMessage(caught)}`, 'error')
    } finally {
      endAction('restart')
    }
  }

  const removePlugin = async (): Promise<void> => {
    if (!beginAction('remove')) return
    setLoadError(null)
    try {
      await flushPendingSave()
      const nextStatus = await window.writ.injection.removePlugin(true)
      if (mountedRef.current) applyStatus(nextStatus)
      try {
        const nextConfig = await window.writ.settings.get()
        setConfig(nextConfig)
      } catch {
        // 插件与开关已在后端停用；配置回读失败时下次刷新会再次同步。
      }
      try {
        await refreshSkills()
      } catch {
        // 移除后的目录刷新失败不影响已经完成的移除结果。
      }
      if (!mountedRef.current) return
      setRemoveOpen(false)
      notify('已停用全局注入并移除注入插件', 'success')
    } catch (caught) {
      if (mountedRef.current) notify(`移除注入插件失败：${errorMessage(caught)}`, 'error')
    } finally {
      endAction('remove')
    }
  }

  const applySelection = (nextIds: string[]): void => {
    const normalized = normalizeSkillIds(nextIds)
    if (sameSkillIds(normalized, selectedRef.current)) return
    selectedRef.current = normalized
    setSelectedIds(normalized)
    requestSave()
  }

  const toggleSkill = (id: string): void => {
    const current = selectedRef.current
    const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
    applySelection(next)
  }

  const toggleGroup = (group: SkillGroup): void => {
    const ids = group.skills.map((skill) => skill.id)
    const current = selectedRef.current
    const chosen = new Set(current)
    const allSelected = ids.length > 0 && ids.every((id) => chosen.has(id))
    if (allSelected) {
      const remove = new Set(ids)
      applySelection(current.filter((id) => !remove.has(id)))
      return
    }
    const next = [...current]
    for (const id of ids) {
      if (!chosen.has(id)) {
        chosen.add(id)
        next.push(id)
      }
    }
    applySelection(next)
  }

  const removeSelectedId = (id: string): void => {
    applySelection(selectedRef.current.filter((item) => item !== id))
  }

  const togglePluginExpanded = (key: string): void => {
    setExpandedPlugins((previous) => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const injectableSkills = useMemo(() => {
    const map = new Map<string, SkillSummary>()
    for (const skill of skills) {
      if (skill.scope === 'project') continue
      const existing = map.get(skill.id)
      if (!existing || (existing.shadowed && !skill.shadowed)) map.set(skill.id, skill)
    }
    return [...map.values()]
  }, [skills])

  const knownSkillIds = useMemo(
    () => new Set(injectableSkills.map((skill) => skill.id)),
    [injectableSkills]
  )

  const deferredQuery = useDeferredValue(query)
  const needle = deferredQuery.trim().toLowerCase()
  const groups = useMemo(() => buildSkillGroups(injectableSkills, needle), [injectableSkills, needle])
  const filteredCount = useMemo(
    () => groups.reduce((count, group) => count + group.skills.length, 0),
    [groups]
  )

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const unknownSelectedIds = useMemo(
    () => selectedIds.filter((id) => !knownSkillIds.has(id)),
    [selectedIds, knownSkillIds]
  )

  const thirdPartyPlugins = useMemo(
    () => registryPlugins.filter((plugin) => plugin.sourceType !== 'builtin'),
    [registryPlugins]
  )
  const builtinPluginCount = useMemo(
    () => registryPlugins.filter((plugin) => plugin.sourceType === 'builtin').length,
    [registryPlugins]
  )

  const runtime = status?.runtimePlugin
  const runtimeInfo = runtimeMeta(runtime)
  const catalogSources = status?.catalogSources
  const catalogErrors = [
    catalogSources?.skill?.ok === false ? `技能目录：${catalogSources.skill.error ?? '读取失败'}` : '',
    catalogSources?.plugin?.ok === false ? `插件列表：${catalogSources.plugin.error ?? '读取失败'}` : '',
    catalogSources?.mcp?.ok === false ? `MCP 服务器：${catalogSources.mcp.error ?? '读取失败'}` : ''
  ].filter(Boolean)

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <div className="page-eyebrow">Injection</div>
          <h1 className="page-title">默认技能</h1>
          <p className="page-subtitle">
            管理未托管项目默认注入的技能集合，并查看羽书 OpenCode 注入插件与本地/第三方插件的状态。
          </p>
        </div>
        <div className="header-actions">
          {saving ? <Badge tone="amber">保存中…</Badge> : null}
          <Badge tone={status?.enabled ? 'green' : 'slate'}>
            全局注入{status?.enabled ? '已启用' : status ? '已停用' : '状态未知'}
          </Badge>
          {status ? (
            <Badge tone={status.pluginInstalled && status.pluginCurrent ? 'green' : 'amber'}>
              插件{status.pluginInstalled && status.pluginCurrent ? '就绪' : '需处理'}
            </Badge>
          ) : null}
        </div>
      </div>

      <div className="panel mb-4">
        <div className="panel-header">
          <div>
            <div className="panel-title">全局注入状态</div>
            <div className="panel-subtitle">
              OpenCode 加载注入插件并读取状态文件后，只向未托管项目展示默认技能集合
            </div>
          </div>
          <ShieldCheck size={17} className="text-[var(--accent)]" />
        </div>
        <div className="panel-body flex flex-col gap-3">
          {loadError ? (
            <Callout tone="error">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>读取注入状态失败：{loadError}</span>
                <Button size="sm" variant="ghost" onClick={() => void load()}>
                  <RefreshCw /> 重试
                </Button>
              </div>
            </Callout>
          ) : null}
          {opencodeError ? (
            <Callout tone="error">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>OpenCode 技能目录不可用：{opencodeError}。当前列表可能显示离线缓存。</span>
                <Button size="sm" variant="ghost" onClick={() => void refreshCatalog()}>
                  <RefreshCw /> 重试刷新
                </Button>
              </div>
            </Callout>
          ) : null}
          {catalogErrors.length ? (
            <Callout tone="warning">
              <div>部分来源读取失败，已保留上次缓存并标记过期：</div>
              {catalogErrors.map((item) => (
                <div key={item} className="break-all">
                  · {item}
                </div>
              ))}
            </Callout>
          ) : null}

          {loading && !status ? (
            <div className="flex items-center gap-2 text-[12px] text-[var(--muted)]">
              <Spinner /> 正在读取注入状态…
            </div>
          ) : null}

          {status ? (
            <>
              <label className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border)] px-3 py-2">
                <span>
                  <span className="block text-[12px] font-semibold">启用全局注入管理</span>
                  <span className="block text-[11px] text-[var(--muted-2)]">
                    关闭后 OpenCode 不再按默认集合过滤未托管项目；已安装的插件保留但停用
                  </span>
                </span>
                <SelectionCheckbox
                  checked={status.enabled}
                  disabled={loading || busy !== ''}
                  label="启用全局注入管理"
                  onChange={(checked) => void toggleEnabled(checked)}
                />
              </label>

              {status.error ? <Callout tone="error">{status.error}</Callout> : null}
              {status.migrationErrors?.length ? (
                <Callout tone="error">
                  <div>迁移/初始化存在错误，请修复后重试：</div>
                  {status.migrationErrors.map((item) => (
                    <div key={item} className="break-all">
                      · {item}
                    </div>
                  ))}
                </Callout>
              ) : null}
              {status.metaErrors?.length ? (
                <Callout tone="warning">
                  <div>诊断元数据写入/读取失败：</div>
                  {status.metaErrors.map((item) => (
                    <div key={item} className="break-all">
                      · {item}
                    </div>
                  ))}
                </Callout>
              ) : null}
              {status.restartRequired ? (
                <Callout tone="warning">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      注入插件已更新，需要重启 OpenCode 服务后才会加载新版本；重启会中断共享该服务的所有 OpenCode 会话与运行中任务。
                      {status.restartReason ? (
                        <span className="mt-1 block text-[11px] opacity-80">原因：{status.restartReason}</span>
                      ) : null}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy !== ''}
                      onClick={() => setRestartOpen(true)}
                    >
                      <Power /> 重启 OpenCode 服务
                    </Button>
                  </div>
                </Callout>
              ) : null}
              {!status.stateValid && !status.error ? (
                <Callout tone="warning">
                  注入状态文件无效，请点击「修复/重装插件」重新同步。
                </Callout>
              ) : null}

              <div className="grid gap-2 lg:grid-cols-3">
                <div className="rounded-lg border border-[var(--border)] px-3 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[12px] font-semibold">注入插件</span>
                    <span className="flex flex-wrap items-center gap-1.5">
                      <Badge tone={status.pluginInstalled ? 'green' : 'red'}>
                        {status.pluginInstalled ? '已安装' : '未安装'}
                      </Badge>
                      <Badge tone={status.pluginCurrent ? 'green' : 'amber'}>
                        {status.pluginCurrent ? '版本一致' : '需修复'}
                      </Badge>
                    </span>
                  </div>
                  <div className="mt-1.5 text-[11px] text-[var(--muted)]">
                    目标版本：<span className="mono">{status.pluginVersion || '—'}</span>
                    {status.loadedPluginVersion ? (
                      <>
                        {' · '}已加载：<span className="mono">{status.loadedPluginVersion}</span>
                      </>
                    ) : null}
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--muted)] break-all">
                    路径：
                    <span className="mono" title={status.pluginPath}>
                      {status.pluginPath ? shortPath(status.pluginPath) : '—'}
                    </span>
                    {status.pluginPath ? (
                      <button
                        type="button"
                        className="ml-1 underline"
                        onClick={() => {
                          void window.writ.app.copyText(status.pluginPath).then(() => notify('插件路径已复制', 'success'))
                        }}
                      >
                        复制
                      </button>
                    ) : null}
                  </div>
                </div>

                <div className="rounded-lg border border-[var(--border)] px-3 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[12px] font-semibold">运行时插件</span>
                    <Badge tone={runtimeInfo.tone}>{runtimeInfo.label}</Badge>
                  </div>
                  <div className="mt-1.5 text-[11px] text-[var(--muted)]">
                    最近检查：
                    {runtime?.checkedAt
                      ? `${relativeTime(runtime.checkedAt)}（${formatDate(runtime.checkedAt)}）`
                      : '—'}
                  </div>
                  {runtime?.error ? (
                    <div className="mt-0.5 text-[11px] text-[var(--red)] break-all">
                      错误：{runtime.error}
                    </div>
                  ) : null}
                </div>

                <div className="rounded-lg border border-[var(--border)] px-3 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[12px] font-semibold">状态文件</span>
                    <Badge tone={status.stateValid ? 'green' : 'red'}>
                      {status.stateValid ? '有效' : '无效'}
                    </Badge>
                  </div>
                  <div className="mt-1.5 text-[11px] text-[var(--muted)]">
                    最近同步：{formatDate(status.stateUpdatedAt)}
                    {status.stateRevision ? (
                      <>
                        {' · '}修订 <span className="mono">{status.stateRevision}</span>
                      </>
                    ) : null}
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--muted)] break-all">
                    路径：
                    <span className="mono" title={status.statePath}>
                      {status.statePath ? shortPath(status.statePath) : '—'}
                    </span>
                    {status.statePath ? (
                      <button
                        type="button"
                        className="ml-1 underline"
                        onClick={() => {
                          void window.writ.app.copyText(status.statePath).then(() => notify('状态文件路径已复制', 'success'))
                        }}
                      >
                        复制
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>

              <div className="row-card">
                <div className="grow">
                  <div className="title">技能目录</div>
                  <div className="sub">
                    最近刷新：
                    {status.catalogUpdatedAt
                      ? `${relativeTime(status.catalogUpdatedAt)}（${formatDate(status.catalogUpdatedAt)}）`
                      : '尚未记录'}
                  </div>
                </div>
                <Badge tone={status.defaultSkillIds.length ? 'cyan' : 'slate'}>
                  默认技能 {status.defaultSkillIds.length} 个
                </Badge>
              </div>
            </>
          ) : !loading && !loadError ? (
            <div className="text-[12px] text-[var(--muted)]">
              尚未获取注入状态，请点击「重试」或「刷新目录」。
            </div>
          ) : null}

          <div className="actions-row">
            <Button
              size="sm"
              variant="ghost"
              loading={busy === 'repair'}
              disabled={loading || (busy !== '' && busy !== 'repair')}
              onClick={() => void repairPlugin()}
            >
              <RotateCcw /> 修复/重装插件
            </Button>
            <Button
              size="sm"
              variant="ghost"
              loading={busy === 'remove'}
              disabled={loading || busy !== '' || !status || (!status.enabled && !status.pluginInstalled)}
              onClick={() => setRemoveOpen(true)}
            >
              <Trash2 /> 停用并移除插件
            </Button>
            <Button
              size="sm"
              variant="ghost"
              loading={loading || busy === 'refresh'}
              disabled={busy !== '' && busy !== 'refresh'}
              onClick={() => void refreshCatalog()}
            >
              <RefreshCw /> 刷新目录
            </Button>
          </div>

          {status ? (
            <Callout tone="info">
              注入插件安装到 OpenCode 全局 plugins 目录，对所有项目生效；未托管项目只看到本页“默认注入技能”集合，已托管项目仍由项目的激活/注入列表控制。
            </Callout>
          ) : null}
        </div>
      </div>

      <div className="panel mb-4">
        <div className="panel-header">
          <div>
            <div className="panel-title">默认注入技能</div>
            <div className="panel-subtitle">
              仅影响未托管项目；新建/导入项目的初始注入集合也会使用这里的选择
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {saving ? (
              <Badge tone="amber">保存中…</Badge>
            ) : (
              <Badge tone="slate">改动自动保存</Badge>
            )}
            <Badge tone="cyan">已选 {selectedIds.length} 项</Badge>
          </div>
        </div>
        <div className="panel-body flex flex-col gap-3">
          <Callout tone="info">
            勾选结果会写入 OpenCode 全局注入状态。未托管项目按此集合注入技能；已托管项目仍按各自激活列表控制。项目专属技能不在此列出。
          </Callout>

          {unknownSelectedIds.length ? (
            <Callout tone="warning">
              <div className="flex flex-col gap-2">
                <div>
                  以下已选 ID 当前不在技能列表中（可能已删除、离线或属于项目专属技能），仍保留在默认集合中：
                </div>
                <div className="row-list">
                  {unknownSelectedIds.map((id) => (
                    <div key={id} className="row-card">
                      <div className="grow">
                        <div className="title mono">{id}</div>
                        <div className="sub">当前技能扫描结果中不存在</div>
                      </div>
                      <Button size="sm" variant="ghost" onClick={() => removeSelectedId(id)}>
                        取消选择
                      </Button>
                    </div>
                  ))}
                </div>
              </div>
            </Callout>
          ) : null}

          {!loading && injectableSkills.length > 0 && selectedIds.length === 0 ? (
            <EmptyState
              icon={<Boxes />}
              title="默认注入集合为空"
              description="未托管项目当前不会看到任何注入技能。从下方勾选需要注入的技能，改动会自动保存。"
            />
          ) : null}

          {loading && !injectableSkills.length ? (
            <div className="flex items-center gap-2 text-[12px] text-[var(--muted)]">
              <Spinner /> 正在扫描技能目录…
            </div>
          ) : (
            <>
              <div className="toolbar" style={{ marginBottom: 0 }}>
                <div className="search-wrap">
                  <Search />
                  <input
                    className="input"
                    placeholder="搜索技能 ID、名称、描述或 ownerLabel…"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    aria-label="搜索默认注入技能"
                  />
                </div>
                <Badge tone="slate">
                  {filteredCount} / {injectableSkills.length}
                </Badge>
                {query ? (
                  <Button size="sm" variant="ghost" onClick={() => setQuery('')}>
                    清除搜索
                  </Button>
                ) : null}
              </div>

              {groups.length ? (
                <div className="flex flex-col gap-3">
                  {groups.map((group) => {
                    const ids = group.skills.map((skill) => skill.id)
                    const selectedCount = ids.filter((id) => selectedSet.has(id)).length
                    const allSelected = ids.length > 0 && selectedCount === ids.length
                    const someSelected = selectedCount > 0 && selectedCount < ids.length
                    const sourceStale =
                      group.kind === 'mcp'
                        ? status?.catalogSources?.mcp?.ok === false
                        : group.kind === 'plugin'
                          ? status?.catalogSources?.plugin?.ok === false
                          : false
                    const groupStale = sourceStale || group.skills.some((skill) => skill.stale === true)
                    return (
                      <section
                        key={group.key}
                        className="flex flex-col gap-2 rounded-xl border border-[var(--border)] p-3"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <SelectionCheckbox
                            checked={allSelected}
                            indeterminate={someSelected}
                            label={`全选或取消 ${group.label}`}
                            onChange={() => toggleGroup(group)}
                          />
                          <GroupIcon kind={group.kind} />
                          <span className="text-[12.5px] font-semibold">{group.label}</span>
                          <Badge tone="slate">
                            {selectedCount} / {group.skills.length}
                          </Badge>
                          {groupStale ? <Badge tone="amber">离线缓存</Badge> : null}
                          <span className="spacer" />
                          <span className="text-[10.5px] text-[var(--muted-2)]">
                            {GROUP_KIND_LABEL[group.kind]}
                          </span>
                        </div>

                        <div className="row-list">
                          {group.skills.map((skill) => {
                            const selected = selectedSet.has(skill.id)
                            const confidence = confidenceMeta(skill.provenanceConfidence)
                            const available = skill.available !== false
                            return (
                              <label key={skill.key} className="row-card cursor-pointer">
                                <SelectionCheckbox
                                  checked={selected}
                                  label={`选择技能 ${skill.id}`}
                                  onChange={() => toggleSkill(skill.id)}
                                />
                                <div className="grow">
                                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                    <span className="title">{skill.name}</span>
                                    <span className="mono text-[10.5px] text-[var(--muted-2)]">
                                      {skill.id}
                                    </span>
                                  </div>
                                  <div className="sub" title={skill.description}>
                                    {skill.description || '没有 description，模型不会自动发现这个技能。'}
                                  </div>
                                </div>
                                <div className="flex max-w-[46%] flex-wrap items-center justify-end gap-1.5">
                                  {group.kind === 'file' ? (
                                    <Badge tone={scopeTone(skill.scope)}>{scopeLabel(skill.scope)}</Badge>
                                  ) : null}
                                  {group.kind === 'plugin' ? (
                                    <Badge tone={confidence.tone}>{confidence.label}</Badge>
                                  ) : null}
                                  {skill.stale ? <Badge tone="amber">缓存过期</Badge> : null}
                                  {available ? null : (
                                    <Badge tone="red">不可用</Badge>
                                  )}
                                </div>
                              </label>
                            )
                          })}
                        </div>
                      </section>
                    )
                  })}
                </div>
              ) : injectableSkills.length > 0 ? (
                <EmptyState
                  icon={<Search />}
                  title="没有匹配的技能"
                  description="换个搜索词，或清除搜索查看全部可注入技能。"
                  action={
                    <Button variant="primary" onClick={() => setQuery('')}>
                      清除搜索
                    </Button>
                  }
                />
              ) : loading ? null : (
                <EmptyState
                  icon={<Boxes />}
                  title="还没有可注入的技能"
                  description="没有扫描到可注入的全局/内置/MCP/插件技能。请检查技能目录，或点击刷新目录。"
                  action={
                    <Button variant="primary" loading={busy === 'refresh'} onClick={() => void refreshCatalog()}>
                      <RefreshCw /> 刷新目录
                    </Button>
                  }
                />
              )}
            </>
          )}
        </div>
      </div>

      <div className="panel">
        <div className="panel-header">
          <div>
            <div className="panel-title">OpenCode 插件目录</div>
            <div className="panel-subtitle">
              展示本地/第三方插件及其推断提供的技能；羽书注入插件也在其中，便于核对来源
            </div>
          </div>
          <Plug size={17} className="text-[var(--violet)]" />
        </div>
        <div className="panel-body flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="slate">共 {registryPlugins.length} 个插件</Badge>
            <Badge tone="slate">本地/第三方 {thirdPartyPlugins.length} 个</Badge>
            {builtinPluginCount > 0 ? (
              <Badge tone="slate">内置插件 {builtinPluginCount} 个（不在此列出）</Badge>
            ) : null}
          </div>

          {thirdPartyPlugins.length ? (
            <div className="row-list">
              {thirdPartyPlugins.map((plugin) => {
                const expanded = expandedPlugins.has(plugin.key)
                const isWritInjection =
                  plugin.id === INJECTION_PLUGIN_ID ||
                  (plugin.sourceType === 'local' &&
                    Boolean(plugin.localPath?.toLowerCase().endsWith(INJECTION_PLUGIN_FILENAME.toLowerCase())))
                return (
                  <div key={plugin.key} className="row-card">
                    <div className="grow flex flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="title">{plugin.id || plugin.key}</span>
                        {isWritInjection ? <Badge tone="cyan">羽书注入插件</Badge> : null}
                        <Badge tone={plugin.state === 'active' ? 'green' : 'red'}>
                          {plugin.state === 'active' ? '运行中 active' : '失败 failed'}
                        </Badge>
                        {plugin.stale ? <Badge tone="amber">离线缓存</Badge> : null}
                        <Badge tone="slate">{pluginSourceLabel(plugin.sourceType)}</Badge>
                        {plugin.version ? <Badge tone="slate">v{plugin.version}</Badge> : null}
                      </div>
                      <div className="sub mono" title={plugin.key}>
                        key: {plugin.key}
                      </div>
                      {plugin.target ? (
                        <div className="text-[11px] text-[var(--muted)] break-all">
                          target：<span className="mono">{plugin.target}</span>
                        </div>
                      ) : null}
                      {plugin.localPath ? (
                        <div className="text-[11px] text-[var(--muted)] break-all">
                          本地路径：
                          <span className="mono" title={plugin.localPath}>
                            {shortPath(plugin.localPath)}
                          </span>
                        </div>
                      ) : null}
                      {plugin.error ? (
                        <div className="text-[11px] text-[var(--red)] break-all">错误：{plugin.error}</div>
                      ) : null}
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[11px] text-[var(--muted)]">
                          推断提供的技能：{plugin.skillIds.length} 个
                        </span>
                        {plugin.skillIds.length > 0 ? (
                          <Button size="sm" variant="ghost" onClick={() => togglePluginExpanded(plugin.key)}>
                            {expanded ? '收起' : '展开'}
                          </Button>
                        ) : null}
                      </div>
                      {expanded ? (
                        plugin.skillIds.length ? (
                          <div className="flex flex-wrap gap-1.5">
                            {plugin.skillIds.map((skillId) => (
                              <Badge key={skillId} tone="slate">
                                <span className="mono">{skillId}</span>
                              </Badge>
                            ))}
                          </div>
                        ) : (
                          <div className="text-[11px] text-[var(--muted-2)]">
                            尚未推断到该插件提供的技能。
                          </div>
                        )
                      ) : null}
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <EmptyState
              icon={<Plug />}
              title="没有检测到本地或第三方插件"
              description="如果刚安装 OpenCode 插件，请点击上方“刷新目录”重新扫描。内置插件不在本列表中展示。"
            />
          )}
        </div>
      </div>

      <div className="mb-4">
        <AutoRulesPanel targetKind="default" title="默认技能自动注入规则" />
      </div>

      <Modal
        open={restartOpen}
        title="重启 OpenCode 服务"
        subtitle="让正在运行的 OpenCode 共享服务重新加载更新后的注入插件"
        onClose={() => {
          if (busy !== 'restart') setRestartOpen(false)
        }}
        footer={
          <>
            <Button variant="ghost" disabled={busy === 'restart'} onClick={() => setRestartOpen(false)}>
              稍后
            </Button>
            <Button variant="primary" loading={busy === 'restart'} onClick={() => void restartOpencode()}>
              <Power /> 重启 OpenCode 服务
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-2 text-[12px] text-[var(--muted)]">
          <div>将执行：`opencode service restart`，重启共享的 OpenCode 后台服务。</div>
          <Callout tone="warning">
            共享该服务的所有 OpenCode TUI/客户端会话和正在运行的任务都会受到影响并可能中断；会话数据不会删除，客户端重连后可继续。当前插件文件与状态文件不会改变。
          </Callout>
        </div>
      </Modal>

      <Modal
        open={removeOpen}
        title="停用并移除注入插件"
        subtitle="会关闭全局注入开关，并把羽书注入插件文件移入回收站"
        onClose={() => {
          if (busy !== 'remove') setRemoveOpen(false)
        }}
        footer={
          <>
            <Button variant="ghost" disabled={busy === 'remove'} onClick={() => setRemoveOpen(false)}>
              取消
            </Button>
            <Button variant="danger" loading={busy === 'remove'} onClick={() => void removePlugin()}>
              <Trash2 /> 停用并移除
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-2 text-[12px] text-[var(--muted)]">
          <div>将执行以下操作：</div>
          <div>· 关闭全局注入开关（injection.enabled = false）</div>
          <div>· 移除 OpenCode 全局 plugins 目录中的羽书注入插件文件</div>
          <div>· 同步注入状态文件，OpenCode 将回退为原生技能可见行为</div>
          <Callout tone="warning">
            移除后未托管项目不再按默认集合过滤技能；已托管项目的同步配置不受影响。需要时可重新启用并点击「修复/重装插件」。
          </Callout>
        </div>
      </Modal>
    </div>
  )
}
