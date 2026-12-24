import type { InjectionStatus } from './types.js'

export const INJECTION_PLUGIN_ID = 'winged-writ.injection'
export const INJECTION_PLUGIN_FILENAME = 'winged-writ-injection.js'

export interface InjectionRepairNotice {
  level: 'success' | 'warning' | 'error'
  message: string
}

/** 两页共享的修复结果判定：迁移错误、运行时加载失败与待重启优先于“插件版本一致”。 */
export function summarizeInjectionRepair(status: InjectionStatus): InjectionRepairNotice {
  const migrationErrors = status.migrationErrors ?? []
  const runtimeFailed = status.runtimePlugin?.status === 'failed'
  if (!status.enabled) {
    return {
      level: 'warning',
      message: '全局注入管理当前已关闭，未安装或更新注入插件'
    }
  }
  if (migrationErrors.length) {
    return {
      level: 'error',
      message: `修复已完成，但迁移/初始化存在错误：${migrationErrors[0]}`
    }
  }
  if (runtimeFailed) {
    return {
      level: 'warning',
      message: `注入插件已修复/重装，但运行时加载失败：${status.runtimePlugin?.error ?? '请检查 OpenCode 日志'}`
    }
  }
  if (status.restartRequired) {
    return {
      level: 'warning',
      message: `需要重启 OpenCode 服务后生效${status.restartReason ? `：${status.restartReason}` : ''}`
    }
  }
  const healthy = status.pluginInstalled && status.pluginCurrent
  return healthy
    ? { level: 'success', message: '注入插件已修复/重装' }
    : { level: 'warning', message: `已执行修复，但插件状态仍异常：${status.error ?? '请检查插件路径'}` }
}
