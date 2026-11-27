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
