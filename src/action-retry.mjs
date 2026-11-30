import { ELEMENT_NOT_ACTIONABLE } from "./page-context.mjs";

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// The error of work that was told to stop: a cancelled call, a client that
// went away, a tab that ran out of time.
export function stoppedError(signal) {
  return new Error(`stopped: ${signal?.reason?.message ?? "aborted"}`);
}

export const DEFAULT_ACTION_TIMEOUT_MS = 2000;

export const ACTION_RETRY_MS = 100;

// Retries an action while its element is missing or not yet usable, so a
// batch survives a late banner or a control that is enabled a moment later.
// Invalid selectors and other errors fail at once. Retried errors come from
// checks made before any input is sent, so a retry never repeats an action.
// hooks.onBlocked runs each time the action is found blocked; run_steps
// handlers use it to clear what is in the way. When it reports that it acted
// just as the time ran out, the action gets one more try. hooks.beforeRetry
// runs right before each later try, after the wait, and stops the action by
// throwing: a handler's own action uses it to check that its item is still
// the one it saw. hooks.signal stops the action before its next try.
export async function retryUntilActionable(action, timeoutMs, hooks) {
  const onBlocked = hooks?.onBlocked;
  const limit = timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
  const startedAt = Date.now();
  let retried = false;
  let graced = false;
  let hookMs = 0;
  while (true) {
    if (hooks?.signal?.aborted) {
      throw stoppedError(hooks.signal);
    }
    let result;
    let error = null;
    try {
      result = await action();
    } catch (caught) {
      if (caught?.code !== ELEMENT_NOT_ACTIONABLE) {
        throw caught;
      }
      error = caught;
    }

    const missing = !error && result?.found === false && !result.error;
    const blocked = Boolean(error) || missing;
    let acted = false;
    if (blocked && onBlocked) {
      // What the hook does is not time the action spent waiting.
      const hookStartedAt = Date.now();
      acted = await onBlocked();
      hookMs += Date.now() - hookStartedAt;
    }
    const waitedMs = Date.now() - startedAt - hookMs;
    const grace = acted && !graced && waitedMs >= limit;
    graced ||= grace;
    const done = !blocked || (waitedMs >= limit && !grace);
    if (done) {
      if (error) {
        if (retried) {
          error.message += ` (still failing after ${waitedMs}ms)`;
        }
        throw error;
      }
      return retried && result && typeof result === "object"
        ? { ...result, waitedMs }
        : result;
    }
    retried = true;
    await sleep(Math.max(0, Math.min(ACTION_RETRY_MS, limit - waitedMs)));
    if (hooks?.beforeRetry) {
      const hookStartedAt = Date.now();
      await hooks.beforeRetry();
      hookMs += Date.now() - hookStartedAt;
    }
  }
}
