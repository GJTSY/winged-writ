import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Plus, Sparkles, Trash2, Wand2 } from 'lucide-react'
import type { IntroValidationIssue, Project, ProjectIntro } from '../../../shared/types'
import { aiIntroPrompt, cloneIntro, emptyIntro, featureStatusOptions, introCompleteness, introStatusOptions } from '../lib/intro'
import { useAppStore } from '../store'
import { Badge, Button, Callout, Field, Modal, Tabs } from './ui'
import { CodeEditor } from './CodeEditor'

function linesToArray(value: string): string[] {
  return value.split('\n').map((line) => line.trim())
}

function coerceIntroDraft(input: unknown, fallback: ProjectIntro): ProjectIntro | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const raw = input as Partial<ProjectIntro>
  const text = (value: unknown, defaultValue: string): string =>
    typeof value === 'string' ? value : defaultValue
  const strings = (value: unknown, defaultValue: string[]): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : defaultValue
  const objects = <T,>(value: unknown, defaultValue: T[]): unknown[] =>
    Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : defaultValue
  return {
    schemaVersion: 1,
    name: text(raw.name, fallback.name),
    tagline: text(raw.tagline, fallback.tagline ?? ''),
    summary: text(raw.summary, fallback.summary),
    status: (raw.status ?? fallback.status) as ProjectIntro['status'],
    techStack: objects(raw.techStack, fallback.techStack).map((item) => {
      const row = item as Partial<ProjectIntro['techStack'][number]>
      return {
        name: text(row.name, ''),
        category: text(row.category, ''),
        version: text(row.version, '')
      }
    }),
    features: objects(raw.features, fallback.features).map((item) => {
      const row = item as Partial<ProjectIntro['features'][number]>
      return {
        title: text(row.title, ''),
        description: text(row.description, ''),
        status: (row.status ?? 'planned') as ProjectIntro['features'][number]['status']
      }
    }),
    architecture: text(raw.architecture, fallback.architecture ?? ''),
    directoryGuide: objects(raw.directoryGuide, fallback.directoryGuide).map((item) => {
      const row = item as Partial<ProjectIntro['directoryGuide'][number]>
      return { path: text(row.path, ''), purpose: text(row.purpose, '') }
    }),
    gettingStarted: objects(raw.gettingStarted, fallback.gettingStarted).map((item) => {
      const row = item as Partial<ProjectIntro['gettingStarted'][number]>
      return {
        step: text(row.step, ''),
        command: text(row.command, ''),
        ...(typeof row.note === 'string' ? { note: row.note } : {})
      }
    }),
    conventions: strings(raw.conventions, fallback.conventions),
    roadmap: strings(raw.roadmap, fallback.roadmap),
    links: objects(raw.links, fallback.links).map((item) => {
      const row = item as Partial<ProjectIntro['links'][number]>
      return { label: text(row.label, ''), url: text(row.url, '') }
    }),
    updatedAt: text(raw.updatedAt, fallback.updatedAt ?? '')
  }
}

export function IntroEditor({
  open,
  project,
  intro,
  onClose,
  onSaved
}: {
  open: boolean
  project: Project
  intro: ProjectIntro | null
  onClose: () => void
  onSaved: (intro: ProjectIntro) => void
}): ReactNode {
  const notify = useAppStore((state) => state.notify)
  const [draft, setDraft] = useState<ProjectIntro>(intro ?? emptyIntro(project.name))
  const [mode, setMode] = useState<'form' | 'json'>('form')
  const [jsonText, setJsonText] = useState('')
  const [issues, setIssues] = useState<IntroValidationIssue[]>([])
  const [saving, setSaving] = useState(false)
  const [detecting, setDetecting] = useState(false)
  const [dirty, setDirty] = useState(false)
  const openedRef = useRef(false)

  useEffect(() => {
    if (!open) {
      openedRef.current = false
      return
    }
    if (openedRef.current) return
    openedRef.current = true
    const next = cloneIntro(intro, project.name)
    setDraft(next)
    setMode('form')
    setJsonText(JSON.stringify(next, null, 2))
    setIssues([])
    setDirty(false)
  }, [open, intro, project.name])

  const patch = (value: Partial<ProjectIntro>) => {
    setDraft((current) => ({ ...current, ...value }))
    setDirty(true)
  }

  const requestClose = () => {
    if (dirty && !window.confirm('项目介绍有未保存的修改，确定关闭吗？')) return
    onClose()
  }

  const changeMode = (nextMode: 'form' | 'json') => {
    if (nextMode === mode) return
    if (nextMode === 'json') {
      setJsonText(JSON.stringify(draft, null, 2))
      setIssues([])
      setMode('json')
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(jsonText)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setIssues([{ path: '(JSON)', message: `无法切换到表单：${message}` }])
      notify('JSON 格式错误，已保留当前 JSON 文本', 'error')
      return
    }
    const nextDraft = coerceIntroDraft(parsed, draft)
    if (!nextDraft) {
      setIssues([{ path: '(JSON)', message: '无法切换到表单：顶层必须是 JSON 对象' }])
      notify('JSON 格式错误，已保留当前 JSON 文本', 'error')
      return
    }
    if (JSON.stringify(nextDraft) !== JSON.stringify(draft)) setDirty(true)
    setDraft(nextDraft)
    setIssues([])
    setMode('form')
  }

  const save = async () => {
    setSaving(true)
    try {
      let parsed: unknown = draft
      if (mode === 'json') {
        try {
          parsed = JSON.parse(jsonText)
        } catch (error) {
          setIssues([{ path: '(JSON)', message: error instanceof Error ? error.message : String(error) }])
          notify('JSON 格式错误', 'error')
          return
        }
      } else {
        parsed = {
          ...draft,
          conventions: draft.conventions.filter((item) => item.trim()),
          roadmap: draft.roadmap.filter((item) => item.trim())
        }
      }
      const validation = await window.writ.projects.introValidate(parsed)
      if (!validation.ok) {
        setIssues(validation.issues)
        notify('项目介绍校验失败', 'error')
        return
      }
      const saved = await window.writ.projects.introSet(project.id, validation.data)
      setDirty(false)
      notify('项目介绍已保存', 'success')
      onSaved(saved)
      onClose()
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setSaving(false)
    }
  }

  const detect = async () => {
    if (
      (dirty || introCompleteness(draft) > 0) &&
      !window.confirm('自动识别会覆盖当前项目介绍草稿，确定继续吗？')
    ) {
      return
    }
    setDetecting(true)
    try {
      const detected = await window.writ.projects.introDetect(project.id)
      setDraft(detected)
      setJsonText(JSON.stringify(detected, null, 2))
      setIssues([])
      setDirty(true)
      notify('已根据项目文件生成草稿，请检查后保存', 'success')
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setDetecting(false)
    }
  }

  return (
    <Modal
      open={open}
      title="编辑项目介绍"
      subtitle="统一格式，保存后项目首页和 .writ/PROJECT.md 会一起更新。"
      onClose={requestClose}
      wide
      footer={
        <>
          <Button variant="ghost" onClick={requestClose}>
            取消
          </Button>
          <Button variant="primary" loading={saving} onClick={() => void save()}>
            保存项目介绍
          </Button>
        </>
      }
    >
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Tabs
          tabs={[
            { id: 'form', label: '表单' },
            { id: 'json', label: 'JSON' }
          ]}
          active={mode}
          onChange={(id) => changeMode(id as 'form' | 'json')}
        />
        <span className="spacer" />
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            void window.writ.app.copyText(aiIntroPrompt(project.name, project.path))
            notify('AI 生成提示词已复制', 'success')
          }}
        >
          <Sparkles /> 复制 AI 提示词
        </Button>
        <Button size="sm" variant="ghost" loading={detecting} onClick={() => void detect()}>
          <Wand2 /> 自动识别
        </Button>
      </div>

      {issues.length ? (
        <div className="mb-4">
          <Callout tone="error">
            {issues.map((issue) => (
              <div key={`${issue.path}-${issue.message}`}>
                <strong>{issue.path}</strong>：{issue.message}
              </div>
            ))}
          </Callout>
        </div>
      ) : null}

      {mode === 'json' ? (
        <div className="code-shell">
          <div className="code-shell-header">
            <span className="mono">intro.json</span>
            <span className="spacer" />
            <Badge tone="slate">JSON</Badge>
          </div>
          <CodeEditor
            value={jsonText}
            language="json"
            height="560px"
            onChange={(value) => {
              setJsonText(value)
              setDirty(true)
            }}
          />
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="form-grid">
            <Field label="项目名称">
              <input className="input" value={draft.name} onChange={(event) => patch({ name: event.target.value })} />
            </Field>
            <Field label="一句话简介">
              <input
                className="input"
                value={draft.tagline ?? ''}
                onChange={(event) => patch({ tagline: event.target.value })}
              />
            </Field>
            <Field label="状态">
              <select
                className="select"
                value={draft.status}
                onChange={(event) => patch({ status: event.target.value as ProjectIntro['status'] })}
              >
                {introStatusOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </Field>
            <div className="md:col-span-2">
              <Field label="项目简介" hint="支持 Markdown">
                <textarea
                  className="textarea"
                  rows={4}
                  value={draft.summary}
                  onChange={(event) => patch({ summary: event.target.value })}
                />
              </Field>
            </div>
          </div>

          <div className="form-section">
            <div className="mb-2 flex items-center justify-between">
              <div className="panel-title">技术栈</div>
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  patch({ techStack: [...draft.techStack, { name: '', category: '', version: '' }] })
                }
              >
                <Plus /> 添加
              </Button>
            </div>
            <div className="row-list">
              {draft.techStack.map((item, index) => (
                <div key={index} className="row-card">
                  <input
                    className="input"
                    placeholder="名称"
                    value={item.name}
                    onChange={(event) => {
                      const next = [...draft.techStack]
                      next[index] = { ...item, name: event.target.value }
                      patch({ techStack: next })
                    }}
                  />
                  <input
                    className="input"
                    placeholder="分类"
                    value={item.category ?? ''}
                    onChange={(event) => {
                      const next = [...draft.techStack]
                      next[index] = { ...item, category: event.target.value }
                      patch({ techStack: next })
                    }}
                  />
                  <input
                    className="input"
                    placeholder="版本"
                    value={item.version ?? ''}
                    onChange={(event) => {
                      const next = [...draft.techStack]
                      next[index] = { ...item, version: event.target.value }
                      patch({ techStack: next })
                    }}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label="删除技术栈项"
                    title="删除技术栈项"
                    onClick={() => patch({ techStack: draft.techStack.filter((_, i) => i !== index) })}
                  >
                    <Trash2 />
                  </Button>
                </div>
              ))}
              {!draft.techStack.length ? <div className="text-[12px] text-[var(--muted)]">还没有技术栈</div> : null}
            </div>
          </div>

          <div className="form-section">
            <div className="mb-2 flex items-center justify-between">
              <div className="panel-title">核心功能</div>
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  patch({ features: [...draft.features, { title: '', description: '', status: 'planned' }] })
                }
              >
                <Plus /> 添加
              </Button>
            </div>
            <div className="row-list">
              {draft.features.map((item, index) => (
                <div key={index} className="row-card">
                  <input
                    className="input"
                    placeholder="功能名"
                    value={item.title}
                    onChange={(event) => {
                      const next = [...draft.features]
                      next[index] = { ...item, title: event.target.value }
                      patch({ features: next })
                    }}
                  />
                  <input
                    className="input"
                    placeholder="说明"
                    value={item.description ?? ''}
                    onChange={(event) => {
                      const next = [...draft.features]
                      next[index] = { ...item, description: event.target.value }
                      patch({ features: next })
                    }}
                  />
                  <select
                    className="select"
                    value={item.status}
                    onChange={(event) => {
                      const next = [...draft.features]
                      next[index] = { ...item, status: event.target.value as typeof item.status }
                      patch({ features: next })
                    }}
                  >
                    {featureStatusOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label="删除核心功能"
                    title="删除核心功能"
                    onClick={() => patch({ features: draft.features.filter((_, i) => i !== index) })}
                  >
                    <Trash2 />
                  </Button>
                </div>
              ))}
              {!draft.features.length ? <div className="text-[12px] text-[var(--muted)]">还没有功能列表</div> : null}
            </div>
          </div>

          <div className="form-section">
            <Field label="架构说明" hint="Markdown">
              <textarea
                className="textarea"
                rows={5}
                value={draft.architecture ?? ''}
                onChange={(event) => patch({ architecture: event.target.value })}
              />
            </Field>
          </div>

          <div className="form-section">
            <div className="mb-2 flex items-center justify-between">
              <div className="panel-title">目录导览</div>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => patch({ directoryGuide: [...draft.directoryGuide, { path: '', purpose: '' }] })}
              >
                <Plus /> 添加
              </Button>
            </div>
            <div className="row-list">
              {draft.directoryGuide.map((item, index) => (
                <div key={index} className="row-card">
                  <input
                    className="input mono"
                    placeholder="路径"
                    value={item.path}
                    onChange={(event) => {
                      const next = [...draft.directoryGuide]
                      next[index] = { ...item, path: event.target.value }
                      patch({ directoryGuide: next })
                    }}
                  />
                  <input
                    className="input"
                    placeholder="说明"
                    value={item.purpose}
                    onChange={(event) => {
                      const next = [...draft.directoryGuide]
                      next[index] = { ...item, purpose: event.target.value }
                      patch({ directoryGuide: next })
                    }}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label="删除目录导览项"
                    title="删除目录导览项"
                    onClick={() => patch({ directoryGuide: draft.directoryGuide.filter((_, i) => i !== index) })}
                  >
                    <Trash2 />
                  </Button>
                </div>
              ))}
            </div>
          </div>

          <div className="form-section">
            <div className="mb-2 flex items-center justify-between">
              <div className="panel-title">快速开始</div>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => patch({ gettingStarted: [...draft.gettingStarted, { step: '', command: '' }] })}
              >
                <Plus /> 添加
              </Button>
            </div>
            <div className="row-list">
              {draft.gettingStarted.map((item, index) => (
                <div key={index} className="row-card">
                  <input
                    className="input"
                    placeholder="步骤"
                    value={item.step}
                    onChange={(event) => {
                      const next = [...draft.gettingStarted]
                      next[index] = { ...item, step: event.target.value }
                      patch({ gettingStarted: next })
                    }}
                  />
                  <input
                    className="input mono"
                    placeholder="命令"
                    value={item.command ?? ''}
                    onChange={(event) => {
                      const next = [...draft.gettingStarted]
                      next[index] = { ...item, command: event.target.value }
                      patch({ gettingStarted: next })
                    }}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label="删除快速开始项"
                    title="删除快速开始项"
                    onClick={() => patch({ gettingStarted: draft.gettingStarted.filter((_, i) => i !== index) })}
                  >
                    <Trash2 />
                  </Button>
                </div>
              ))}
            </div>
          </div>

          <div className="form-grid">
            <Field label="开发约定" hint="每行一条">
              <textarea
                className="textarea"
                rows={4}
                value={draft.conventions.join('\n')}
                onChange={(event) => patch({ conventions: linesToArray(event.target.value) })}
              />
            </Field>
            <Field label="路线图 / 待办" hint="每行一条">
              <textarea
                className="textarea"
                rows={4}
                value={draft.roadmap.join('\n')}
                onChange={(event) => patch({ roadmap: linesToArray(event.target.value) })}
              />
            </Field>
          </div>

          <div className="form-section">
            <div className="mb-2 flex items-center justify-between">
              <div className="panel-title">相关链接</div>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => patch({ links: [...draft.links, { label: '', url: '' }] })}
              >
                <Plus /> 添加
              </Button>
            </div>
            <div className="row-list">
              {draft.links.map((item, index) => (
                <div key={index} className="row-card">
                  <input
                    className="input"
                    placeholder="名称"
                    value={item.label}
                    onChange={(event) => {
                      const next = [...draft.links]
                      next[index] = { ...item, label: event.target.value }
                      patch({ links: next })
                    }}
                  />
                  <input
                    className="input mono"
                    placeholder="URL 或相对路径"
                    value={item.url}
                    onChange={(event) => {
                      const next = [...draft.links]
                      next[index] = { ...item, url: event.target.value }
                      patch({ links: next })
                    }}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label="删除相关链接"
                    title="删除相关链接"
                    onClick={() => patch({ links: draft.links.filter((_, i) => i !== index) })}
                  >
                    <Trash2 />
                  </Button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </Modal>
  )
}
