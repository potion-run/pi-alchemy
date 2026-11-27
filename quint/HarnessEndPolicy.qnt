// An audit model of the failed-Harness policy in `src/AgentObject.ts`.
//
// `agentObject` watches `harness.closed`. With no `onHarnessClosed`, a failed
// end aborts the instance when the platform can reset it and logs when it
// cannot. A custom `onHarnessClosed` replaces that default: it runs for every
// end, including a normal `closed` end, and the core does not check it
// completed. The handler runs inside `Effect.suspend` and the whole watcher is
// under `Effect.ignoreCause`, so a handler that throws leaves the failed
// Harness with neither a reset nor a log.
//
// `FALLS_BACK_ON_HANDLER_THROW` is the audit switch. `true` treats a throwing
// custom handler as a defect and applies the default recovery. `false` is the
// current behavior: the throw is swallowed in the watcher.
//
// The handler runs for both `closed` and `failed`; `customOnClosed` is the
// witness that the normal end reaches it. The docs now say the same. A throw
// on either end falls back to the default policy.

module HarnessEndPolicy {
  const FALLS_BACK_ON_HANDLER_THROW: bool
  const ABORT_AVAILABLE: bool

  val MODES: Set[str] = Set("default", "custom", "customThrows")
  val ENDS: Set[str] = Set("closed", "failed")

  type PolicyState = {
    // "none" | "default" | "custom" | "customThrows"
    mode: str,
    // "none" | "closed" | "failed"
    end: str,
    // "none" | "abort" | "log" | "customDone"
    acted: str,
    handlerFailed: bool,
    customOnClosed: bool,
    failedWithoutAction: bool,
    started: bool,
  }

  var s: PolicyState

  action init: bool = all {
    s' = {
      mode: "none",
      end: "none",
      acted: "none",
      handlerFailed: false,
      customOnClosed: false,
      failedWithoutAction: false,
      started: false,
    },
  }

  action startAction: bool = all {
    not(s.started),
    s' = { ...s, started: true },
  }

  action chooseModeAction(mode: str): bool = all {
    MODES.contains(mode),
    s.end == "none",
    s' = { ...s, mode: mode },
  }

  // The Harness ends normally. The default policy does nothing; a custom
  // handler is called for this end too, even though the interface says the
  // handler is for a failed end.
  action endClosedAction: bool = all {
    s.started,
    s.mode != "none",
    s.end == "none",
    s' = if (s.mode == "custom")
      {
        ...s,
        end: "closed",
        acted: "customDone",
        customOnClosed: true,
      }
    else if (s.mode == "customThrows")
      {
        ...s,
        end: "closed",
        handlerFailed: true,
      }
    else
      {
        ...s,
        end: "closed",
      },
  }

  // The Harness ends failed. The default aborts (or logs when the platform has
  // no reset); a custom handler replaces it; a throwing custom handler is
  // either swallowed (current) or falls back to the default (intended).
  action endFailedAction: bool = all {
    s.started,
    s.mode != "none",
    s.end == "none",
    s' = if (s.mode == "custom")
      {
        ...s,
        end: "failed",
        acted: "customDone",
      }
    else if (s.mode == "customThrows")
      (if (FALLS_BACK_ON_HANDLER_THROW)
        {
          ...s,
          end: "failed",
          handlerFailed: true,
          acted: if (ABORT_AVAILABLE) "abort" else "log",
        }
      else
        {
          ...s,
          end: "failed",
          handlerFailed: true,
          failedWithoutAction: true,
        })
    else
      {
        ...s,
        end: "failed",
        acted: if (ABORT_AVAILABLE) "abort" else "log",
      },
  }

  action step: bool = any {
    startAction,
    nondet mode = MODES.oneOf()
    all { chooseModeAction(mode) },
    endClosedAction,
    endFailedAction,
  }

  // Safety: a failed Harness always reaches a recovery action (a reset, a log,
  // or a custom handler that completed).
  val failedEndHasAction: bool = s.end != "failed" or s.acted != "none"

  // Safety: a normal end never triggers the default reset.
  val normalEndDoesNotReset: bool =
    s.end != "closed" or s.mode != "default" or s.acted != "abort"

  // Safety: no end leaves an action it chose half-done.
  val noHandlerFailureLeftUnowned: bool = not(s.failedWithoutAction)

  // Audit witnesses.
  val failedReached: bool = s.end == "failed"
  val customOnClosedReached: bool = s.customOnClosed
  val handlerThrowReached: bool = s.handlerFailed
  val defaultAbortReached: bool = s.acted == "abort"
  val defaultLogReached: bool = s.acted == "log"
}

// A Cloudflare-shaped host with a custom handler that throws.
module policyCurrent {
  import HarnessEndPolicy(FALLS_BACK_ON_HANDLER_THROW = false, ABORT_AVAILABLE = true).*
}

// The same host, falling back to the default recovery when the handler throws.
module policyIntended {
  import HarnessEndPolicy(FALLS_BACK_ON_HANDLER_THROW = true, ABORT_AVAILABLE = true).*
}

// A Rivet-shaped host: no reset, so the fallback logs.
module policyNoAbortCurrent {
  import HarnessEndPolicy(FALLS_BACK_ON_HANDLER_THROW = false, ABORT_AVAILABLE = false).*
}
