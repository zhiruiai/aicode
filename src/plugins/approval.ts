import { addAbortListener } from 'node:events'

export class ApprovalDenied extends Error {}

export type Approval<T> = (request: T, signal: AbortSignal) => Promise<boolean>

/** Reject on cancellation even when a terminal or SDK confirmation never resolves. */
export async function confirm<T>(
  approve: Approval<T>,
  request: T,
  signal: AbortSignal,
  denied: string,
) {
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers<never>()
  using _listener = addAbortListener(signal, () => cancelled.reject(signal.reason))
  const accepted = await Promise.race([
    cancelled.promise,
    Promise.resolve().then(() => approve(request, signal)),
  ])
  signal.throwIfAborted()
  if (accepted !== true) throw new ApprovalDenied(denied)
}
