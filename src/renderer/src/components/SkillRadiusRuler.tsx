import type { ReactNode } from 'react'
import { motion, useReducedMotion } from 'motion/react'
import {
  SKILL_TIER_CHARS,
  SKILL_TIER_LABELS,
  parseSkillTier,
  type SkillTierChar
} from '../../../shared/skill-classification'

const RULER_SHORT_LABELS: Record<SkillTierChar, string> = {
  道: '通用基底',
  法: '工程通法',
  术: '方向技法',
  器: '平台工具',
  专: '项目个案'
}

export function SkillRadiusRuler({
  tier,
  className
}: {
  tier?: string
  className?: string
}): ReactNode {
  const reduce = useReducedMotion()
  const parsed = tier ? parseSkillTier(tier) : null
  const description = parsed
    ? `分级 ${tier}：主范围 ${parsed.primary}（${SKILL_TIER_LABELS[parsed.primary].primary}）${
        parsed.inner ? `，内核 ${parsed.inner}（${SKILL_TIER_LABELS[parsed.inner].inner}）` : ''
      }；只表示适用半径，不代表高低`
    : '未分档：适用半径未知'
  return (
    <div className={`radius-ruler ${className ?? ''}`.trim()} role="img" aria-label={description} title={description}>
      <div className="radius-ruler-track">
        <span className="radius-ruler-line" aria-hidden="true" />
        {SKILL_TIER_CHARS.map((char, index) => {
          const active = parsed?.primary === char
          const isInner = parsed?.inner === char
          return (
            <motion.div
              key={char}
              className="radius-ruler-node"
              data-active={active}
              data-inner={isInner}
              initial={reduce ? false : { opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={reduce ? { duration: 0 } : { delay: 0.04 * index, duration: 0.24 }}
            >
              <span className="radius-ruler-char">{char}</span>
              <span className="radius-ruler-label">{RULER_SHORT_LABELS[char]}</span>
              {active && isInner ? <span className="radius-ruler-inner-tag">内核</span> : null}
            </motion.div>
          )
        })}
      </div>
      <div className="radius-ruler-caption">
        {parsed ? (
          <>
            <strong>{tier}</strong>
            <span>
              主范围 {parsed.primary} · {SKILL_TIER_LABELS[parsed.primary].primary}
            </span>
            {parsed.inner ? (
              <span>
                内核 {parsed.inner} · {SKILL_TIER_LABELS[parsed.inner].inner}
              </span>
            ) : (
              <span>单字纯档</span>
            )}
            <span className="radius-ruler-note">只表示适用半径，不代表高低</span>
          </>
        ) : (
          <span className="radius-ruler-note">尚未分档；可在“技能信息”页签设置分级与标签</span>
        )}
      </div>
    </div>
  )
}
