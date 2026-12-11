// Its own module so forge.ts and gitlab-mr.ts can both use it without a circular value import.

/**
 * A failed read. `reason` is skulk's own classification (HTTP status, timeout, exit code, …) and is
 * the only part that goes into events and wakes; `message` may quote the forge's output, which a
 * remote server controls, so it is kept for logs and `last_error` only.
 */
export class MrError extends Error {
  constructor(
    readonly reason: string,
    message: string = reason,
  ) {
    super(message)
  }
}

export const reasonOf = (error: unknown) => (error instanceof MrError ? error.reason : "internal error")
