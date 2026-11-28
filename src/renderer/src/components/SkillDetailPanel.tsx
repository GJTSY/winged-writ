import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { motion } from 'motion/react'
import {
  AlertTriangle,
  BarChart3,
  ChevronLeft,
  Clipboard,
  Code2,
  FileCode2,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  FolderTree,
  Info,
  Save,
  Trash2,
  X
} from 'lucide-react'
import type { SkillDetail, SkillFileInfo, SkillUsageResult } from '../../../shared/types'
import { cn, formatBytes, relativeTime, scopeLabel, scopeTone, shortPath } from '../lib/format'
import { useAppStore } from '../store'
import { Badge, Button, Callout, EmptyState, Field, IconButton, Modal, Spinner, Stat, Tabs } from './ui'
import { CodeEditor } from './CodeEditor'
import { MarkdownPreview } from './MarkdownPreview'

type DetailTab = 'prompt' | 'code' | 'references' | 'info' | 'usage'

function languageOf(file?: SkillFileInfo | null): string {
  return (file?.ext ?? '').replace('.', '').toLowerCase()
}

export function SkillDetailPanel({
  skillKey,
  projectPath,
  initialTab,
  backLabel,
  onClose,
  onChanged
}: {
  skillKey: string
  projectPath?: string
  initialTab?: 'usage'
  backLabel?: string
  onClose: () => void
  onChanged?: () => void
}): ReactNode {
  const notify = useAppStore((state) => state.notify)
  const setNavigationGuard = useAppStore((state) => state.setNavigationGuard)
  const [detail, setDetail] = useState<SkillDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [tab, setTab] = useState<DetailTab>('prompt')
  const [meta, setMeta] = useState({ name: '', description: '', autoinvoke: true, license: '', compatibility: '' })
  const [body, setBody] = useState('')
  const [raw, setRaw] = useState('')
  const [promptMode, setPromptMode] = useState<'editor' | 'raw'>('editor')
  const [preview, setPreview] = useState(false)
  const [metaDirty, setMetaDirty] = useState(false)
  const [bodyDirty, setBodyDirty] = useState(false)
  const [rawDirty, setRawDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [selectedFile, setSelectedFile] = useState<SkillFileInfo | null>(null)
  const [fileContent, setFileContent] = useState('')
  const [fileNewline, setFileNewline] = useState<'lf' | 'crlf'>('lf')
  const [fileDirty, setFileDirty] = useState(false)
  const [fileLoading, setFileLoading] = useState(false)
  const [newFileOpen, setNewFileOpen] = useState(false)
  const [newFilePath, setNewFilePath] = useState('')
  const [trashOpen, setTrashOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [usage, setUsage] = useState<SkillUsageResult | null>(null)
  const [usageLoading, setUsageLoading] = useState(false)

  const dirty = metaDirty || bodyDirty || rawDirty || fileDirty

  const load = async () => {
    setLoading(true)
    try {
      const next = await window.skilldeck.skills.get(skillKey, projectPath)
      setDetail(next)
      setMeta({
        name: next.name,
        description: next.description,
        autoinvoke: next.autoinvoke,
        license: typeof next.frontmatter.license === 'string' ? next.frontmatter.license : '',
        compatibility:
          typeof next.frontmatter.compatibility === 'string' ? next.frontmatter.compatibility : ''
      })
      setBody(next.body)
      setRaw(next.raw)
      setMetaDirty(false)
      setBodyDirty(false)
      setRawDirty(false)
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
    setTab(initialTab ?? 'prompt')
    setSelectedFile(null)
    setPreview(false)
    setPromptMode('editor')
    setUsage(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skillKey, projectPath])

  useEffect(() => {
    if (initialTab) setTab(initialTab)
  }, [initialTab])

  useEffect(() => {
    if (tab !== 'usage' || !detail) return
    let cancelled = false
    setUsageLoading(true)
    void window.skilldeck.usage
      .skill(detail.id)
      .then((result) => {
        if (!cancelled) setUsage(result)
      })
      .catch((error) => {
        if (!cancelled) {
          setUsage({
            available: false,
            reason: 'error',
            message: error instanceof Error ? error.message : String(error),
            scannedAt: Date.now(),
            range: { days: 0, to: Date.now() },
            warnings: []
          })
        }
      })
      .finally(() => {
        if (!cancelled) setUsageLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [tab, detail?.id])

  const loadUsage = async () => {
    if (!detail) return
    setUsageLoading(true)
    try {
      setUsage(await window.skilldeck.usage.skill(detail.id, { force: true }))
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setUsageLoading(false)
    }
  }

  const codeFiles = useMemo(
    () => (detail?.files ?? []).filter((file) => file.kind === 'code'),
    [detail]
  )
  const referenceFiles = useMemo(
    () => (detail?.files ?? []).filter((file) => file.kind !== 'prompt' && file.kind !== 'code'),
    [detail]
  )
  const allCodeFiles = useMemo(
    () => (detail?.files ?? []).filter((file) => file.kind === 'code'),
    [detail]
  )

  const requestClose = () => {
    if (!backLabel && dirty && !window.confirm('有未保存的修改，确定关闭吗？')) return
    onClose()
  }

  useEffect(() => {
    if (!backLabel) return
    setNavigationGuard(() => {
      if (!dirty) return true
      return window.confirm('有未保存的修改，确定离开吗？')
    })
    return () => setNavigationGuard(null)
  }, [backLabel, dirty, setNavigationGuard])

  useEffect(() => {
    if (!backLabel) return
    const listener = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('.modal-backdrop')) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable="true"], .cm-editor')) return
      event.preventDefault()
      requestClose()
    }
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backLabel, dirty, onClose])

  const backButton = backLabel ? (
    <Button variant="ghost" size="sm" onClick={requestClose}>
      <ChevronLeft /> {backLabel}
    </Button>
  ) : null

  const applySummary = (updated: Partial<SkillDetail>) => {
    setDetail((current) => (current ? { ...current, ...updated } : current))
  }

  const saveMeta = async () => {
    if (!detail) return
    setSaving(true)
    try {
      const updated = await window.skilldeck.skills.updateMeta(
        skillKey,
        {
          name: meta.name,
          description: meta.description,
          autoinvoke: meta.autoinvoke,
          license: meta.license.trim() ? meta.license.trim() : null,
          compatibility: meta.compatibility.trim() ? meta.compatibility.trim() : null
        },
        projectPath
      )
      applySummary(updated)
      setMetaDirty(false)
      notify('技能信息已保存', 'success')
      onChanged?.()
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setSaving(false)
    }
  }

  const saveBody = async () => {
    if (!detail) return
    setSaving(true)
    try {
      const updated = await window.skilldeck.skills.updateBody(skillKey, body, projectPath)
      applySummary(updated)
      setBodyDirty(false)
      notify('提示词已保存', 'success')
      onChanged?.()
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setSaving(false)
    }
  }

  const refreshFiles = async () => {
    try {
      const next = await window.skilldeck.skills.get(skillKey, projectPath)
      setDetail((current) =>
        current
          ? {
              ...current,
              files: next.files,
              fileCount: next.fileCount,
              size: next.size,
              mtime: next.mtime,
              warnings: next.warnings,
              registered: next.registered,
              shadowed: next.shadowed
            }
          : next
      )
    } catch {
      // Keep the current detail if the refresh fails.
    }
  }

  const saveRaw = async () => {
    setSaving(true)
    try {
      await window.skilldeck.skills.updateRaw(skillKey, raw, projectPath)
      setRawDirty(false)
      notify('SKILL.md 原文已保存', 'success')
      await load()
      onChanged?.()
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setSaving(false)
    }
  }

  const openFile = async (file: SkillFileInfo) => {
    if (fileDirty && !window.confirm('当前文件有未保存修改，切换会丢失，继续吗？')) return
    setSelectedFile(file)
    setFileDirty(false)
    if (!file.isText) {
      setFileContent('')
      return
    }
    setFileLoading(true)
    try {
      const result = await window.skilldeck.skills.readFile(skillKey, file.path, projectPath)
      setFileContent(result.content)
      setFileNewline(result.newline)
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setFileLoading(false)
    }
  }

  const saveFile = async () => {
    if (!selectedFile || !selectedFile.isText) return
    setSaving(true)
    try {
      await window.skilldeck.skills.writeFile(skillKey, selectedFile.path, fileContent, projectPath)
      setFileDirty(false)
      notify('文件已保存', 'success')
      await refreshFiles()
      onChanged?.()
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setSaving(false)
    }
  }

  const createFile = async () => {
    const relative = newFilePath.trim().replaceAll('\\', '/')
    if (!relative) return
    try {
      await window.skilldeck.skills.createFile(skillKey, relative, '', projectPath)
      setNewFileOpen(false)
      setNewFilePath('')
      await refreshFiles()
      notify('文件已创建', 'success')
      setTab(relative.startsWith('scripts') || /\.(py|js|ts|ps1|sh)$/.test(relative) ? 'code' : 'references')
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  const deleteFile = async () => {
    if (!selectedFile) return
    if (!window.confirm(`删除文件 ${selectedFile.path}？会移动到 SkillDeck 回收站。`)) return
    try {
      await window.skilldeck.skills.deleteFile(skillKey, selectedFile.path, projectPath)
      setSelectedFile(null)
      setFileContent('')
      await refreshFiles()
      notify('文件已移入回收站', 'success')
      onChanged?.()
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  const trashSkill = async () => {
    setDeleting(true)
    try {
      const result = await window.skilldeck.skills.trash(skillKey, projectPath)
      notify(`技能已移入回收站：${shortPath(result.trashPath ?? '')}`, 'success')
      onChanged?.()
      setNavigationGuard(null)
      onClose()
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setDeleting(false)
      setTrashOpen(false)
    }
  }

  if (loading && !detail) {
    return (
      <section className="detail-panel p-5">
        {backButton ? <div className="mb-2">{backButton}</div> : null}
        {!backLabel ? (
          <div className="mb-2 flex justify-end">
            <IconButton label="关闭详情" onClick={requestClose}>
              <X />
            </IconButton>
          </div>
        ) : null}
        <div className="p-3 text-center muted">
          <span className="spinner inline-block" />
          <div className="mt-3">读取技能信息…</div>
        </div>
      </section>
    )
  }

  if (!detail) {
    return (
      <section className="detail-panel p-5">
        {backButton ? <div className="mb-2">{backButton}</div> : null}
        {!backLabel ? (
          <div className="mb-2 flex justify-end">
            <IconButton label="关闭详情" onClick={requestClose}>
              <X />
            </IconButton>
          </div>
        ) : null}
        <EmptyState title="无法读取技能" description="文件可能已被移动或删除。" />
      </section>
    )
  }

  const tabs = [
    { id: 'prompt', label: '提示词', icon: <FileText /> },
    { id: 'code', label: '代码工具', icon: <Code2 />, badge: <span className="nav-count">{allCodeFiles.length}</span> },
    { id: 'references', label: '参考与资源', icon: <FolderTree />, badge: <span className="nav-count">{referenceFiles.length}</span> },
    { id: 'info', label: '技能信息', icon: <Info /> },
    {
      id: 'usage',
      label: '用量',
      icon: <BarChart3 />,
      badge: usage?.skill?.calls ? <span className="nav-count">{usage.skill.calls}</span> : undefined
    }
  ]

  return (
    <motion.section className="detail-panel" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
      <div className="flex items-start justify-between gap-5 border-b border-[var(--border)] p-5">
        <div className="min-w-0">
          {backButton ? <div className="mb-3">{backButton}</div> : null}
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="m-0 text-[20px] font-[760] tracking-[-0.03em]">{detail.name}</h2>
            <Badge tone={scopeTone(detail.scope)}>{scopeLabel(detail.scope)}</Badge>
            {detail.flat ? <Badge tone="slate">单文件</Badge> : null}
            {detail.shadowed ? <Badge tone="red">被覆盖</Badge> : null}
            {!detail.registered ? <Badge tone="amber">未注册</Badge> : null}
            {detail.warnings.length ? (
              <Badge tone="amber" title={detail.warnings.map((warning) => warning.message).join('\n')}>
                <AlertTriangle size={10} /> {detail.warnings.length} 个警告
              </Badge>
            ) : null}
          </div>
          <div className="mono mt-1 text-[11px] text-[var(--muted-2)]">{detail.id}</div>
          <div className="mt-2 max-w-[900px] text-[12px] text-[var(--muted)]">{detail.description}</div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => window.skilldeck.app.showItemInFolder(detail.skillFilePath)}
          >
            <FolderOpen /> 打开目录
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              void window.skilldeck.app.copyText(detail.skillFilePath)
              notify('路径已复制', 'success')
            }}
          >
            <Clipboard /> 复制路径
          </Button>
          <Button variant="danger" size="sm" onClick={() => setTrashOpen(true)}>
            <Trash2 /> 删除
          </Button>
          {backLabel ? null : (
            <IconButton label="关闭详情" onClick={requestClose}>
              <X />
            </IconButton>
          )}
        </div>
      </div>

      <Tabs tabs={tabs} active={tab} onChange={(id) => setTab(id as DetailTab)} />

      {detail.warnings.length ? (
        <div className="px-5 pt-4">
          <Callout tone="warning">
            {detail.warnings.map((warning) => (
              <div key={warning.code}>{warning.message}</div>
            ))}
          </Callout>
        </div>
      ) : null}

      <div className="p-5">
        {tab === 'prompt' ? (
          <div className="prompt-layout">
            <div className="flex flex-col gap-4">
              <div className="panel">
                <div className="panel-header">
                  <div>
                    <div className="panel-title">技能信息</div>
                    <div className="panel-subtitle">frontmatter 字段</div>
                  </div>
                  {metaDirty ? <Badge tone="amber">未保存</Badge> : null}
                </div>
                <div className="panel-body flex flex-col gap-3">
                  <Field label="显示名称" hint="只影响展示，不改变技能 ID">
                    <input
                      className="input"
                      value={meta.name}
                      onChange={(event) => {
                        setMeta({ ...meta, name: event.target.value })
                        setMetaDirty(true)
                      }}
                    />
                  </Field>
                  <Field label="description" hint="模型是否自动发现这个技能，主要看这段">
                    <textarea
                      className="textarea"
                      rows={5}
                      value={meta.description}
                      onChange={(event) => {
                        setMeta({ ...meta, description: event.target.value })
                        setMetaDirty(true)
                      }}
                    />
                  </Field>
                  <label className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border)] px-3 py-2">
                    <span>
                      <span className="block text-[12px] font-semibold">自动展示给模型</span>
                      <span className="block text-[11px] text-[var(--muted-2)]">
                        关闭后写入 metadata.opencode/autoinvoke: false
                      </span>
                    </span>
                    <input
                      type="checkbox"
                      checked={meta.autoinvoke}
                      onChange={(event) => {
                        setMeta({ ...meta, autoinvoke: event.target.checked })
                        setMetaDirty(true)
                      }}
                    />
                  </label>
                  <div className="form-grid">
                    <Field label="license">
                      <input
                        className="input"
                        value={meta.license}
                        onChange={(event) => {
                          setMeta({ ...meta, license: event.target.value })
                          setMetaDirty(true)
                        }}
                        placeholder="可选"
                      />
                    </Field>
                    <Field label="compatibility">
                      <input
                        className="input"
                        value={meta.compatibility}
                        onChange={(event) => {
                          setMeta({ ...meta, compatibility: event.target.value })
                          setMetaDirty(true)
                        }}
                        placeholder="可选"
                      />
                    </Field>
                  </div>
                  <div className="actions-row">
                    <Button size="sm" loading={saving} onClick={saveMeta} disabled={!metaDirty}>
                      <Save /> 保存元数据
                    </Button>
                  </div>
                </div>
              </div>

              <div className="panel">
                <div className="panel-header">
                  <div>
                    <div className="panel-title">来源</div>
                    <div className="panel-subtitle">{detail.sourceLabel}</div>
                  </div>
                </div>
                <div className="panel-body text-[11px] text-[var(--muted)]">
                  <div className="mono break-all">{shortPath(detail.skillFilePath)}</div>
                  <div className="mt-2">
                    {detail.fileCount} 个文件 · {formatBytes(detail.size)} · 更新于 {relativeTime(detail.mtime)}
                  </div>
                </div>
              </div>
            </div>

            <div className="flex min-w-0 flex-col gap-3">
              <div className="flex items-center gap-2">
                <div className="panel-title">SKILL.md</div>
                <Badge tone={promptMode === 'raw' ? 'violet' : 'cyan'}>{promptMode === 'raw' ? '原文' : '提示词'}</Badge>
                {bodyDirty || rawDirty ? <Badge tone="amber">未保存</Badge> : null}
                <span className="spacer" />
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    if ((bodyDirty || rawDirty) && !window.confirm('切换模式会丢失未保存修改，继续吗？')) return
                    setPromptMode(promptMode === 'raw' ? 'editor' : 'raw')
                    setBodyDirty(false)
                    setRawDirty(false)
                    void load()
                  }}
                >
                  {promptMode === 'raw' ? '提示词模式' : '原文模式'}
                </Button>
                {promptMode === 'editor' ? (
                  <Button size="sm" variant="ghost" onClick={() => setPreview(!preview)}>
                    {preview ? '编辑' : '预览'}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  loading={saving}
                  onClick={promptMode === 'raw' ? saveRaw : saveBody}
                  disabled={promptMode === 'raw' ? !rawDirty : !bodyDirty}
                >
                  <Save /> 保存
                </Button>
              </div>

              {promptMode === 'raw' ? (
                <div className="code-shell">
                  <div className="code-shell-header">
                    <FileText size={13} /> SKILL.md（含 frontmatter）
                    <span className="spacer" />
                    <span>UTF-8 · {detail.flat ? '单文件' : '目录技能'}</span>
                  </div>
                  <CodeEditor
                    value={raw}
                    language="markdown"
                    height="520px"
                    onChange={(value) => {
                      setRaw(value)
                      setRawDirty(true)
                    }}
                  />
                </div>
              ) : preview ? (
                <div className="code-shell" style={{ minHeight: 420, maxHeight: 620, overflow: 'auto', padding: 16 }}>
                  <MarkdownPreview content={body} />
                </div>
              ) : (
                <div className="code-shell">
                  <div className="code-shell-header">
                    <FileText size={13} /> 提示词正文
                    <span className="spacer" />
                    <span>Markdown · UTF-8</span>
                  </div>
                  <CodeEditor
                    value={body}
                    language="markdown"
                    height="520px"
                    onChange={(value) => {
                      setBody(value)
                      setBodyDirty(true)
                    }}
                  />
                </div>
              )}
            </div>
          </div>
        ) : null}

        {tab === 'code' ? (
          <div className="file-tab-layout">
            <div>
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="panel-title">代码工具</div>
                <Button size="sm" variant="ghost" onClick={() => setNewFileOpen(true)}>
                  <FilePlus2 /> 新建
                </Button>
              </div>
              <div className="file-list">
                {codeFiles.length ? (
                  codeFiles.map((file) => (
                    <button
                      key={file.path}
                      type="button"
                      className={cn('file-item', selectedFile?.path === file.path && 'active')}
                      onClick={() => void openFile(file)}
                    >
                      <FileCode2 />
                      <span className="grow">{file.path}</span>
                      <span>{formatBytes(file.size)}</span>
                    </button>
                  ))
                ) : (
                  <div className="px-2 py-4 text-[11px] text-[var(--muted)]">还没有脚本文件</div>
                )}
              </div>
              {selectedFile ? (
                <div className="mt-3 flex items-center gap-2">
                  <Button size="sm" variant="ghost" onClick={() => void openFile(selectedFile)}>
                    重新读取
                  </Button>
                  <Button size="sm" variant="danger" onClick={() => void deleteFile()}>
                    <Trash2 /> 删除
                  </Button>
                </div>
              ) : null}
            </div>

            <div className="min-w-0">
              {selectedFile && selectedFile.kind === 'code' ? (
                <>
                  <div className="mb-2 flex items-center gap-2">
                    <div className="mono min-w-0 truncate text-[11px] text-[var(--muted)]">{selectedFile.path}</div>
                    <Badge tone="slate">{formatBytes(selectedFile.size)}</Badge>
                    <Badge tone="slate">{fileNewline === 'crlf' ? 'CRLF' : 'LF'}</Badge>
                    {fileDirty ? <Badge tone="amber">未保存</Badge> : null}
                    <span className="spacer" />
                    <Button
                      size="sm"
                      onClick={() => void saveFile()}
                      loading={saving}
                      disabled={!fileDirty || !selectedFile.isText}
                    >
                      <Save /> 保存文件
                    </Button>
                  </div>
                  {selectedFile.isText ? (
                    <div className="code-shell">
                      <CodeEditor
                        value={fileContent}
                        language={languageOf(selectedFile)}
                        height="470px"
                        onChange={(value) => {
                          setFileContent(value)
                          setFileDirty(true)
                        }}
                      />
                    </div>
                  ) : (
                    <EmptyState
                      icon={<FileCode2 />}
                      title="二进制文件"
                      description="应用内不预览二进制内容，请在文件夹中打开。"
                      action={
                        <Button size="sm" onClick={() => window.skilldeck.app.showItemInFolder(detail.skillFilePath)}>
                          <FolderOpen /> 打开技能目录
                        </Button>
                      }
                    />
                  )}
                </>
              ) : (
                <EmptyState
                  icon={<Code2 />}
                  title="选择一个代码文件"
                  description="脚本、工具和可执行文件会出现在这里。应用不会执行它们。"
                />
              )}
              {fileLoading ? <div className="mt-2 text-[11px] text-[var(--muted)]">读取文件…</div> : null}
            </div>
          </div>
        ) : null}

        {tab === 'references' ? (
          <div className="row-list">
            {referenceFiles.length ? (
              referenceFiles.map((file) => (
                <div key={file.path} className="row-card">
                  <FileText size={15} className="text-[var(--muted)]" />
                  <div className="grow">
                    <div className="title mono">{file.path}</div>
                    <div className="sub">
                      {file.kind} · {formatBytes(file.size)} · {relativeTime(file.mtime)}
                    </div>
                  </div>
                  {file.isText ? (
                    <Button size="sm" variant="ghost" onClick={() => void openFile(file)}>
                      查看
                    </Button>
                  ) : (
                    <Button size="sm" variant="ghost" onClick={() => window.skilldeck.app.showItemInFolder(detail.skillFilePath)}>
                      打开目录
                    </Button>
                  )}
                </div>
              ))
            ) : (
              <EmptyState title="没有参考文件" description="references/、examples/、assets/ 里的文件会显示在这里。" />
            )}
            {selectedFile && selectedFile.kind !== 'code' && selectedFile.kind !== 'prompt' ? (
              <div className="mt-3">
                <div className="mb-2 flex items-center gap-2">
                  <div className="mono text-[11px] text-[var(--muted)]">{selectedFile.path}</div>
                  <span className="spacer" />
                  {selectedFile.isText ? (
                    <Button size="sm" onClick={() => void saveFile()} disabled={!fileDirty}>
                      <Save /> 保存
                    </Button>
                  ) : null}
                </div>
                {selectedFile.isText ? (
                  <div className="code-shell">
                    <CodeEditor
                      value={fileContent}
                      language={languageOf(selectedFile)}
                      height="420px"
                      onChange={(value) => {
                        setFileContent(value)
                        setFileDirty(true)
                      }}
                    />
                  </div>
                ) : (
                  <Callout tone="info">二进制资源不在这里预览，请使用“打开目录”。</Callout>
                )}
              </div>
            ) : null}
          </div>
        ) : null}

        {tab === 'info' ? (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div className="panel">
              <div className="panel-header">
                <div className="panel-title">frontmatter</div>
              </div>
              <div className="panel-body">
                <pre className="mono max-h-[420px] overflow-auto rounded-lg border border-[var(--border)] bg-[#080c12] p-3 text-[11px] text-[var(--text-soft)]">
                  {JSON.stringify(detail.frontmatter, null, 2)}
                </pre>
              </div>
            </div>
            <div className="panel">
              <div className="panel-header">
                <div className="panel-title">文件清单</div>
                <Badge tone="slate">{detail.files.length}</Badge>
              </div>
              <div className="panel-body">
                <div className="row-list max-h-[420px] overflow-auto">
                  {detail.files.map((file) => (
                    <div key={file.path} className="row-card">
                      <FileText size={14} className="text-[var(--muted)]" />
                      <div className="grow">
                        <div className="title mono">{file.path}</div>
                        <div className="sub">
                          {file.kind} · {formatBytes(file.size)}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
            <div className="panel lg:col-span-2">
              <div className="panel-header">
                <div className="panel-title">使用情况</div>
              </div>
              <div className="panel-body grid grid-cols-2 gap-3 text-[12px] md:grid-cols-4">
                <div>
                  <div className="text-[var(--muted)]">来源</div>
                  <div className="mt-1">{detail.sourceLabel}</div>
                </div>
                <div>
                  <div className="text-[var(--muted)]">技能 ID</div>
                  <div className="mono mt-1">{detail.id}</div>
                </div>
                <div>
                  <div className="text-[var(--muted)]">激活项目</div>
                  <div className="mt-1">
                    {detail.activeInProjectIds?.length ? `${detail.activeInProjectIds.length} 个` : '未激活'}
                  </div>
                </div>
                <div>
                  <div className="text-[var(--muted)]">自动展示</div>
                  <div className="mt-1">{detail.autoinvoke ? '是' : '否'}</div>
                </div>
                <div className="col-span-2 md:col-span-4">
                  <div className="text-[var(--muted)]">绝对路径</div>
                  <div className="mono mt-1 break-all text-[11px]">{detail.skillFilePath}</div>
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {tab === 'usage' ? (
          <div className="flex flex-col gap-4">
            {usageLoading ? (
              <div className="flex items-center gap-2 text-[12px] text-[var(--muted)]">
                <Spinner /> 正在读取 OpenCode 用量…
              </div>
            ) : null}

            {!usageLoading && usage && !usage.available ? (
              <Callout tone="warning">{usage.message ?? '用量统计暂不可用'}</Callout>
            ) : null}

            {!usageLoading && usage?.available && !usage.skill ? (
              <EmptyState
                title="还没有调用记录"
                description="使用 OpenCode 加载过这个技能后，这里会显示调用次数和文件访问。"
              />
            ) : null}

            {usage?.skill ? (
              <>
                <div className="stat-grid">
                  <Stat label="总调用" value={usage.skill.calls} />
                  <Stat label="模型加载" value={usage.skill.modelCalls} />
                  <Stat label="用户 @ 提及" value={usage.skill.userMentions} />
                  <Stat label="文件触达" value={usage.skill.fileTouches} />
                  <Stat label="最近调用" value={relativeTime(usage.skill.lastUsedAt)} small />
                </div>

                {usage.skill.scope === 'builtin' ? (
                  <Callout tone="info">内置技能没有独立文件目录，只统计调用次数。</Callout>
                ) : null}

                <div className="panel">
                  <div className="panel-header">
                    <div>
                      <div className="panel-title">文件访问</div>
                      <div className="panel-subtitle">
                        读取、编辑、写入、搜索和命令行引用的技能内文件
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge tone="slate">{usage.skill.files.length} 个文件</Badge>
                      <Button size="sm" variant="ghost" onClick={() => void loadUsage()}>
                        刷新
                      </Button>
                    </div>
                  </div>
                  <div className="panel-body">
                    {usage.skill.files.length ? (
                      <div className="usage-file-list">
                        {usage.skill.files.map((file) => (
                          <div key={`${file.kind}:${file.path}`} className="usage-file-row">
                            <div className="usage-file-icon">
                              {file.kind === 'directory' ? <Folder size={14} /> : <FileText size={14} />}
                            </div>
                            <div className="grow min-w-0">
                              <div className="mono truncate" title={file.path}>
                                {file.path}
                              </div>
                              <div className="mt-1 flex flex-wrap gap-1">
                                {Object.entries(file.tools).map(([tool, count]) => (
                                  <span key={tool} className="usage-tool-badge">
                                    {tool} × {count}
                                  </span>
                                ))}
                                {file.approximate ? (
                                  <span className="usage-tool-badge" title="从 shell 命令中尽力解析">
                                    近似
                                  </span>
                                ) : null}
                              </div>
                            </div>
                            <div className="text-right shrink-0">
                              <div className="font-[650]">{file.count}</div>
                              <div className="text-[10px] text-[var(--muted-2)]">
                                {relativeTime(file.lastUsedAt)}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="text-[12px] text-[var(--muted)]">
                        没有记录到附属文件访问。技能正文加载次数已经计入上面的“总调用”。
                      </div>
                    )}
                  </div>
                </div>

                {usage.skill.projects.length ? (
                  <div className="panel">
                    <div className="panel-header">
                      <div className="panel-title">项目分布</div>
                    </div>
                    <div className="panel-body flex flex-wrap gap-2">
                      {usage.skill.projects.map((project) => (
                        <Badge key={project.projectId ?? 'none'} tone="slate">
                          {project.name} · {project.calls}
                        </Badge>
                      ))}
                    </div>
                  </div>
                ) : null}

                <div className="text-[11px] text-[var(--muted-2)]">
                  数据来自本机 OpenCode 会话数据库，只读；不包含提示词正文或工具输出。
                </div>
              </>
            ) : null}
          </div>
        ) : null}
      </div>

      <Modal
        open={newFileOpen}
        title="新建文件"
        subtitle="输入相对技能目录的路径，例如 scripts/run.py"
        onClose={() => setNewFileOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setNewFileOpen(false)}>
              取消
            </Button>
            <Button variant="primary" onClick={() => void createFile()} disabled={!newFilePath.trim()}>
              创建
            </Button>
          </>
        }
      >
        <Field label="文件路径">
          <input
            className="input mono"
            autoFocus
            value={newFilePath}
            onChange={(event) => setNewFilePath(event.target.value)}
            placeholder="scripts/new-tool.py"
            onKeyDown={(event) => {
              if (event.key === 'Enter') void createFile()
            }}
          />
        </Field>
      </Modal>

      <Modal
        open={trashOpen}
        title="删除技能"
        subtitle="技能目录会移动到 SkillDeck 回收站，不会立即永久删除。"
        onClose={() => setTrashOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setTrashOpen(false)}>
              取消
            </Button>
            <Button variant="danger" loading={deleting} onClick={() => void trashSkill()}>
              <Trash2 /> 移到回收站
            </Button>
          </>
        }
      >
        <Callout tone="warning">
          将删除 <strong>{detail.name}</strong>（{detail.id}）。
          {detail.scope === 'global' ? ' 这是全局技能，会影响所有项目。' : ' 这是项目技能，只影响当前项目。'}
        </Callout>
      </Modal>
    </motion.section>
  )
}
