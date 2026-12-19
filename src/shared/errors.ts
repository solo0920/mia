import type { AppError, FieldError, Result } from './types'

export function ok<T>(data: T): Result<T> {
  return { ok: true, data }
}

export function fail(code: string, message: string, details?: string): Result<never> {
  return { ok: false, error: { code, message, ...(details !== undefined ? { details } : {}) } }
}

export function validationFail(errors: FieldError[]): Result<never> {
  const message = errors.map((e) => e.message).join('；') || '輸入資料無效'
  return fail('VALIDATION_ERROR', message, JSON.stringify(errors))
}

/** Read structured field errors back from an AppError produced by validationFail. */
export function fieldErrorsFromError(error: AppError | null | undefined): FieldError[] {
  if (!error?.details) return []
  try {
    const parsed: unknown = JSON.parse(error.details)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (entry): entry is FieldError =>
        typeof entry === 'object' &&
        entry !== null &&
        typeof (entry as FieldError).field === 'string' &&
        typeof (entry as FieldError).message === 'string'
    )
  } catch {
    return []
  }
}

export interface CodedError extends Error {
  code?: string
}

/** Convert any thrown value into a serialisable AppError. */
export function toAppError(err: unknown, fallbackCode = 'INTERNAL_ERROR'): AppError {
  if (err && typeof err === 'object') {
    const coded = err as CodedError & { details?: string }
    const message = typeof coded.message === 'string' && coded.message !== '' ? coded.message : '發生未預期的錯誤'
    const code = typeof coded.code === 'string' && coded.code !== '' ? coded.code : fallbackCode
    return {
      code,
      message,
      ...(typeof coded.details === 'string' && coded.details !== '' ? { details: coded.details } : {})
    }
  }
  if (typeof err === 'string' && err !== '') return { code: fallbackCode, message: err }
  return { code: fallbackCode, message: '發生未預期的錯誤' }
}

export function errorMessage(err: unknown): string {
  return toAppError(err).message
}
