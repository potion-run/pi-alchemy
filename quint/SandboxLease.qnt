// An audit model of the conversation's sandbox lease in `src/E2B.ts` and
// `src/Daytona.ts`.
//
// The sandbox outlives the process: E2B pauses it when idle (and can kill it
// after the timeout), Daytona stops or archives it. The adapter memoizes the
// first successful open per conversation, so every later `env` call in the same
// process reuses that handle instead of asking the provider for the sandbox's
// current state. `docs/sandboxes.md` promises the opposite: "a paused or
// stopped sandbox is resumed on the next use". The first process to call `env`
// after a restart does re-check (the memo is empty); the next call in the same
// process does not.
//
// `RECHECKS` is the audit switch. `true` is the fixed lease (a use that finds
// the cached sandbox paused or gone re-opens it); `false` is the pre-fix
// behavior (the cached handle is used until it fails).
//
// Not covered: provider API details, the sandbox's files, command execution,
// and the cross-process create race. The model is about who owns the sandbox
// state a cached handle names.

module SandboxLease {
  const RECHECKS: bool
  // What the provider's list/get reports when the lease is re-opened.
  const FOUND: Set[str]

  type LeaseState = {
    // The provider's record for this conversation's sandbox.
    sandbox: str,
    // The adapter's memoized open promise: empty, opening, or a resolved handle.
    cache: str,
    // Callers waiting on the current open.
    waiting: int,
    // Calls that reached the sandbox and whether the handle could serve them.
    uses: int,
    lastUse: str,
    badUses: int,
    openFailures: int,
    opens: int,
    connects: int,
    creates: int,
    resumes: int,
    joiners: int,
    // The provider found the sandbox paused during an open.
    sawPaused: bool,
  }

  var s: LeaseState

  action init: bool = all {
    s' = {
      sandbox: "none",
      cache: "empty",
      waiting: 0,
      uses: 0,
      lastUse: "none",
      badUses: 0,
      openFailures: 0,
      opens: 0,
      connects: 0,
      creates: 0,
      resumes: 0,
      joiners: 0,
      sawPaused: false,
    },
  }

  // One `env(target)` call. A caller either uses a live cached handle, joins an
  // open already in flight, opens the lease, or (today) uses a stale handle.
  action envCallAction: bool = any {
    // No memo yet: the first caller starts the open.
    all {
      s.cache == "empty",
      s' = { ...s, cache: "opening", waiting: s.waiting + 1, opens: s.opens + 1 },
    },
    // A second caller joins the same open promise; it does not list or create.
    all {
      s.cache == "opening",
      s' = { ...s, waiting: s.waiting + 1, joiners: s.joiners + 1 },
    },
    // The cached handle is live.
    all {
      s.cache == "ready",
      s.sandbox == "running",
      s' = { ...s, uses: s.uses + 1, lastUse: "ok" },
    },
    // Intended: the cached sandbox is paused or gone, so this use drops the
    // stale handle and re-opens from the provider's current state.
    all {
      s.cache == "ready",
      s.sandbox != "running",
      RECHECKS,
      s' = { ...s, cache: "opening", waiting: s.waiting + 1, opens: s.opens + 1 },
    },
    // Current: the cached sandbox is paused or gone and the use still goes to
    // the stale handle, which fails with `SandboxNotRunning` or not-found.
    all {
      s.cache == "ready",
      s.sandbox != "running",
      not(RECHECKS),
      s' = {
        ...s,
        uses: s.uses + 1,
        lastUse: "not_running",
        badUses: s.badUses + 1,
      },
    },
  }

  // The provider answers the open: a missing sandbox is created, a paused one
  // is resumed with `connect`, and a running one is joined. Every waiting
  // caller uses the same sandbox.
  action openSucceedAction: bool = {
    nondet found = FOUND.oneOf()
    all {
      s.cache == "opening",
      s' = {
        ...s,
        cache: "ready",
        sandbox: "running",
        waiting: 0,
        uses: s.uses + s.waiting,
        lastUse: "ok",
        connects: if (found == "paused" or found == "running") s.connects + 1 else s.connects,
        creates: if (found == "none") s.creates + 1 else s.creates,
        resumes: if (found == "paused") s.resumes + 1 else s.resumes,
        sawPaused: s.sawPaused or found == "paused",
      },
    }
  }

  // The provider rejects the open. `memoizeOpen` drops the promise so the next
  // call retries; the waiting callers fail.
  action openFailAction: bool = all {
    s.cache == "opening",
    s' = {
      ...s,
      cache: "empty",
      waiting: 0,
      lastUse: "open_failed",
      openFailures: s.openFailures + 1,
    },
  }

  // E2B's `autoPause` or Daytona's autostop: the sandbox stops by itself while
  // its handle stays cached.
  action autoPauseAction: bool = all {
    s.sandbox == "running",
    s.cache == "ready",
    s.waiting == 0,
    s' = { ...s, sandbox: "paused" },
  }

  // The sandbox is gone; a later open must replace it, not resume it.
  action killAction: bool = all {
    s.sandbox != "none",
    s.sandbox != "killed",
    s.cache == "ready",
    s.waiting == 0,
    s' = { ...s, sandbox: "killed" },
  }

  action step: bool = any {
    envCallAction,
    openSucceedAction,
    openFailAction,
    autoPauseAction,
    killAction,
  }

  // Safety: a use never reaches a cached handle whose sandbox is not running.
  // A failure must be observed by the lease and repaired on the next use.
  val noUseOnStaleHandle: bool = s.badUses == 0

  // Safety: a resolved handle names a sandbox the provider still has.
  val readyNamesASandbox: bool = s.cache != "ready" or s.sandbox != "none"

  // Safety: every waiting caller is served by the one open.
  val noCallerLost: bool = s.waiting == 0 or s.cache == "opening"

  // Audit witnesses.
  val pausedReached: bool = s.sawPaused
  val staleUseReached: bool = s.badUses > 0
  val resumedAfterPause: bool = s.resumes > 0
  val reopenedAfterSuspend: bool = s.sawPaused and s.opens > 1
  val openFailureRetried: bool = s.openFailures > 0 and s.opens > s.openFailures
  val callersJoined: bool = s.joiners > 0
  val sandboxUsed: bool = s.uses > 0
}

// The pre-fix adapters: the cached handle is used until it fails.
module leaseCurrent {
  import SandboxLease(RECHECKS = false, FOUND = Set("none", "running", "paused")).*
}

// The intended lease: a paused or gone sandbox is re-opened before use.
module leaseIntended {
  import SandboxLease(RECHECKS = true, FOUND = Set("none", "running", "paused")).*
}
