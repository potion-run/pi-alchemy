// An audit model of the two `commandId` ledgers in `src/AgentApi.ts`.
//
// `CreateConversation` and `ForkConversation` write one durable receipt per
// `commandId` and reject a reuse for another command or fork target. `Submit`
// has no receipt of its own: it passes the id to pi-durable as the submission's
// `requestId`, and the Harness deduplicates by that id before any write.
//
// The Harness contract says a `requestId` reused for the other submission type
// rejects. It does not compare the draft. So a retry with the same id and a
// changed draft silently returns the first submission: the second draft is
// never admitted, and the caller sees an acceptance. That is the one place the
// API's "no silent drops" rule is not enforced.
//
// `REJECTS_CHANGED_DRAFT` is the audit switch. `true` is the intended
// submission ledger (same id + same type + same draft is idempotent; anything
// else is a conflict). `false` is the current ledger (same id + same type is
// idempotent regardless of the draft).
//
// Not covered: cross-command id reuse between the two ledgers (documented as
// separate), and the Harness's own request-id uniqueness.

module CommandLedger {
  const REJECTS_CHANGED_DRAFT: bool

  type Submission = {
    present: bool,
    kind: str,
    content: str,
    id: int,
  }

  type Receipt = {
    present: bool,
    kind: str,
    target: str,
    conversationId: int,
  }

  val KEYS: Set[int] = Set(0, 1, 2)
  val KINDS: Set[str] = Set("input", "write")
  val CONTENTS: Set[str] = Set("one", "two")
  val TARGETS: Set[str] = Set("first", "second")

  val NO_SUBMISSION: Submission = {
    present: false,
    kind: "",
    content: "",
    id: 0,
  }

  val NO_RECEIPT: Receipt = {
    present: false,
    kind: "",
    target: "",
    conversationId: 0,
  }

  type Ledger = {
    subs: int -> Submission,
    receipts: int -> Receipt,
    nextSubmission: int,
    nextConversation: int,
    submissions: int,
    creates: int,
    forks: int,
    conflicts: int,
    silentReuses: int,
    // "none" | "accepted" | "idempotent" | "conflict"
    lastOutcome: str,
  }

  var s: Ledger

  action init: bool = all {
    s' = {
      subs: KEYS.mapBy(_ => NO_SUBMISSION),
      receipts: KEYS.mapBy(_ => NO_RECEIPT),
      nextSubmission: 1,
      nextConversation: 100,
      submissions: 0,
      creates: 0,
      forks: 0,
      conflicts: 0,
      silentReuses: 0,
      lastOutcome: "none",
    },
  }

  // One submit admission. The first write creates a submission; a retry of the
  // same type returns it; a different type is a conflict; a different draft is
  // either a conflict (intended) or silently ignored (current).
  action submitAction(key: int, kind: str, content: str): bool = all {
    KEYS.contains(key),
    KINDS.contains(kind),
    CONTENTS.contains(content),
    s' = if (not(s.subs.get(key).present))
      {
        ...s,
        subs: s.subs.set(key, {
          present: true,
          kind: kind,
          content: content,
          id: s.nextSubmission,
        }),
        nextSubmission: s.nextSubmission + 1,
        submissions: s.submissions + 1,
        lastOutcome: "accepted",
      }
    else if (s.subs.get(key).kind != kind)
      {
        ...s,
        conflicts: s.conflicts + 1,
        lastOutcome: "conflict",
      }
    else if (s.subs.get(key).content == content)
      {
        ...s,
        lastOutcome: "idempotent",
      }
    else if (REJECTS_CHANGED_DRAFT)
      {
        ...s,
        conflicts: s.conflicts + 1,
        lastOutcome: "conflict",
      }
    else
      {
        ...s,
        silentReuses: s.silentReuses + 1,
        lastOutcome: "idempotent",
      },
  }

  // One create admission, with the session-wide receipt the API writes.
  action createAction(key: int): bool = all {
    KEYS.contains(key),
    s' = if (not(s.receipts.get(key).present))
      {
        ...s,
        receipts: s.receipts.set(key, {
          present: true,
          kind: "CreateConversation",
          target: "",
          conversationId: s.nextConversation,
        }),
        nextConversation: s.nextConversation + 1,
        creates: s.creates + 1,
        lastOutcome: "accepted",
      }
    else if (s.receipts.get(key).kind == "CreateConversation")
      {
        ...s,
        lastOutcome: "idempotent",
      }
    else
      {
        ...s,
        conflicts: s.conflicts + 1,
        lastOutcome: "conflict",
      },
  }

  // One fork admission. The receipt records its parent and target entry, so a
  // retry at the same target is idempotent and a different target conflicts.
  action forkAction(key: int, target: str): bool = all {
    KEYS.contains(key),
    TARGETS.contains(target),
    s' = if (not(s.receipts.get(key).present))
      {
        ...s,
        receipts: s.receipts.set(key, {
          present: true,
          kind: "ForkConversation",
          target: target,
          conversationId: s.nextConversation,
        }),
        nextConversation: s.nextConversation + 1,
        forks: s.forks + 1,
        lastOutcome: "accepted",
      }
    else if (s.receipts.get(key).kind == "ForkConversation" and
             s.receipts.get(key).target == target)
      {
        ...s,
        lastOutcome: "idempotent",
      }
    else
      {
        ...s,
        conflicts: s.conflicts + 1,
        lastOutcome: "conflict",
      },
  }

  action step: bool = any {
    all {
      nondet key = KEYS.oneOf()
      nondet kind = KINDS.oneOf()
      nondet content = CONTENTS.oneOf()
      all { submitAction(key, kind, content) },
    },
    all {
      nondet key = KEYS.oneOf()
      all { createAction(key) },
    },
    all {
      nondet key = KEYS.oneOf()
      nondet target = TARGETS.oneOf()
      all { forkAction(key, target) },
    },
  }

  // Safety: a changed draft under an existing submission id is never silently
  // folded into the first submission.
  val noSilentSubmissionReuse: bool = s.silentReuses == 0

  // Safety: one submission record per command id, at most one per key.
  val oneSubmissionPerKey: bool =
    KEYS.forall(key => not(s.subs.get(key).present) or s.subs.get(key).id > 0)

  // Safety: a command that created or forked a conversation keeps its receipt.
  val receiptRetained: bool =
    KEYS.forall(key =>
      not(s.receipts.get(key).present) or
      (s.receipts.get(key).conversationId > 0 and
       (s.receipts.get(key).kind == "CreateConversation" or
        s.receipts.get(key).kind == "ForkConversation"))
    )

  // Audit witnesses.
  val changedDraftReuseReached: bool = s.silentReuses > 0
  val idempotentRetryReached: bool = s.lastOutcome == "idempotent"
  val conflictReached: bool = s.conflicts > 0
  val createReached: bool = s.creates > 0
  val forkReached: bool = s.forks > 0
}

// The current API: the Harness deduplicates a submission by type and id only.
module ledgerCurrent {
  import CommandLedger(REJECTS_CHANGED_DRAFT = false).*
}

// The intended API: the submission ledger compares the draft too.
module ledgerIntended {
  import CommandLedger(REJECTS_CHANGED_DRAFT = true).*
}
