/**
 * An expected failure of one CLI lifecycle operation.
 *
 * The Settings HTTP layer maps `status`/`code` onto a JSON error response; the
 * client shows a localized message and never sees a stack trace or raw output.
 */
export class CliOperationError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message?: string) {
    super(message ?? code)
    this.status = status
    this.code = code
  }
}
