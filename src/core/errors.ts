import type { ApiError } from '../shared/types.js'

export class AppError extends Error {
  code: string
  status: number
  details?: unknown

  constructor(code: string, message: string, status = 400, details?: unknown) {
    super(message)
    this.name = 'AppError'
    this.code = code
    this.status = status
    this.details = details
  }
}

export function toApiError(error: unknown): ApiError {
  if (error instanceof AppError) {
    return { code: error.code, message: error.message, details: error.details }
  }
  if (error instanceof Error) {
    return { code: 'INTERNAL_ERROR', message: error.message }
  }
  return { code: 'INTERNAL_ERROR', message: String(error) }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface ResolvedApiError {
  status: number
  error: ApiError
}

interface KnownErrorRule {
  pattern: RegExp
  status: number
  code: string
}

/**
 * Core 层仍有部分业务错误抛普通 Error。入口层只对明确的已知模式做状态码/错误码
 * 归类，其余未知异常保持 500 INTERNAL_ERROR。core 后续改为 AppError 后会自动优先命中。
 */
const KNOWN_ERROR_RULES: KnownErrorRule[] = [
  { pattern: /confirm=true|需要用户明确确认/, status: 400, code: 'CONFIRM_REQUIRED' },
  {
    pattern: /项目不存在|项目未导入|未注册为项目|找不到恢复目标项目|当前目录.*羽书项目/,
    status: 404,
    code: 'PROJECT_NOT_FOUND'
  },
  { pattern: /^项目路径不存在/, status: 400, code: 'VALIDATION_ERROR' },
  { pattern: /skill not found|技能不存在/i, status: 404, code: 'SKILL_NOT_FOUND' },
  { pattern: /备份不存在|备份清单缺失/, status: 404, code: 'BACKUP_NOT_FOUND' },
  { pattern: /备份归档不可用/, status: 409, code: 'BACKUP_UNAVAILABLE' },
  { pattern: /文件不存在/, status: 404, code: 'FILE_NOT_FOUND' },
  { pattern: /技能已存在|技能 ID 已存在/, status: 409, code: 'SKILL_EXISTS' },
  { pattern: /文件已存在/, status: 409, code: 'FILE_EXISTS' },
  { pattern: /导出目标已存在/, status: 409, code: 'EXPORT_TARGET_EXISTS' },
  {
    pattern:
      /备份归档|备份清单|备份文件|备份技能|备份集|Zip Bomb|备份条目|备份解压|备份缺少|恢复路径越界|无法为冲突技能|备份范围不正确|备份里没有技能|备份 manifest\.json 无法解析/,
    status: 409,
    code: 'BACKUP_INVALID'
  },
  {
    pattern:
      /^请求|^需要|^缺少|^无效|^非法|^参数|技能 ID 建议使用小写|名称和 description 不能为空|项目技能需要项目路径|项目备份需要 projectId|不要通过 files 写|附属文件|一次最多创建|files 里的每一项|该技能是只读的|路径超出技能目录|不允许写入符号链接|单文件技能|目标不是文件|二进制文件|不能在这里删除|技能保存后无法重新定位|无法确定项目技能所属项目|项目介绍格式不正确|介绍格式不正确|不能删除技能根目录|文件路径不合法|技能目录经过符号链接|技能目录不是真实目录|技能目录经过符号链接或 junction|技能 ID 已存在|文件已存在|项目路径不存在|恢复目标经过符号链接|恢复目标不是真实目录|恢复目标.*真实目录|经过符号链接或 junction|不能是符号链接|真实项目目录|恢复目标.*符号链接/,
    status: 400,
    code: 'VALIDATION_ERROR'
  },
  { pattern: /OpenCode 配置解析失败|配置解析失败/, status: 409, code: 'CONFIG_INVALID' },
  { pattern: /OpenCode executable not found|OpenCode command failed|无法从免费模型返回/, status: 502, code: 'OPENCODE_ERROR' }
]

export function resolveApiError(error: unknown): ResolvedApiError {
  if (error instanceof AppError) {
    const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500
    return { status, error: { code: error.code, message: error.message, details: error.details } }
  }
  if (error && typeof error === 'object') {
    const candidate = error as { code?: unknown; status?: unknown; message?: unknown; details?: unknown }
    if (
      typeof candidate.code === 'string' &&
      typeof candidate.status === 'number' &&
      Number.isInteger(candidate.status) &&
      candidate.status >= 400 &&
      candidate.status <= 599
    ) {
      return {
        status: candidate.status,
        error: {
          code: candidate.code,
          message: typeof candidate.message === 'string' ? candidate.message : candidate.code,
          details: candidate.details
        }
      }
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  for (const rule of KNOWN_ERROR_RULES) {
    if (rule.pattern.test(message)) {
      return { status: rule.status, error: { code: rule.code, message } }
    }
  }
  return { status: 500, error: { code: 'INTERNAL_ERROR', message } }
}
