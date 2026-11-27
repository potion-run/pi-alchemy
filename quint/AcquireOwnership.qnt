// An audit model of host acquisition's ownership transfer.
//
// `openAgent` in `src/AgentHost.ts` opens storage, opens the Harness, and then
// creates the root conversation. `acquireMemoized` wraps the whole effect in
// `Effect.acquireRelease(open, close)`, so the Harness's release is registered
// only when `open` returns. A failure after `Harness.open` but before `open`
// returns — most visibly a rejected `harness.root` or a throwing
// `conversationCreated` hook — therefore leaves an open Harness with no owner.
//
// `RELEASES_AT_OPEN` is the audit switch. `true` is the intended ownership:
// the release is registered as soon as the Harness exists, so a later failure
// closes it. `false` is the current behavior: the release waits for the whole
// open effect.
//
// Not covered: storage's own close after `Harness.open` fails, concurrent
// acquires (the host gate serializes them), and the platform restart that may
// eventually reap a leaked Harness.

module AcquireOwnership {
  const RELEASES_AT_OPEN: bool

  type HostState = {
    scopeLive: bool,
    acquirer: bool,
    // "none" | "acquirer" | "scope"
    owner: str,
    harnesses: int,
    opened: int,
    closed: int,
    rootCreated: bool,
    // One `Harness.open` per acquire, as `openAgent` has one.
    harnessOpened: bool,
    // "none" | "ok" | "failed"
    result: str,
    leaks: int,
    acquires: int,
  }

  var s: HostState

  action init: bool = all {
    s' = {
      scopeLive: false,
      acquirer: false,
      owner: "none",
      harnesses: 0,
      opened: 0,
      closed: 0,
      rootCreated: false,
      harnessOpened: false,
      result: "none",
      leaks: 0,
      acquires: 0,
    },
  }

  // The Durable Object constructor builds the host's scope.
  action buildScopeAction: bool = all {
    not(s.scopeLive),
    s.harnesses == 0,
    s' = { ...s, scopeLive: true },
  }

  // A caller acquires. A successful acquisition is reused, not reopened, so
  // this is disabled after one succeeds.
  action beginAcquireAction: bool = all {
    s.scopeLive,
    not(s.acquirer),
    s.result != "ok",
    s' = {
      ...s,
      acquirer: true,
      rootCreated: false,
      harnessOpened: false,
      result: "none",
      acquires: s.acquires + 1,
    },
  }

  // Harness.open succeeded. The intended code registers its release here;
  // the current code waits for the whole open effect to return.
  action openHarnessAction: bool = all {
    s.acquirer,
    not(s.harnessOpened),
    s' = {
      ...s,
      harnesses: s.harnesses + 1,
      opened: s.opened + 1,
      harnessOpened: true,
      owner: if (RELEASES_AT_OPEN) "scope" else "acquirer",
    },
  }

  // harness.root succeeded: the open effect returns and the scope owns it.
  action rootSucceedsAction: bool = all {
    s.acquirer,
    s.harnesses > 0,
    s.harnessOpened,
    not(s.rootCreated),
    s' = {
      ...s,
      acquirer: false,
      rootCreated: true,
      result: "ok",
      owner: "scope",
    },
  }

  // harness.root or a conversation-created hook failed. This is an ordinary
  // typed failure, not a process crash.
  action rootFailsAction: bool = all {
    s.acquirer,
    s.harnesses > 0,
    s.harnessOpened,
    not(s.rootCreated),
    s' = if (RELEASES_AT_OPEN)
      {
        ...s,
        acquirer: false,
        result: "failed",
        owner: "none",
        harnesses: s.harnesses - 1,
        closed: s.closed + 1,
        leaks: s.leaks,
      }
    else
      {
        ...s,
        acquirer: false,
        result: "failed",
        owner: "none",
        leaks: s.leaks + 1,
      },
  }

  // A second acquire after a successful one returns the same Harness.
  action reuseAction: bool = all {
    s.scopeLive,
    s.result == "ok",
    s.owner == "scope",
    s.harnesses == 1,
    s' = { ...s, acquires: s.acquires + 1 },
  }

  // Closing the host scope closes the Harness the scope owns. A Harness with
  // no owner is not reachable from the scope and survives.
  action closeScopeAction: bool = all {
    s.scopeLive,
    not(s.acquirer),
    s' = if (s.owner == "scope")
      {
        ...s,
        scopeLive: false,
        owner: "none",
        harnesses: 0,
        closed: s.closed + s.harnesses,
      }
    else
      {
        ...s,
        scopeLive: false,
        owner: "none",
      },
  }

  action step: bool = any {
    buildScopeAction,
    beginAcquireAction,
    openHarnessAction,
    rootSucceedsAction,
    rootFailsAction,
    reuseAction,
    closeScopeAction,
  }

  // Safety: every open Harness has an owner that can close it.
  val noUnownedHarness: bool = s.harnesses == 0 or s.owner != "none"

  // Safety: a failed acquisition leaves no Harness behind.
  val failedAcquireLeavesNothing: bool = s.result != "failed" or s.harnesses == 0

  // Safety: no acquisition leaks an ownerless Harness.
  val noAcquisitionLeak: bool = s.leaks == 0

  // Safety: a live scope owns the Harness it opened.
  val scopeOwnsItsHarness: bool =
    s.harnesses == 0 or s.owner == "scope" or s.owner == "acquirer"

  // Audit witnesses.
  val failedRootReached: bool = s.result == "failed"
  val leakReached: bool = s.leaks > 0
  val scopeClosedReached: bool = not(s.scopeLive) and s.opened > 0
  val reuseReached: bool = s.acquires > 1 and s.result == "ok"
}

// The current host: the release is registered only after the whole open returns.
module acquireCurrent {
  import AcquireOwnership(RELEASES_AT_OPEN = false).*
}

// The intended host: the release is registered when the Harness opens.
module acquireIntended {
  import AcquireOwnership(RELEASES_AT_OPEN = true).*
}
