// An audit model of who owns the host memo in `src/AgentHost.ts`.
//
// `hostMemo(key)` is a process-global WeakMap keyed by the platform's instance
// state, and `agentHostLayer(key, platform)` registers one finalizer per layer
// build: `releaseHostMemo` sets `memo.closed`, deletes the map entry, and closes
// the Harness scope. The map sharing is what lets two `PiDurable` calls in one
// request share one Harness, but the finalizer is not counted: a second layer
// build over the same key shares the memo, and closing *either* build's scope
// closes the Harness the other one still owns.
//
// The blessed path builds the layer once (`CloudflareAgentObject` in a Durable
// Object constructor, `RivetAgentObject` per activation). The public path
// (`CloudflareHost(ctx)`, `CloudflareAgentSession`, `RivetAgentSession`) does
// not reject a second build; this model checks whether the ownership rule can
// survive one.
//
// `REFCOUNTS` is the fixed state machine: the memo closes when the last live
// scope closes. `false` is the pre-fix behavior: every scope close released
// the memo.

module HostScopes {
  const REFCOUNTS: bool

  type HostMemoState = {
    // The host memo: absent, built, or released.
    memo: str,
    // The Harness held by the memo (0 or 1 open, because `acquire` memoizes).
    harnessOpen: bool,
    // Live layer scopes over the same key.
    scopes: int,
    // Callers that acquired the memoized Harness.
    acquires: int,
    // The last build released the memo while another scope still lived.
    closedUnderLiveScope: bool,
    // An acquire observed a closed memo.
    acquireAfterClose: int,
  }

  var s: HostMemoState

  action init: bool = all {
    s' = {
      memo: "none",
      harnessOpen: false,
      scopes: 0,
      acquires: 0,
      closedUnderLiveScope: false,
      acquireAfterClose: 0,
    },
  }

  // A layer build over the instance key. The first creates the memo; a second
  // build over the same key shares it, exactly like `hostMemo`'s WeakMap.
  action buildScopeAction: bool = any {
    all {
      s.memo == "none",
      s' = { ...s, memo: "open", scopes: 1 },
    },
    all {
      s.memo == "open",
      s' = { ...s, scopes: s.scopes + 1 },
    },
    // `releaseHostMemo` deletes the map entry, so a build after every scope
    // closed creates a fresh memo rather than reusing the closed one.
    all {
      s.memo == "closed",
      s.scopes == 0,
      s' = { ...s, memo: "open", scopes: 1, harnessOpen: false, acquires: 0 },
    },
  }

  // The first acquire opens the Harness under the memo's lifetime; later
  // acquires return the same one.
  action acquireAction: bool = any {
    all {
      s.memo == "open",
      not(s.harnessOpen),
      s' = { ...s, harnessOpen: true, acquires: s.acquires + 1 },
    },
    all {
      s.memo == "open",
      s.harnessOpen,
      s' = { ...s, acquires: s.acquires + 1 },
    },
    all {
      s.memo == "closed",
      s' = { ...s, acquireAfterClose: s.acquireAfterClose + 1 },
    },
  }

  // A layer scope closes. Intended: the memo closes only when the last scope
  // goes. Current: every close calls `releaseHostMemo`, which closes the memo
  // and the Harness even while another scope still holds it.
  action closeScopeAction: bool = all {
    s.scopes > 0,
    s' = if (REFCOUNTS and s.scopes > 1)
      { ...s, scopes: s.scopes - 1 }
    else
      {
        ...s,
        scopes: s.scopes - 1,
        memo: "closed",
        harnessOpen: false,
        closedUnderLiveScope: s.closedUnderLiveScope or (s.scopes > 1),
      },
  }

  action step: bool = any {
    buildScopeAction,
    acquireAction,
    closeScopeAction,
  }

  // Safety: while a layer scope is live, its host memo is live too.
  val liveScopeHasMemo: bool = s.scopes == 0 or s.memo == "open"

  // Safety: a live scope that acquired the agent still has its Harness.
  val liveScopeHasHarness: bool =
    s.scopes == 0 or s.acquires == 0 or s.harnessOpen

  // Safety: closing a scope never closes a Harness another scope owns.
  val noCloseUnderLiveScope: bool = not(s.closedUnderLiveScope)

  // Audit witnesses.
  val sharedBuildReached: bool = s.scopes > 1 and s.memo == "open"
  val closeUnderLiveScopeReached: bool = s.closedUnderLiveScope
  val acquireAfterCloseReached: bool = s.acquireAfterClose > 0
  val sharedAcquireReached: bool = s.acquires > 1
}

// The pre-fix host: every scope close releases the shared memo.
module scopesCurrent {
  import HostScopes(REFCOUNTS = false).*
}

// The intended host: the memo closes with its last live scope.
module scopesIntended {
  import HostScopes(REFCOUNTS = true).*
}
