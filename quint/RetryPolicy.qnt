// An audit model of `isTransientAgentFailure` in `src/AgentApi.ts`.
//
// The policy says a transport failure retries, while a typed `AgentApiError`
// and a middleware denial are decided. It treats every HTTP `StatusCodeError`
// as decided too. But the transport this package publishes does not keep that
// distinction:
//
//   - `agentApiForward` answers a platform transport failure with a 502;
//   - `AgentApi.serve`/`agentRemoteOfRpc` wrap a lost object reply as an
//     `AgentApiError` with reason `AgentApiDefect`;
//   - `agentRemoteOfClient` does the same for a Worker-side client.
//
// A browser reading through the Worker therefore sees a 502 or an
// `AgentApiDefect` after an object restart, and `isTransientAgentFailure`
// settles the read instead of redialing. The message on that failure even says
// "retry the call", while `AgentFailure` classifies it `Rejected` (decided).
//
// `RETRIES_GATEWAY` is the audit switch. `true` treats 502/503/504 as
// transient while 4xx decisions stay settled. `false` is the current policy:
// every `StatusCodeError`, gateway included, settles.
//
// Not covered: the backoff schedule, a retry that is interrupted, and whether a
// server defect (`AgentApiDefect` from a handler bug) should retry at all. The
// defect channel is modelled separately so a fix can distinguish it.

module RetryPolicy {
  const RETRIES_GATEWAY: bool

  type ReadState = {
    // "idle" | "subscribed" | "retrying" | "failed" | "closed"
    phase: str,
    transportRetries: int,
    gatewayRetries: int,
    transportTerminal: int,
    gatewayTerminal: int,
    defectTerminal: int,
    failures: int,
    lastKind: str,
  }

  var s: ReadState

  action init: bool = all {
    s' = {
      phase: "idle",
      transportRetries: 0,
      gatewayRetries: 0,
      transportTerminal: 0,
      gatewayTerminal: 0,
      defectTerminal: 0,
      failures: 0,
      lastKind: "none",
    },
  }

  action subscribeAction: bool = any {
    all {
      s.phase == "idle",
      s' = { ...s, phase: "subscribed" },
    },
    all {
      s.phase == "retrying",
      s' = { ...s, phase: "subscribed" },
    },
  }

  // A dropped transport: always transient.
  action transportFailureAction: bool = all {
    s.phase == "subscribed",
    s' = {
      ...s,
      phase: "retrying",
      transportRetries: s.transportRetries + 1,
      failures: s.failures + 1,
      lastKind: "transport",
    },
  }

  // A 502/503/504 from `agentApiForward`: the object or gateway was
  // unavailable, not a decision about the request.
  action gatewayFailureAction: bool = all {
    s.phase == "subscribed",
    s' = if (RETRIES_GATEWAY)
      {
        ...s,
        phase: "retrying",
        gatewayRetries: s.gatewayRetries + 1,
        failures: s.failures + 1,
        lastKind: "gateway",
      }
    else
      {
        ...s,
        phase: "failed",
        gatewayTerminal: s.gatewayTerminal + 1,
        failures: s.failures + 1,
        lastKind: "gateway",
      },
  }

  // A 401/403 or a middleware denial: the same credentials ask the same
  // question and get the same answer.
  action denialAction: bool = all {
    s.phase == "subscribed",
    s' = {
      ...s,
      phase: "failed",
      failures: s.failures + 1,
      lastKind: "denial",
    },
  }

  // An `AgentApiDefect` from a handler bug: a server defect, not a transport
  // drop. It settles in both policies; the fix is to stop manufacturing it
  // from a remote transport failure, not to retry every defect.
  action defectAction: bool = all {
    s.phase == "subscribed",
    s' = {
      ...s,
      phase: "failed",
      defectTerminal: s.defectTerminal + 1,
      failures: s.failures + 1,
      lastKind: "defect",
    },
  }

  action closeAction: bool = all {
    s.phase != "closed",
    s' = { ...s, phase: "closed" },
  }

  action step: bool = any {
    subscribeAction,
    transportFailureAction,
    gatewayFailureAction,
    denialAction,
    defectAction,
    closeAction,
  }

  // Safety: an unavailable gateway is retried, not reported as a decision.
  val gatewayIsTransient: bool = s.gatewayTerminal == 0

  // Safety: a transport drop never settles the read.
  val transportIsTransient: bool = s.transportTerminal == 0

  // Audit witnesses.
  val transportRetried: bool = s.transportRetries > 0
  val gatewayRetried: bool = s.gatewayRetries > 0
  val gatewaySettled: bool = s.gatewayTerminal > 0
  val defectSettled: bool = s.defectTerminal > 0
  val denialSettled: bool = s.lastKind == "denial"
}

// The current policy: every `StatusCodeError` is decided.
module retryCurrent {
  import RetryPolicy(RETRIES_GATEWAY = false).*
}

// The intended policy: gateway statuses retry; decisions still settle.
module retryIntended {
  import RetryPolicy(RETRIES_GATEWAY = true).*
}
