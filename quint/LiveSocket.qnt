// An audit model of the hibernating live-read transport in `src/AgentLive.ts`.
//
// One socket moves through: held by the platform (`sockets.all()`), registered
// with the transport (a Connection with a parser and a pending set), carrying
// an in-flight request, closed, or gone. Hibernation drops the transport's
// in-memory registry but keeps the platform's sockets and their attachments.
// A wake rebuilds the registry from `all()`: a socket whose attachment is
// valid and has no in-flight request is registered again; a socket whose
// attachment is invalid, or says a request was in flight, must be closed,
// because its buffered response cannot survive the wake.
//
// `CLOSES_ORPHANS` is the audit switch. `true` is the fixed state machine (the
// restore path closes every socket it cannot re-register); `false` is the
// pre-fix behavior, where `close(socket)` was guarded on `bySocket.has(socket)`
// and was therefore a no-op for a socket the restore pass had not registered.
//
// Not covered: RPC framing, the parser, the heartbeat pair, and the app's own
// sockets. The model is about ownership: is every socket the platform still
// holds one the transport can account for?

module LiveSocket {
  const CLOSES_ORPHANS: bool
  const SOCKETS: Set[int]

  val NO_ID: int = 0

  type TransportState = {
    // Sockets the platform holds, whether or not this transport knows them.
    held: Set[int],
    // Sockets with a live Connection in this transport instance.
    registered: Set[int],
    // Registered sockets with at least one request in flight.
    pending: Set[int],
    // The durable attachment each held socket carries.
    attachmentValid: int -> bool,
    attachmentPending: int -> bool,
    // Sockets the transport closed; they stay in `held` until the platform
    // forgets them, which this model does not model.
    closed: Set[int],
    // The restore pass and the rebuilt RPC server.
    restoring: bool,
    transportUp: bool,
    // Sockets the restore pass already judged, so it does not judge one twice.
    judged: Set[int],
    // Evidence for the audit.
    accepted: int,
    requests: int,
    answers: int,
    restores: int,
    invalidRestores: int,
    pendingRestores: int,
    closes: int,
  }

  var s: TransportState

  action init: bool = all {
    s' = {
      held: Set(),
      registered: Set(),
      pending: Set(),
      attachmentValid: SOCKETS.mapBy(_ => true),
      attachmentPending: SOCKETS.mapBy(_ => false),
      closed: Set(),
      restoring: false,
      transportUp: true,
      judged: Set(),
      accepted: 0,
      requests: 0,
      answers: 0,
      restores: 0,
      invalidRestores: 0,
      pendingRestores: 0,
      closes: 0,
    },
  }

  // A valid handshake: the socket has an attachment the next wake can use.
  action acceptValidAction: bool = {
    nondet id = SOCKETS.oneOf()
    all {
      s.transportUp,
      not(s.held.contains(id)),
      not(s.closed.contains(id)),
      s' = {
        ...s,
        held: s.held.union(Set(id)),
        registered: s.registered.union(Set(id)),
        attachmentValid: s.attachmentValid.set(id, true),
        attachmentPending: s.attachmentPending.set(id, false),
        accepted: s.accepted + 1,
      },
    }
  }

  // A socket whose attachment is missing or from another schema version.
  action acceptInvalidAction: bool = {
    nondet id = SOCKETS.oneOf()
    all {
      s.transportUp,
      not(s.held.contains(id)),
      not(s.closed.contains(id)),
      s' = {
        ...s,
        held: s.held.union(Set(id)),
        registered: s.registered.union(Set(id)),
        attachmentValid: s.attachmentValid.set(id, false),
        attachmentPending: s.attachmentPending.set(id, false),
        accepted: s.accepted + 1,
      },
    }
  }

  action requestAction: bool = {
    nondet id = SOCKETS.oneOf()
    all {
      s.transportUp,
      s.registered.contains(id),
      not(s.closed.contains(id)),
      s' = {
        ...s,
        pending: s.pending.union(Set(id)),
        attachmentPending: s.attachmentPending.set(id, true),
        requests: s.requests + 1,
      },
    }
  }

  action answerAction: bool = {
    nondet id = SOCKETS.oneOf()
    all {
      s.pending.contains(id),
      s' = {
        ...s,
        pending: s.pending.exclude(Set(id)),
        attachmentPending: s.attachmentPending.set(id, false),
        answers: s.answers + 1,
      },
    }
  }

  // The process dies: the transport's registry and pending set vanish, and
  // every socket's attachment stays on the platform.
  action hibernateAction: bool = all {
    s.transportUp,
    s' = {
      ...s,
      registered: Set(),
      pending: Set(),
      restoring: true,
      transportUp: false,
      judged: Set(),
    },
  }

  // A valid attachment with no in-flight request is safe to adopt again.
  action restoreValidAction: bool = {
    nondet id = SOCKETS.oneOf()
    all {
      s.restoring,
      s.held.contains(id),
      not(s.judged.contains(id)),
      not(s.closed.contains(id)),
      s.attachmentValid.get(id),
      not(s.attachmentPending.get(id)),
      s' = {
        ...s,
        registered: s.registered.union(Set(id)),
        judged: s.judged.union(Set(id)),
        restores: s.restores + 1,
      },
    }
  }

  // An invalid attachment cannot be trusted. The intended transport closes the
  // socket; the current one calls a close that is a no-op before registration.
  action restoreInvalidAction: bool = {
    nondet id = SOCKETS.oneOf()
    all {
      s.restoring,
      s.held.contains(id),
      not(s.judged.contains(id)),
      not(s.closed.contains(id)),
      not(s.attachmentValid.get(id)),
      s' = if (CLOSES_ORPHANS)
        {
          ...s,
          held: s.held.exclude(Set(id)),
          closed: s.closed.union(Set(id)),
          judged: s.judged.union(Set(id)),
          invalidRestores: s.invalidRestores + 1,
          closes: s.closes + 1,
        }
      else
        {
          ...s,
          judged: s.judged.union(Set(id)),
          invalidRestores: s.invalidRestores + 1,
        },
    }
  }

  // An in-flight request had no durable response, so its socket cannot be
  // restored; the client reconnects and retries. The same close bug applies.
  action restorePendingAction: bool = {
    nondet id = SOCKETS.oneOf()
    all {
      s.restoring,
      s.held.contains(id),
      not(s.judged.contains(id)),
      not(s.closed.contains(id)),
      s.attachmentValid.get(id),
      s.attachmentPending.get(id),
      s' = if (CLOSES_ORPHANS)
        {
          ...s,
          held: s.held.exclude(Set(id)),
          closed: s.closed.union(Set(id)),
          judged: s.judged.union(Set(id)),
          pendingRestores: s.pendingRestores + 1,
          closes: s.closes + 1,
        }
      else
        {
          ...s,
          judged: s.judged.union(Set(id)),
          pendingRestores: s.pendingRestores + 1,
        },
    }
  }

  // The rebuilt RPC server is ready and the restore pass is over. Every held
  // socket must now be registered or closed.
  action finishRestoreAction: bool = all {
    s.restoring,
    // The restore loop visits every socket before it clears `restoring`.
    s.held.forall(id =>
      s.judged.contains(id) or s.registered.contains(id) or s.closed.contains(id)
    ),
    s' = { ...s, restoring: false, transportUp: true },
  }

  action closeAction: bool = {
    nondet id = SOCKETS.oneOf()
    all {
      not(s.restoring),
      s.held.contains(id),
      not(s.closed.contains(id)),
      s' = {
        ...s,
        held: s.held.exclude(Set(id)),
        registered: s.registered.exclude(Set(id)),
        pending: s.pending.exclude(Set(id)),
        attachmentPending: s.attachmentPending.set(id, false),
        closed: s.closed.union(Set(id)),
        closes: s.closes + 1,
      },
    }
  }

  action step: bool = any {
    acceptValidAction,
    acceptInvalidAction,
    requestAction,
    answerAction,
    hibernateAction,
    restoreValidAction,
    restoreInvalidAction,
    restorePendingAction,
    finishRestoreAction,
    closeAction,
  }

  // Safety: every socket the platform still holds is one the transport owns.
  // A socket left held but neither registered nor closed is invisible to
  // `webSocketMessage` (it looks up `bySocket`) and forever open to the client.
  val noOrphanAfterRestore: bool =
    s.restoring or
    s.held.forall(id => s.registered.contains(id) or s.closed.contains(id))

  // Safety: a Connection is only ever a socket the platform still holds.
  val registeredWithinHeld: bool = s.registered.forall(id => s.held.contains(id))

  // Safety: an in-flight request belongs to a registered Connection.
  val pendingWithinRegistered: bool = s.pending.forall(id => s.registered.contains(id))

  // Safety: a closed socket is neither held nor registered any more.
  val closedIsGone: bool =
    s.closed.forall(id => not(s.held.contains(id)) and not(s.registered.contains(id)))

  // Audit witnesses.
  val invalidRestoreSeen: bool = s.invalidRestores > 0
  val pendingRestoreSeen: bool = s.pendingRestores > 0
  val validRestoreSeen: bool = s.restores > 0
  val requestAnswered: bool = s.answers > 0
  val socketClosed: bool = s.closes > 0
  val orphanReached: bool =
    s.held.exists(id =>
      not(s.registered.contains(id)) and
      not(s.closed.contains(id)) and
      s.judged.contains(id)
    )
}

// The pre-fix implementation: the restore path calls a close that cannot fire.
module liveCurrent {
  import LiveSocket(CLOSES_ORPHANS = false, SOCKETS = Set(1, 2)).*
}

// The intended implementation: the restore path closes what it cannot adopt.
module liveIntended {
  import LiveSocket(CLOSES_ORPHANS = true, SOCKETS = Set(1, 2)).*
}
