import { useLayoutEffect, type ReactNode } from 'react'
import { SkillDetailPanel } from '../components/SkillDetailPanel'
import { useAppStore } from '../store'

export function SkillDetailPage({
  skillKey,
  initialTab
}: {
  skillKey: string
  initialTab?: 'usage' | 'review'
}): ReactNode {
  const closeSkill = useAppStore((state) => state.closeSkill)
  const refreshSkills = useAppStore((state) => state.refreshSkills)

  useLayoutEffect(() => {
    const main = document.querySelector('.main')
    if (main) main.scrollTop = 0
  }, [skillKey])

  return (
    <div className="page">
      <SkillDetailPanel
        skillKey={skillKey}
        initialTab={initialTab}
        backLabel="技能矩阵"
        onClose={closeSkill}
        onChanged={() => void refreshSkills()}
      />
    </div>
  )
}
