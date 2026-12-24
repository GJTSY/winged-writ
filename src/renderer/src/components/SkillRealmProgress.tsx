import type { ReactNode } from 'react'
import { motion, useReducedMotion } from 'motion/react'
import { deriveSkillUsageLevel } from '../../../shared/skill-level'

/** 等级进度条：唯一输入为累计使用回合数，只升不降，不排名、不代表质量。 */
export function SkillRealmProgress({
  episodes,
  compact = false
}: {
  episodes: number
  compact?: boolean
}): ReactNode {
  const reduce = useReducedMotion()
  const level = deriveSkillUsageLevel(episodes)
  const percent = Math.max(level.progress * 100, episodes > 0 ? 4 : 2)
  const remaining = level.nextAt !== undefined ? Math.max(0, level.nextAt - episodes) : 0
  return (
    <div className={`realm-progress ${compact ? 'compact' : ''}`.trim()}>
      <div className="realm-progress-head">
        <span className="realm-progress-label">{level.label}</span>
        <span className="realm-progress-count">{episodes} 次使用</span>
        {level.nextAt !== undefined ? (
          <span className="realm-progress-next">
            距 {level.nextLabel} 还差 {remaining} 次
          </span>
        ) : (
          <span className="realm-progress-next">已达最高境界</span>
        )}
      </div>
      <div
        className="realm-progress-track"
        role="progressbar"
        aria-label="等级境界进度"
        aria-valuemin={level.minCalls}
        aria-valuemax={level.nextAt ?? level.minCalls}
        aria-valuenow={episodes}
      >
        <motion.span
          className="realm-progress-fill"
          initial={reduce ? false : { width: 0 }}
          animate={{ width: `${percent}%` }}
          transition={reduce ? { duration: 0 } : { duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
        />
      </div>
      {!compact ? (
        <div className="realm-progress-hint">
          按累计使用回合计算（加载/点名与读用型文件访问合并）；只升不降，不跨技能比较，不代表质量。
        </div>
      ) : null}
    </div>
  )
}
