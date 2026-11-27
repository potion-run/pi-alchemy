// An audit model of `makeTranscriptStore`'s per-conversation page queue.
//
// `src/TranscriptStore.ts` serializes a conversation's page loads through a
// `tails` promise: a second `loadEarlier` or `fillGap` waits for the first.
// `dispose(conversationId)` deletes both the transcript and that queue entry.
// Disposing while a page is in flight therefore forgets the only evidence that
// the conversation already has a page running; a page that reopens the
// conversation starts a second load at once. The documented guarantee is "pages
// for one conversation are serialized", which the disposed-and-reopened store
// no longer keeps.
//
// `DRAINS_ON_DISPOSE` is the audit switch. `true` keeps the queue entry until
// the in-flight page settles, so a reopened transcript waits behind it. `false`
// is the current store: dispose drops the queue immediately.
//
// Not covered: the transcript's own cursor logic, loader failures, and the
// atom/Foldkit sink that consumes one result at a time.

module TranscriptPaging {
  const DRAINS_ON_DISPOSE: bool

  type PagingState = {
    transcript: bool,
    queueBusy: bool,
    queued: bool,
    inflight: int,
    // Highest `inflight` observed; the safety property bounds it.
    peak: int,
    started: int,
    settled: int,
    disposedWhileBusy: bool,
  }

  var s: PagingState

  action init: bool = all {
    s' = {
      transcript: false,
      queueBusy: false,
      queued: false,
      inflight: 0,
      peak: 0,
      started: 0,
      settled: 0,
      disposedWhileBusy: false,
    },
  }

  // `transcript(conversationId)` creates the store's per-conversation entry.
  action openTranscriptAction: bool = all {
    not(s.transcript),
    s' = { ...s, transcript: true },
  }

  // A first load starts, or a load behind a busy queue joins the queue.
  action loadAction: bool = all {
    s.transcript,
    s' = if (s.queueBusy)
      { ...s, queued: true }
    else
      {
        ...s,
        queueBusy: true,
        inflight: s.inflight + 1,
        peak: if (s.inflight + 1 > s.peak) s.inflight + 1 else s.peak,
        started: s.started + 1,
      },
  }

  // The in-flight page settles (success or failure: the store releases the
  // queue either way). A queued load starts next.
  action settleAction: bool = all {
    s.inflight > 0,
    s' = if (s.inflight == 1)
      (if (s.queued and s.transcript)
        {
          ...s,
          queued: false,
          inflight: 1,
          started: s.started + 1,
          settled: s.settled + 1,
        }
      else
        {
          ...s,
          queued: false,
          inflight: 0,
          queueBusy: false,
          settled: s.settled + 1,
        })
    else
      {
        ...s,
        inflight: s.inflight - 1,
        settled: s.settled + 1,
      },
  }

  // `dispose(conversationId)`: the old transcript is forgotten. The current
  // store drops the queue with it; the intended store keeps the queue entry
  // until the page it is waiting for settles.
  action disposeAction: bool = all {
    s.transcript,
    s' = if (DRAINS_ON_DISPOSE and s.inflight > 0)
      {
        ...s,
        transcript: false,
        disposedWhileBusy: true,
      }
    else
      {
        ...s,
        transcript: false,
        queueBusy: false,
        queued: false,
        disposedWhileBusy: s.disposedWhileBusy or s.inflight > 0,
      },
  }

  // `transcript(conversationId)` after a dispose creates a fresh entry while
  // the old page may still be running.
  action reopenAction: bool = all {
    not(s.transcript),
    s' = { ...s, transcript: true },
  }

  action step: bool = any {
    openTranscriptAction,
    loadAction,
    settleAction,
    disposeAction,
    reopenAction,
  }

  // Safety: at most one page is in flight for a conversation, whatever a
  // dispose and reopen do.
  val onePageInFlight: bool = s.inflight <= 1 and s.peak <= 1

  // Safety: a free queue means no page is in flight; a busy queue is the only
  // way a page can be running.
  val queueCoversInflight: bool = s.inflight == 0 or s.queueBusy

  // Safety: a disposed transcript leaves no queued load that can never start.
  val noStrandedLoad: bool = s.queueBusy or not(s.queued)

  // Audit witnesses.
  val disposeDuringFlightReached: bool = s.disposedWhileBusy
  val twoInFlightReached: bool = s.peak > 1
  val queuedLoadReached: bool = s.queued and s.queueBusy
  val pageSettledReached: bool = s.settled > 0
}

// The current store: dispose deletes the per-conversation queue entry.
module pagingCurrent {
  import TranscriptPaging(DRAINS_ON_DISPOSE = false).*
}

// The intended store: dispose keeps the queue until the in-flight page settles.
module pagingIntended {
  import TranscriptPaging(DRAINS_ON_DISPOSE = true).*
}
