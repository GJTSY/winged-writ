import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { DirectoryInspection } from '../shared/types.js'
import { AppError } from './errors.js'
import { isCanonicalDirectory } from './path-identity.js'
import { APP_DATA_DIR, isSubPath, resolveUserPath } from './paths.js'

const CONTROL_CHARS = /[\u0000-\u001f]/
const INVALID_FOLDER_CHARS = /[<>:"/\\|?*\u0000-\u001f]/
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

function baseInspection(input: string): DirectoryInspection {
  return {
    input,
    exists: false,
    isDirectory: false,
    writable: false,
    ok: false
  }
}

function expandHome(value: string): string {
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) return resolveUserPath(value)
  return value
}

/**
 * 只读检查一个目录是否可作为父目录/项目根目录。
 * 只接受绝对路径（支持以 ~ 开头）；不会创建目录。
 */
export async function inspectDirectory(
  input: string,
  options: { canonical?: boolean } = {}
): Promise<DirectoryInspection> {
  const raw = String(input ?? '').trim()
  const base = baseInspection(raw)
  if (!raw) return { ...base, code: 'EMPTY', message: '路径为空' }

  const expanded = expandHome(raw)
  if (!path.isAbsolute(expanded)) {
    return { ...base, code: 'NOT_ABSOLUTE', message: '请使用绝对路径（支持 ~ 开头的路径）' }
  }
  const resolved = path.resolve(expanded)
  const withPath: DirectoryInspection = { ...base, path: resolved }

  try {
    const stat = await fs.stat(resolved)
    if (!stat.isDirectory()) {
      return { ...withPath, exists: true, code: 'NOT_DIRECTORY', message: '该路径不是文件夹' }
    }
    withPath.exists = true
    withPath.isDirectory = true
    if (options.canonical && !(await isCanonicalDirectory(resolved))) {
      return {
        ...withPath,
        code: 'NOT_CANONICAL',
        message: '该目录路径经过符号链接或 junction，请选择真实路径'
      }
    }
    try {
      await fs.access(resolved, fs.constants.W_OK)
      withPath.writable = true
    } catch {
      return { ...withPath, code: 'NOT_WRITABLE', message: '没有写入权限' }
    }
    withPath.ok = true
    return withPath
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ...withPath, code: 'NOT_FOUND', message: '目录不存在' }
    }
    return {
      ...withPath,
      code: 'ERROR',
      message: error instanceof Error ? error.message : String(error)
    }
  }
}

/** 项目显示名：允许中文、空格与常见标点，不允许控制字符。 */
export function validateProjectDisplayName(raw: string): string {
  const value = String(raw ?? '').trim()
  if (!value) throw new AppError('PROJECT_NAME_INVALID', '项目名称不能为空', 400)
  if (value.length > 100) throw new AppError('PROJECT_NAME_INVALID', '项目名称不能超过 100 个字符', 400)
  if (CONTROL_CHARS.test(value)) {
    throw new AppError('PROJECT_NAME_INVALID', '项目名称不能包含控制字符', 400)
  }
  return value
}

/** 项目文件夹名：同时用于新建项目目录名。 */
export function validateProjectFolderName(raw: string): string {
  const value = String(raw ?? '').trim()
  if (!value) throw new AppError('PROJECT_NAME_INVALID', '项目名称不能为空', 400)
  if (value.length > 80) throw new AppError('PROJECT_NAME_INVALID', '项目文件夹名不能超过 80 个字符', 400)
  if (INVALID_FOLDER_CHARS.test(value)) {
    throw new AppError('PROJECT_NAME_INVALID', '项目名称不能包含 < > : " / \\ | ? * 等字符', 400)
  }
  if (value === '.' || value === '..' || /[. ]$/.test(value)) {
    throw new AppError('PROJECT_NAME_INVALID', '项目文件夹名不能以点或空格结尾，也不能是 . 或 ..', 400)
  }
  if (WINDOWS_RESERVED_NAME.test(value)) {
    throw new AppError('PROJECT_NAME_INVALID', '项目文件夹名不能使用 Windows 保留名称（如 CON、NUL、COM1）', 400)
  }
  return value
}

export function isRestrictedDefaultRoot(target: string): boolean {
  const resolved = path.resolve(target)
  if (resolved === path.parse(resolved).root) return true
  if (isSubPath(APP_DATA_DIR, resolved)) return true
  const home = path.resolve(os.homedir())
  return process.platform === 'win32'
    ? resolved.toLowerCase() === home.toLowerCase()
    : resolved === home
}

/** 校验并规范化默认项目根目录；空串表示“已清空/未设置”。 */
export async function normalizeDefaultProjectRoot(input: string): Promise<string> {
  const value = String(input ?? '').trim()
  if (!value) return ''
  const info = await inspectDirectory(value, { canonical: true })
  if (!info.ok || !info.path) {
    throw new AppError(
      'INVALID_DEFAULT_PROJECT_ROOT',
      `默认项目根目录不可用：${info.message ?? '路径无效'}`,
      400,
      info
    )
  }
  if (isRestrictedDefaultRoot(info.path)) {
    throw new AppError(
      'INVALID_DEFAULT_PROJECT_ROOT',
      '默认项目根目录不能是磁盘根目录、用户主目录或羽书数据目录',
      400,
      info
    )
  }
  return info.path
}
