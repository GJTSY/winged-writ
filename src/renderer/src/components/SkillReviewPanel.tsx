import { useEffect, useRef, useState, type ReactNode } from 'react'
import { BrainCircuit, RefreshCw, Save, Star, Trash2 } from 'lucide-react'
import type { EvaluateSkillInput, SkillReviewData } from '../../../shared/types'
import { SKILL_EVALUATION_VERDICT_LABELS } from '../../../shared/skill-insights'
import { relativeTime } from '../lib/format'
import { useAppStore } from '../store'
import { Badge, Button, Callout, Field, Modal, Spinner } from './ui'

const RATING_LABELS: Record<number, string> = {
  1: '踩坑',
  2: '别扭',
  3: '一般',
  4: '好用',
  5: '称手'
}

function EvaluationCard({
  data,
  onReevaluate
}: {
  data: SkillReviewData
  onReevaluate: () => void
}): ReactNode {
  const evaluation = data.evaluation
  if (!evaluation) {
    return (
      <div className="text-[12px] text-[var(--muted)]">
        还没有模型评鉴记录。点击“模型评鉴”会在你确认后把技能快照交给模型，只保存结论文本，不自动修改分类、口碑或启用状态。
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge
          tone={
            evaluation.verdict === 'recommend'
              ? 'green'
              : evaluation.verdict === 'conditional'
                ? 'amber'
                : 'red'
          }
        >
          {SKILL_EVALUATION_VERDICT_LABELS[evaluation.verdict]}
        </Badge>
        {evaluation.score !== undefined ? <Badge tone="slate">参考分 {evaluation.score}/5</Badge> : null}
        <span className="text-[11px] text-[var(--muted)]">模型：{evaluation.model}</span>
        <span className="text-[11px] text-[var(--muted-2)]" title={new Date(evaluation.evaluatedAt).toLocaleString('zh-CN')}>
          {relativeTime(evaluation.evaluatedAt)}
        </span>
        {data.evaluationStale ? <Badge tone="amber">内容已变更，建议重新评鉴</Badge> : null}
        <span className="spacer" />
        <Button size="sm" variant="ghost" onClick={onReevaluate}>
          <RefreshCw /> 重新评鉴
        </Button>
      </div>
      <div className="text-[12px] leading-relaxed">{evaluation.summary}</div>
      {evaluation.strengths.length ? (
        <div>
          <div className="text-[11px] font-[650] text-[var(--green-bright)]">优点</div>
          <ul className="mt-1 list-disc pl-5 text-[12px] text-[var(--text-soft)]">
            {evaluation.strengths.map((item, index) => (
              <li key={`strength-${index}`}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {evaluation.risks.length ? (
        <div>
          <div className="text-[11px] font-[650] text-[var(--amber-bright)]">风险/不足</div>
          <ul className="mt-1 list-disc pl-5 text-[12px] text-[var(--text-soft)]">
            {evaluation.risks.map((item, index) => (
              <li key={`risk-${index}`}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {evaluation.suggestions.length ? (
        <div>
          <div className="text-[11px] font-[650] text-[var(--accent-bright)]">改进建议</div>
          <ul className="mt-1 list-disc pl-5 text-[12px] text-[var(--text-soft)]">
            {evaluation.suggestions.map((item, index) => (
              <li key={`suggestion-${index}`}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {data.evaluationHistory && data.evaluationHistory.length > 1 ? (
        <details className="text-[11px] text-[var(--muted)]">
          <summary className="cursor-pointer select-none">历史评鉴（{data.evaluationHistory.length}）</summary>
          <div className="mt-2 flex flex-col gap-1.5">
            {data.evaluationHistory.slice(1).map((item, index) => (
              <div key={`${item.evaluatedAt}-${index}`} className="flex items-center gap-2">
                <Badge tone="slate">{SKILL_EVALUATION_VERDICT_LABELS[item.verdict]}</Badge>
                <span className="truncate">{item.summary}</span>
                <span className="shrink-0 text-[var(--muted-2)]">{relativeTime(item.evaluatedAt)}</span>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  )
}

export function SkillReviewPanel({
  skillKey,
  projectPath
}: {
  skillKey: string
  projectPath?: string
}): ReactNode {
  const notify = useAppStore((state) => state.notify)
  const [data, setData] = useState<SkillReviewData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [rating, setRating] = useState(0)
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [evalOpen, setEvalOpen] = useState(false)
  const [model, setModel] = useState('')
  const [evaluating, setEvaluating] = useState(false)
  const [evalError, setEvalError] = useState<string | null>(null)
  const loadSeqRef = useRef(0)
  const actionSeqRef = useRef(0)
  const contextRef = useRef({ skillKey, projectPath })
  contextRef.current = { skillKey, projectPath }

  const isCurrent = (context: { skillKey: string; projectPath?: string }): boolean =>
    contextRef.current.skillKey === context.skillKey &&
    contextRef.current.projectPath === context.projectPath

  const load = async (): Promise<void> => {
    const seq = ++loadSeqRef.current
    const context = { skillKey, projectPath }
    setLoading(true)
    setError(null)
    try {
      const result = await window.writ.skills.review(skillKey, projectPath)
      if (seq !== loadSeqRef.current || !isCurrent(context)) return
      setData(result)
      setRating(result.preference?.rating ?? 0)
      setNote(result.preference?.note ?? '')
    } catch (caught) {
      if (seq === loadSeqRef.current && isCurrent(context)) {
        setError(caught instanceof Error ? caught.message : String(caught))
      }
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }

  useEffect(() => {
    setData(null)
    setRating(0)
    setNote('')
    setError(null)
    setEvalError(null)
    setEvaluating(false)
    setSaving(false)
    setClearing(false)
    setEvalOpen(false)
    void load()
    return () => {
      loadSeqRef.current += 1
      actionSeqRef.current += 1
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skillKey, projectPath])

  const savePreference = async (): Promise<void> => {
    if (rating < 1) {
      setError('请先选择 1–5 档口碑')
      return
    }
    const seq = ++actionSeqRef.current
    const context = { skillKey, projectPath }
    setSaving(true)
    setError(null)
    try {
      const preference = await window.writ.skills.setPreference(skillKey, { rating, note }, projectPath)
      if (seq !== actionSeqRef.current || !isCurrent(context)) return
      setData((current) => ({ ...(current ?? {}), preference }))
      notify('人工口碑已保存', 'success')
    } catch (caught) {
      if (seq === actionSeqRef.current && isCurrent(context)) {
        const message = caught instanceof Error ? caught.message : String(caught)
        setError(message)
        notify(message, 'error')
      }
    } finally {
      if (seq === actionSeqRef.current) setSaving(false)
    }
  }

  const clearPreference = async (): Promise<void> => {
    if (!data?.preference) return
    if (!window.confirm('清除该技能的人工口碑？')) return
    const seq = ++actionSeqRef.current
    const context = { skillKey, projectPath }
    setClearing(true)
    setError(null)
    try {
      await window.writ.skills.clearPreference(skillKey, projectPath)
      if (seq !== actionSeqRef.current || !isCurrent(context)) return
      setData((current) => {
        const next = { ...(current ?? {}) }
        delete next.preference
        return next
      })
      setRating(0)
      setNote('')
      notify('已清除人工口碑', 'success')
    } catch (caught) {
      if (seq === actionSeqRef.current && isCurrent(context)) {
        const message = caught instanceof Error ? caught.message : String(caught)
        setError(message)
        notify(message, 'error')
      }
    } finally {
      if (seq === actionSeqRef.current) setClearing(false)
    }
  }

  const runEvaluation = async (): Promise<void> => {
    const seq = ++actionSeqRef.current
    const context = { skillKey, projectPath }
    setEvaluating(true)
    setEvalError(null)
    try {
      const input: EvaluateSkillInput = {
        confirm: true,
        ...(model.trim() ? { model: model.trim() } : {})
      }
      const evaluation = await window.writ.skills.evaluate(skillKey, input, projectPath)
      if (seq !== actionSeqRef.current || !isCurrent(context)) return
      setData((current) => {
        const previous = current?.evaluationHistory ?? []
        const history = [evaluation, ...previous.filter((item) => item.evaluatedAt !== evaluation.evaluatedAt)].slice(0, 5)
        return {
          ...(current ?? {}),
          evaluation,
          evaluationStale: false,
          evaluationHistory: history
        }
      })
      setEvalOpen(false)
      notify('模型评鉴完成，结果已保存到本地', 'success')
    } catch (caught) {
      if (seq === actionSeqRef.current && isCurrent(context)) {
        const message = caught instanceof Error ? caught.message : String(caught)
        setEvalError(message)
      }
    } finally {
      if (seq === actionSeqRef.current) setEvaluating(false)
    }
  }

  if (loading && !data) {
    return (
      <div className="flex items-center gap-2 text-[12px] text-[var(--muted)]">
        <Spinner /> 正在读取口碑与评鉴…
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      {error ? <Callout tone="warning">{error}</Callout> : null}

      <div className="panel">
        <div className="panel-header">
          <div>
            <div className="panel-title flex items-center gap-1.5">
              <Star size={14} /> 人工口碑
            </div>
            <div className="panel-subtitle">
              1–5 档 + 可选短评，只保存在本机；不参与等级、分级，也不影响启用或注入
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            {data?.preference ? (
              <Badge tone="slate">最近更新 {relativeTime(data.preference.updatedAt)}</Badge>
            ) : (
              <Badge tone="slate">未评</Badge>
            )}
          </div>
        </div>
        <div className="panel-body flex flex-col gap-3">
          <div className="rating-row" role="group" aria-label="人工口碑评分">
            {[1, 2, 3, 4, 5].map((value) => (
              <button
                key={value}
                type="button"
                className={`rating-star ${rating >= value ? 'active' : ''}`}
                aria-label={`${value} 档：${RATING_LABELS[value]}`}
                aria-pressed={rating === value}
                onClick={() => setRating(value)}
              >
                <Star size={20} fill={rating >= value ? 'currentColor' : 'none'} />
                <span>{RATING_LABELS[value]}</span>
              </button>
            ))}
          </div>
          <Field label="短评（最多 500 字）">
            <textarea
              className="input min-h-[72px] resize-y"
              value={note}
              maxLength={500}
              placeholder="例如：流程清楚，但某一步依赖本机环境…"
              onChange={(event) => setNote(event.target.value)}
            />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" onClick={() => void savePreference()} loading={saving} disabled={rating < 1}>
              <Save /> 保存口碑
            </Button>
            {data?.preference ? (
              <Button variant="ghost" onClick={() => void clearPreference()} loading={clearing}>
                <Trash2 /> 清除口碑
              </Button>
            ) : null}
            <span className="text-[11px] text-[var(--muted-2)]">
              自动评鉴不会运行；模型评鉴需要你显式点击确认。
            </span>
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-header">
          <div>
            <div className="panel-title flex items-center gap-1.5">
              <BrainCircuit size={14} /> 模型评鉴
            </div>
            <div className="panel-subtitle">
              显式触发一次模型审阅；结果只是参考意见，会随技能内容变更提示可能过期
            </div>
          </div>
          <Button variant="primary" size="sm" onClick={() => setEvalOpen(true)}>
            <BrainCircuit /> {data?.evaluation ? '重新评鉴' : '模型评鉴'}
          </Button>
        </div>
        <div className="panel-body">
          {data ? <EvaluationCard data={data} onReevaluate={() => setEvalOpen(true)} /> : null}
        </div>
      </div>

      <div className="text-[11px] leading-relaxed text-[var(--muted-2)]">
        口碑与评鉴只保存在本地数据库；模型评鉴不会自动修改技能分级、启用状态或注入策略，也不会上传其他数据。
        评鉴时会把技能快照（SKILL.md 节选与文件清单）以临时附件方式交给当前配置的模型；快照在请求结束后清理。
      </div>

      <Modal
        open={evalOpen}
        title={data?.evaluation ? '重新进行模型评鉴' : '模型评鉴'}
        subtitle="确认后才会调用模型；只保存结构化结论，不保存完整对话"
        onClose={() => {
          if (!evaluating) {
            setEvalOpen(false)
            setEvalError(null)
          }
        }}
        footer={
          <>
            <Button
              variant="ghost"
              disabled={evaluating}
              onClick={() => {
                setEvalOpen(false)
                setEvalError(null)
              }}
            >
              取消
            </Button>
            <Button variant="primary" loading={evaluating} onClick={() => void runEvaluation()}>
              确认并评鉴
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3 text-[12px]">
          <Callout tone="info">
            将把当前技能的快照（SKILL.md 正文节选与文件清单）发送给你本机 OpenCode 配置的模型，用于生成评鉴意见。
            只在你确认后执行；不会自动运行，也不会修改技能内容或分类。
          </Callout>
          <Field label="模型（可选）">
            <input
              className="input"
              value={model}
              placeholder="留空使用 WRIT_VERIFY_MODEL 或默认免费模型，例如 provider/model"
              onChange={(event) => setModel(event.target.value)}
              disabled={evaluating}
            />
          </Field>
          {evalError ? <Callout tone="warning">{evalError}</Callout> : null}
          {evaluating ? (
            <div className="flex items-center gap-2 text-[12px] text-[var(--muted)]">
              <Spinner /> 正在等待模型返回评鉴…（最长约 3 分钟）
            </div>
          ) : null}
        </div>
      </Modal>
    </div>
  )
}
