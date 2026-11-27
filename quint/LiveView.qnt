// An audit model of the recovered-failure banner in `src/AgentChat.ts`.
//
// A conversation watch's frame is one of: `snapshot` (authoritative, first
// frame of each subscription), `ops` (fold into the view), or `failed` (the
// watch reports a failure it recovered from; the stream stays open). The atom
// `conversation(id).failure` records the last `failed` frame and, per its own
// doc, is "cleared by the next snapshot".
//
// A watch's in-band recovery is not a new snapshot. `WatchCall.failed` is
// followed by a `value` whose ops are a root replacement (`[["r", value]]`), and
// `frameStream` delivers that as an `ops` frame. `viewOf` applies the root
// replacement, so the view recovers, but `Stream.tap` only clears `failure` on
// `snapshot`; the banner therefore stays up after the read has recovered.
//
// `CLEARS_ON_ROOT_OPS` is the audit switch: `true` is the fixed banner state
// (a root-replacement recovery clears it), `false` is the pre-fix behavior.
//
// Not covered: rendering, the view's contents, and transport reconnects (which
// do produce a new snapshot).

module LiveView {
  const CLEARS_ON_ROOT_OPS: bool

  type ViewState = {
    view: str,
    failure: str,
    // A root-replacement `ops` frame arrived after a `failed` frame.
    recovered: bool,
    snapshots: int,
    failures: int,
    opsFrames: int,
  }

  var s: ViewState

  action init: bool = all {
    s' = {
      view: "none",
      failure: "none",
      recovered: false,
      snapshots: 0,
      failures: 0,
      opsFrames: 0,
    },
  }

  // The first frame of a subscription, or a reconnect's authoritative value.
  action snapshotAction: bool = all {
    s' = { ...s, view: "present", failure: "none", recovered: false, snapshots: s.snapshots + 1 },
  }

  // A watch failure it recovered from. The last good view stays.
  action watchFailedAction: bool = all {
    s.view == "present",
    s' = { ...s, failure: "shown", recovered: false, failures: s.failures + 1 },
  }

  // The recovered watch's next value: ops that replace the root.
  action rootReplacementAction: bool = all {
    s.view == "present",
    s' = if (CLEARS_ON_ROOT_OPS)
      { ...s, failure: "none", recovered: true, opsFrames: s.opsFrames + 1 }
    else
      { ...s, recovered: true, opsFrames: s.opsFrames + 1 },
  }

  // Ordinary ops: they fold into the view and never clear a banner.
  action opsAction: bool = all {
    s.view == "present",
    s' = { ...s, opsFrames: s.opsFrames + 1 },
  }

  action step: bool = any {
    snapshotAction,
    watchFailedAction,
    rootReplacementAction,
    opsAction,
  }

  // Safety: once the watch has recovered with a root replacement, the stale
  // failure banner is gone.
  val recoveredClearsFailure: bool = not(s.recovered) or s.failure == "none"

  // Safety: a recovered failure never replaces the last good view.
  val failureKeepsView: bool = s.view == "present" or s.failures == 0

  // Audit witnesses.
  val failureShown: bool = s.failures > 0
  val recoveryReached: bool = s.recovered
  val snapshotSeen: bool = s.snapshots > 0
}

// The pre-fix atom: only a snapshot cleared the banner.
module viewCurrent {
  import LiveView(CLEARS_ON_ROOT_OPS = false).*
}

// The intended atom: a root-replacement recovery clears the banner too.
module viewIntended {
  import LiveView(CLEARS_ON_ROOT_OPS = true).*
}
