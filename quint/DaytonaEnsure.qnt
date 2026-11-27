// An audit model of `ensureSandbox` in `src/Daytona.ts`.
//
// A conversation's sandbox outlives the process. `ensureSandbox` gets the
// sandbox by name, waits for a transition to settle, replaces a destroyed or
// unrecoverably failed sandbox, recovers a recoverable one, and starts a
// stopped, archived, or paused one. The two transitions the model checks are:
//
//   - `sandboxes.create` can return a handle in `starting`;
//   - Daytona's `delete` reports a missing sandbox as an error (the adapter's
//     own `kill` comment relies on this).
//
// Current `ensureSandbox` returns a created handle without `waitUntilStarted`,
// and `replaceSandbox` deletes before creating without tolerating a missing
// delete. An ensure can therefore hand back a sandbox that is not running, or
// get stuck forever on a sandbox that was already destroyed.
//
// `WAITS_AFTER_CREATE` and `TOLERATES_MISSING_DELETE` are the audit switches.
// `true` is the intended behavior; `false` is the current adapter.
//
// Not covered: the polling schedule, provider API details, and the
// cross-process create race.

module DaytonaEnsure {
  const WAITS_AFTER_CREATE: bool
  const TOLERATES_MISSING_DELETE: bool

  val CREATED: Set[str] = Set("starting", "started")
  val TRANSITIONS: Set[str] = Set("starting", "stopping", "archiving", "pausing", "destroying")
  val DELETE_RESULTS: Set[str] = Set("ok", "not_found")

  type EnsureState = {
    // "absent" | "starting" | "started" | "stopping" | "stopped" |
    // "archiving" | "archived" | "pausing" | "paused" |
    // "destroying" | "destroyed" | "failedRecoverable" | "failed"
    sandbox: str,
    // "empty" | "opening" | "ready"
    cache: str,
    calls: int,
    creates: int,
    deletes: int,
    starts: int,
    recovers: int,
    waits: int,
    failures: int,
    returnedNotStarted: bool,
    // "none" | "readyStarted" | "readyNotStarted"
    lastUse: str,
    stuck: bool,
  }

  var s: EnsureState

  action init: bool = all {
    s' = {
      sandbox: "absent",
      cache: "empty",
      calls: 0,
      creates: 0,
      deletes: 0,
      starts: 0,
      recovers: 0,
      waits: 0,
      failures: 0,
      returnedNotStarted: false,
      lastUse: "none",
      stuck: false,
    },
  }

  // A use revalidates the lease: the adapter opens or refreshes.
  action useAction: bool = all {
    s.cache != "opening",
    s' = { ...s, cache: "opening", calls: s.calls + 1, lastUse: "none" },
  }

  // The first open finds no sandbox and creates one. `create` may answer with
  // `starting`; only the intended adapter waits for it.
  action createAction: bool = all {
    s.cache == "opening",
    s.sandbox == "absent",
    nondet created = CREATED.oneOf()
    s' = if (created == "starting" and WAITS_AFTER_CREATE)
      {
        ...s,
        sandbox: "started",
        cache: "ready",
        creates: s.creates + 1,
        waits: s.waits + 1,
        lastUse: "readyStarted",
      }
    else
      {
        ...s,
        sandbox: created,
        cache: "ready",
        creates: s.creates + 1,
        returnedNotStarted: s.returnedNotStarted or created != "started",
        lastUse: if (created == "started") "readyStarted" else "readyNotStarted",
      },
  }

  // A sandbox mid-transition: `ensureSandbox` waits for it to settle.
  action settleAction: bool = all {
    s.cache == "opening",
    TRANSITIONS.contains(s.sandbox),
    s' = {
      ...s,
      sandbox: if (s.sandbox == "starting")
        "started"
      else if (s.sandbox == "stopping")
        "stopped"
      else if (s.sandbox == "archiving")
        "archived"
      else if (s.sandbox == "pausing")
        "paused"
      else
        "destroyed",
      waits: s.waits + 1,
    },
  }

  // A destroyed sandbox has no record to delete in some provider responses;
  // the adapter must tolerate that and create a replacement.
  action replaceGoneAction: bool = all {
    s.cache == "opening",
    s.sandbox == "destroyed" or s.sandbox == "destroying",
    nondet deleted = DELETE_RESULTS.oneOf()
    s' = if (deleted == "not_found" and not(TOLERATES_MISSING_DELETE))
      {
        ...s,
        cache: "empty",
        deletes: s.deletes + 1,
        failures: s.failures + 1,
        stuck: true,
      }
    else
      {
        ...s,
        sandbox: if (WAITS_AFTER_CREATE) "started" else "starting",
        cache: "ready",
        deletes: s.deletes + 1,
        creates: s.creates + 1,
        waits: if (WAITS_AFTER_CREATE) s.waits + 1 else s.waits,
        returnedNotStarted: s.returnedNotStarted or not(WAITS_AFTER_CREATE),
        lastUse: if (WAITS_AFTER_CREATE) "readyStarted" else "readyNotStarted",
      },
  }

  // A failed sandbox Daytona does not report recoverable is replaced.
  action replaceFailedAction: bool = all {
    s.cache == "opening",
    s.sandbox == "failed",
    nondet deleted = DELETE_RESULTS.oneOf()
    s' = if (deleted == "not_found" and not(TOLERATES_MISSING_DELETE))
      {
        ...s,
        cache: "empty",
        deletes: s.deletes + 1,
        failures: s.failures + 1,
        stuck: true,
      }
    else
      {
        ...s,
        sandbox: if (WAITS_AFTER_CREATE) "started" else "starting",
        cache: "ready",
        deletes: s.deletes + 1,
        creates: s.creates + 1,
        waits: if (WAITS_AFTER_CREATE) s.waits + 1 else s.waits,
        returnedNotStarted: s.returnedNotStarted or not(WAITS_AFTER_CREATE),
        lastUse: if (WAITS_AFTER_CREATE) "readyStarted" else "readyNotStarted",
      },
  }

  action recoverAction: bool = all {
    s.cache == "opening",
    s.sandbox == "failedRecoverable",
    s' = {
      ...s,
      sandbox: "started",
      cache: "ready",
      recovers: s.recovers + 1,
      waits: s.waits + 1,
      lastUse: "readyStarted",
    },
  }

  action startStoppedAction: bool = all {
    s.cache == "opening",
    s.sandbox == "stopped" or s.sandbox == "archived" or s.sandbox == "paused",
    s' = {
      ...s,
      sandbox: "started",
      cache: "ready",
      starts: s.starts + 1,
      waits: s.waits + 1,
      lastUse: "readyStarted",
    },
  }

  action alreadyStartedAction: bool = all {
    s.cache == "opening",
    s.sandbox == "started",
    s' = { ...s, cache: "ready", lastUse: "readyStarted" },
  }

  // Daytona auto-stops, archives, or destroys the sandbox between uses.
  action autoStopAction: bool = all {
    s.cache == "ready",
    s.sandbox == "started",
    nondet destination = Set("stopping", "stopped", "archiving", "archived", "pausing", "paused").oneOf()
    s' = { ...s, sandbox: destination },
  }

  action destroyAction: bool = all {
    s.cache == "ready",
    s.sandbox == "started" or s.sandbox == "stopped" or s.sandbox == "archived",
    nondet destination = Set("destroying", "destroyed", "failed", "failedRecoverable").oneOf()
    s' = { ...s, sandbox: destination },
  }

  action step: bool = any {
    useAction,
    createAction,
    settleAction,
    replaceGoneAction,
    replaceFailedAction,
    recoverAction,
    startStoppedAction,
    alreadyStartedAction,
    autoStopAction,
    destroyAction,
  }

  // Safety: a use that returned a lease returned a running sandbox.
  val returnedUseWasStarted: bool = s.lastUse != "readyNotStarted"

  // Safety: an ensure never gets stuck on a sandbox it must replace.
  val noStuck: bool = not(s.stuck)

  // Safety: a created or replaced sandbox is waited for before use.
  val createdIsRunning: bool = not(s.returnedNotStarted)

  // Audit witnesses.
  val createdStartingReached: bool = s.creates > 0 and s.sandbox == "starting"
  val destroyReached: bool = s.sandbox == "destroyed" or s.sandbox == "destroying"
  val deleteFailureReached: bool = s.failures > 0
  val stuckReached: bool = s.stuck
  val recoveredReached: bool = s.recovers > 0
  val startedReached: bool = s.starts > 0
}

// The current adapter: create returns, and delete must succeed.
module daytonaCurrent {
  import DaytonaEnsure(WAITS_AFTER_CREATE = false, TOLERATES_MISSING_DELETE = false).*
}

// The intended adapter: wait after create, and tolerate a missing delete.
module daytonaIntended {
  import DaytonaEnsure(WAITS_AFTER_CREATE = true, TOLERATES_MISSING_DELETE = true).*
}
