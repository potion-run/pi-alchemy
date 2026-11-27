// An audit model of the live-read retry policy in `src/AgentChat.ts` and
// `src/AgentApi.ts` (`resumableConversation`).
//
// A live read subscribes, receives frames, and can fail in two different ways:
//
//   - the transport drops, or a watch fails in a way the server recovers from;
//     re-subscribing is the correct response.
//   - the Api refuses the read (a decided `AgentApiError` or the group's
//     middleware denial, such as an expired session). Re-subscribing with the
//     same credentials can only be refused again.
//
// A Worker that cannot reach its object reports `AgentApiUnavailable`; that is
// a lost reply, not a refusal, so it belongs with the transient failures.
//
// `makeAgentChat` applies `Stream.retry` *before* `failStream`, and
// `resumableConversation` applies its own `Stream.retry` to every
// `AgentClientFailure`; the default schedule is exponential and unbounded.
// A denial therefore retries forever, the atom never settles to a typed
// failure, and the app can never show the refusal.
//
// `RETRIES_DENIALS` is the audit switch: `false` is the fixed policy
// (transient failures retry, denials settle), `true` is the pre-fix behavior.
//
// Not covered: the exact retry schedule, jitter, and the WebSocket protocol's
// own `retryTransientErrors` (which already distinguishes transient failures).

module LiveRead {
  const RETRIES_DENIALS: bool

  type ReadState = {
    // idle -> subscribed -> retrying -> subscribed; failed is terminal.
    phase: str,
    attempts: int,
    transientRetries: int,
    unavailableRetries: int,
    denialRetries: int,
    frames: int,
    denials: int,
    // The last failure a caller would see if the retry schedule settled.
    lastFailure: str,
  }

  var s: ReadState

  action init: bool = all {
    s' = {
      phase: "idle",
      attempts: 0,
      transientRetries: 0,
      unavailableRetries: 0,
      denialRetries: 0,
      frames: 0,
      denials: 0,
      lastFailure: "none",
    },
  }

  // The first subscribe, or a retry re-subscribing after a transient failure.
  action subscribeAction: bool = any {
    all {
      s.phase == "idle",
      s' = { ...s, phase: "subscribed", attempts: s.attempts + 1 },
    },
    all {
      s.phase == "retrying",
      s' = { ...s, phase: "subscribed", attempts: s.attempts + 1 },
    },
  }

  // A frame arrived; the read is healthy.
  action frameAction: bool = all {
    s.phase == "subscribed",
    s' = { ...s, frames: s.frames + 1, lastFailure: "none" },
  }

  // A transport drop or a recovered watch failure: retry with the same client.
  action transientFailureAction: bool = all {
    s.phase == "subscribed",
    s' = {
      ...s,
      phase: "retrying",
      transientRetries: s.transientRetries + 1,
      lastFailure: "transient",
    },
  }

  // A Worker-side unavailable failure: the object or gateway is gone, so the
  // read redials just as it does for a dropped transport.
  action unavailableAction: bool = all {
    s.phase == "subscribed",
    s' = {
      ...s,
      phase: "retrying",
      unavailableRetries: s.unavailableRetries + 1,
      lastFailure: "unavailable",
    },
  }

  // A decided denial (a typed AgentApiError or middleware): retrying cannot
  // change it.
  action denialAction: bool = all {
    s.phase == "subscribed",
    s' = if (RETRIES_DENIALS)
      {
        ...s,
        phase: "retrying",
        denialRetries: s.denialRetries + 1,
        denials: s.denials + 1,
        lastFailure: "denial",
      }
    else
      {
        ...s,
        phase: "failed",
        denials: s.denials + 1,
        lastFailure: "denial",
      },
  }

  action stopAction: bool = all {
    s.phase != "failed",
    s.phase != "closed",
    s' = { ...s, phase: "closed" },
  }

  action step: bool = any {
    subscribeAction,
    frameAction,
    transientFailureAction,
    unavailableAction,
    denialAction,
    stopAction,
  }

  // Safety: a denial is never retried. The client's credentials did not change,
  // so a re-subscribe is the same request with the same refusal.
  val denialDoesNotRetry: bool = s.denialRetries == 0

  // Safety: once denied, the read settles instead of staying in retry.
  val denialSettles: bool = s.denials == 0 or s.phase == "failed" or s.phase == "closed"

  // Audit witnesses.
  val transientRetried: bool = s.transientRetries > 0
  val unavailableRetried: bool = s.unavailableRetries > 0
  val denialReached: bool = s.denials > 0
  val denialRetried: bool = s.denialRetries > 0
  val frameSeen: bool = s.frames > 0
}

// The pre-fix client: every failure went through the same unbounded retry.
module readCurrent {
  import LiveRead(RETRIES_DENIALS = true).*
}

// The intended client: transport and unavailable failures retry; a decided
// denial settles the read.
module readIntended {
  import LiveRead(RETRIES_DENIALS = false).*
}
