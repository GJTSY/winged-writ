import type { ReactNode } from 'react'
import {
  Box,
  FolderTree,
  Layers,
  Link2,
  ListChecks,
  Map as MapIcon,
  Pencil,
  PlayCircle,
  Sparkles
} from 'lucide-react'
import type { ProjectIntro } from '../../../shared/types'
import { resolveProjectRelativeLink } from '../../../shared/navigation'
import {
  featureStatusLabel,
  formatDate,
  introStatusLabel,
  projectTypeLabel
} from '../lib/format'
import { introCompleteness } from '../lib/intro'
import { useAppStore } from '../store'
import { Badge, Button, SectionTitle } from './ui'
import { MarkdownPreview } from './MarkdownPreview'

export function IntroView({
  intro,
  projectType,
  projectPath,
  onEdit
}: {
  intro: ProjectIntro
  projectType?: string
  projectPath?: string
  onEdit: () => void
}): ReactNode {
  const notify = useAppStore((state) => state.notify)
  const completeness = introCompleteness(intro)
  const techGroups = new Map<string, typeof intro.techStack>()
  for (const item of intro.techStack) {
    const category = item.category?.trim() || '其他'
    const list = techGroups.get(category) ?? []
    list.push(item)
    techGroups.set(category, list)
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="hero">
        <div className="flex items-start justify-between gap-5">
          <div>
            <div className="mb-2 flex items-center gap-2 flex-wrap">
              <span className="page-eyebrow">Project</span>
              <span className="status-pill" data-status={intro.status}>
                {introStatusLabel(intro.status)}
              </span>
              {projectType ? <Badge tone="cyan">{projectTypeLabel(projectType)}</Badge> : null}
            </div>
            <h1>{intro.name}</h1>
            {intro.tagline ? <div className="tagline">{intro.tagline}</div> : null}
            {intro.updatedAt ? (
              <div className="mt-2 text-[10.5px] text-[var(--muted-2)]">更新于 {formatDate(intro.updatedAt)}</div>
            ) : null}
          </div>
          <Button variant="ghost" size="sm" onClick={onEdit}>
            <Pencil /> 编辑介绍
          </Button>
        </div>
        {intro.summary ? (
          <div className="summary markdown">
            <MarkdownPreview content={intro.summary} basePath={projectPath} />
          </div>
        ) : (
          <div className="summary text-[var(--muted)]">还没有项目简介。可以让 OpenCode 生成，或手动编辑。</div>
        )}
      </div>

      <div className="info-grid">
        <div className="flex flex-col gap-4">
          {intro.features.length ? (
            <div className="panel">
              <div className="panel-header">
                <div>
                  <div className="panel-title">核心功能</div>
                  <div className="panel-subtitle">{intro.features.length} 项</div>
                </div>
                <Sparkles size={16} className="text-[var(--accent)]" />
              </div>
              <div className="panel-body row-list">
                {intro.features.map((feature, index) => (
                  <div key={`${feature.title}-${index}`} className="row-card">
                    <span className="status-pill" data-status={feature.status}>
                      {featureStatusLabel(feature.status)}
                    </span>
                    <div className="grow">
                      <div className="title">{feature.title}</div>
                      {feature.description ? <div className="sub">{feature.description}</div> : null}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {intro.architecture?.trim() ? (
            <div className="panel">
              <div className="panel-header">
                <div className="panel-title">架构说明</div>
                <Box size={16} className="text-[var(--accent)]" />
              </div>
              <div className="panel-body">
                <MarkdownPreview content={intro.architecture} basePath={projectPath} />
              </div>
            </div>
          ) : null}

          {intro.directoryGuide.length ? (
            <div className="panel">
              <div className="panel-header">
                <div className="panel-title">目录导览</div>
                <FolderTree size={16} className="text-[var(--accent)]" />
              </div>
              <div className="panel-body">
                <div className="row-list">
                  {intro.directoryGuide.map((item) => (
                    <div key={item.path} className="row-card">
                      <code className="mono text-[11px] text-[var(--accent-bright)]">{item.path}</code>
                      <span className="grow text-[12px] text-[var(--muted)]">{item.purpose}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ) : null}

          {intro.gettingStarted.length ? (
            <div className="panel">
              <div className="panel-header">
                <div className="panel-title">快速开始</div>
                <PlayCircle size={16} className="text-[var(--accent)]" />
              </div>
              <div className="panel-body row-list">
                {intro.gettingStarted.map((item, index) => (
                  <div key={`${item.step}-${index}`} className="row-card items-start">
                    <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-[var(--border)] text-[10px] text-[var(--muted)]">
                      {index + 1}
                    </span>
                    <div className="grow">
                      <div className="title">{item.step}</div>
                      {item.command ? (
                        <pre className="mono mt-1 overflow-auto rounded-md border border-[var(--border)] bg-[var(--code-bg)] px-2 py-1 text-[11px] text-[var(--text-soft)]">
                          {item.command}
                        </pre>
                      ) : null}
                      {item.note ? <div className="sub whitespace-normal">{item.note}</div> : null}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {intro.conventions.length ? (
            <div className="panel">
              <div className="panel-header">
                <div className="panel-title">开发约定</div>
                <ListChecks size={16} className="text-[var(--accent)]" />
              </div>
              <div className="panel-body">
                <ul className="ml-4 list-disc space-y-1 text-[12px] text-[var(--muted)]">
                  {intro.conventions.map((item, index) => (
                    <li key={`${item}-${index}`}>{item}</li>
                  ))}
                </ul>
              </div>
            </div>
          ) : null}

          {intro.roadmap.length ? (
            <div className="panel">
              <div className="panel-header">
                <div className="panel-title">路线图</div>
                <MapIcon size={16} className="text-[var(--accent)]" />
              </div>
              <div className="panel-body">
                <ul className="ml-4 list-disc space-y-1 text-[12px] text-[var(--muted)]">
                  {intro.roadmap.map((item, index) => (
                    <li key={`${item}-${index}`}>{item}</li>
                  ))}
                </ul>
              </div>
            </div>
          ) : null}

          {!intro.features.length &&
          !intro.architecture?.trim() &&
          !intro.directoryGuide.length &&
          !intro.gettingStarted.length &&
          !intro.conventions.length &&
          !intro.roadmap.length ? (
            <div className="panel">
              <div className="panel-header">
                <div className="panel-title">完善项目介绍</div>
                <Sparkles size={16} className="text-[var(--accent)]" />
              </div>
              <div className="panel-body">
                <div className="text-[12px] text-[var(--muted)]">
                  补充核心功能、架构说明、目录导览和快速开始后，项目首页会更完整，模型也更容易理解项目。
                </div>
                <Button variant="ghost" size="sm" className="mt-3" onClick={onEdit}>
                  <Pencil /> 编辑介绍
                </Button>
              </div>
            </div>
          ) : null}
        </div>

        <div className="flex flex-col gap-4">
          <div className="panel">
            <div className="panel-header">
              <div>
                <div className="panel-title">技术栈</div>
                <div className="panel-subtitle">{intro.techStack.length} 项</div>
              </div>
              <Layers size={16} className="text-[var(--violet)]" />
            </div>
            <div className="panel-body flex flex-col gap-3">
              {[...techGroups.entries()].map(([category, items]) => (
                <div key={category}>
                  <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-2)]">
                    {category}
                  </div>
                  <div className="chip-list">
                    {items.map((item) => (
                      <span key={`${category}-${item.name}`} className="tech-chip">
                        {item.name}
                        {item.version ? <small>{item.version}</small> : null}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
              {!intro.techStack.length ? <div className="text-[12px] text-[var(--muted)]">还没有识别到技术栈</div> : null}
            </div>
          </div>

          <div className="panel">
            <div className="panel-header">
              <div className="panel-title">介绍完整度</div>
              <Badge tone={completeness >= 70 ? 'green' : completeness >= 40 ? 'amber' : 'red'}>
                {completeness}%
              </Badge>
            </div>
            <div className="panel-body">
              <div className="progress">
                <span style={{ width: `${completeness}%` }} />
              </div>
              <div className="mt-2 text-[11px] text-[var(--muted)]">
                {completeness >= 70
                  ? '信息比较完整，可以直接作为项目上下文。'
                  : '补充简介、技术栈、功能、目录和启动命令后，模型会更容易理解项目。'}
              </div>
            </div>
          </div>

          {intro.links.length ? (
            <div className="panel">
              <div className="panel-header">
                <div className="panel-title">相关链接</div>
                <Link2 size={16} className="text-[var(--accent)]" />
              </div>
              <div className="panel-body row-list">
                {intro.links.map((item) => {
                  const external = /^https?:\/\//i.test(item.url)
                  const resolved =
                    !external && projectPath ? resolveProjectRelativeLink(projectPath, item.url) : null
                  const canOpen = external || Boolean(resolved)
                  const title = external
                    ? '在默认浏览器中打开外部链接'
                    : resolved
                      ? `在默认应用中打开项目内文件：${resolved}`
                      : '无法直接打开：仅支持 http(s) 链接或项目内相对路径'
                  return (
                    <button
                      key={`${item.label}-${item.url}`}
                      type="button"
                      className={`row-card text-left ${canOpen ? '' : 'cursor-default'}`}
                      aria-disabled={!canOpen}
                      title={title}
                      onClick={() => {
                        if (external) {
                          void window.writ.app.openExternal(item.url).catch((error) => {
                            notify(error instanceof Error ? error.message : String(error), 'error')
                          })
                        } else if (resolved) {
                          void window.writ.projects.openFolder(resolved).catch((error) => {
                            notify(error instanceof Error ? error.message : String(error), 'error')
                          })
                        }
                      }}
                    >
                      <div className="grow">
                        <div className="title">{item.label}</div>
                        <div className="sub">
                          {item.url}
                          {!canOpen ? ' · 不支持直接打开，请按项目路径本地查看' : ''}
                        </div>
                      </div>
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
