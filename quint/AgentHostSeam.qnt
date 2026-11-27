// The Cloudflare host's process seam, modelled after src/Cloudflare.ts.
//
// One Durable Object owns one conversation's Harness. Callers `acquire`; the
// host memoizes, so two callers share one Harness per boot. Every alarm write
// — `onWake`, the host-construction fallback, the pre-work arm, and
// `CloudflareAlarm` — goes through one serialized queue that arms the object's
// single alarm at the earliest wake (never later than a committed sleep, never
// without a heartbeat while work is active) and clears it when the agent has
// nothing to wake for. A fallback alarm is armed by the host layer and again
// before the Harness opens, so an eviction between the two is recovered by the
// alarm firing. A host call that can start work arms before its commit. The
// layer's scope close closes the Harness and makes the host terminal; the
// register belongs to the platform after that.
//
// Assumptions encoded as consts (given values by the instance module below):
//   HEARTBEAT   — the longest an active-but-sleepless object waits (60s in code)
//   WAKE_DELTAS — sleep durations the harness may commit; -1 means none
//   TICKS       — how abstract time may advance per step
//
// Failure model: crash-stop of the object (eviction), a rejected alarm write
// that aborts/restarts the object, and an alarm that fires with no host memo
// (which must not open a Harness). The alarm register and committed storage
// survive; the in-memory memo and Harness do not.
//
// Not covered, on purpose: storage internals, conversation plurality (the
// model opens `root` by construction), the busy/idle conversation protocol,
// and any second scheduler — there is none to model; that is the point.

module AgentHostSeam {
  const HEARTBEAT: int
  const WAKE_DELTAS: Set[int]
  const TICKS: Set[int]
  const BOOLS: Set[bool]

  // Sentinel shared by the alarm register and a wake's scheduled sleep:
  // "nothing scheduled".
  val NO_SLEEP: int = -1
  val NO_ALARM: int = -1

  type Wake = { active: bool, at: int }

  type HostState = {
    boot: int,
    // Harness opens since the last boot; the memo makes this 0 or 1.
    opensSinceBoot: int,
    harnessOpen: bool,
    wake: Wake,
    alarm: int,
    scopeClosed: bool,
    acquireCalls: int,
    recoveredByAlarm: bool,
    wakeChanged: bool,
    hostBuilt: bool,
    preArmed: bool,
    workStarted: bool,
    lastStartPreArmed: bool,
    alarmWriteFailed: bool,
    aborted: bool,
    recoveredByAbort: bool,
    noHostAlarmRefused: bool,
  }

  var s: HostState
  var now: int

  pure def mmin(a: int, b: int): int = if (a < b) a else b

  // A wake `at` is `now + delta`, or NO_SLEEP when delta is -1.
  pure def mkWake(delta: int, active: bool, now: int): Wake = {
    active: active,
    at: if (delta == NO_SLEEP) NO_SLEEP else now + delta,
  }

  // The one alarm writer's rule: the heartbeat while active (never past a
  // committed sleep), the committed sleep when not, and no alarm when there
  // is neither.
  pure def alarmTime(w: Wake, now: int): int =
    if (w.active)
      (if (w.at == NO_SLEEP) now + HEARTBEAT else mmin(now + HEARTBEAT, w.at))
    else
      w.at

  // What the register must mean, stated without recomputing it at a later
  // `now`: while active an alarm is always armed — the heartbeat, or the
  // committed sleep if that is sooner — and while idle the register is exactly
  // the committed sleep, or clear when there is none.
  pure def alarmConsistent(w: Wake, alarm: int): bool =
    if (w.active)
      alarm != NO_ALARM and (w.at == NO_SLEEP or alarm <= w.at)
    else
      alarm == w.at

  action init: bool = all {
    nondet initial = BOOLS.oneOf()
    s' = {
      boot: 0,
      opensSinceBoot: 0,
      harnessOpen: false,
      wake: { active: initial, at: NO_SLEEP },
      alarm: NO_ALARM,
      scopeClosed: false,
      acquireCalls: 0,
      recoveredByAlarm: false,
      wakeChanged: false,
      hostBuilt: false,
      preArmed: false,
      workStarted: false,
      lastStartPreArmed: false,
      alarmWriteFailed: false,
      aborted: false,
      recoveredByAbort: false,
      noHostAlarmRefused: false,
    },
    now' = 0
  }

  // The Durable Object constructor builds the host layer, whose construction
  // arms the fallback before anything can throw. A reset rebuilds it.
  action buildHostAction: bool = all {
    not(s.hostBuilt),
    not(s.harnessOpen),
    not(s.scopeClosed),
    s' = {
      ...s,
      hostBuilt: true,
      alarm: if (s.alarm == NO_ALARM or s.alarm > now + HEARTBEAT)
        now + HEARTBEAT
      else s.alarm,
    },
    now' = now
  }

  // The memo is gone, for example an alarm arrived before the layer was built.
  // A register armed by an earlier instance may still fire.
  action loseHostAction: bool = all {
    s.hostBuilt,
    not(s.harnessOpen),
    not(s.scopeClosed),
    s' = { ...s, hostBuilt: false },
    now' = now
  }

  // A caller acquires an open host: the memo returns the same Harness.
  action acquireAction: bool = all {
    s.hostBuilt,
    s.harnessOpen,
    not(s.scopeClosed),
    s' = { ...s, acquireCalls: s.acquireCalls + 1 },
    now' = now
  }

  // The cold-acquire half that arms before opening, so an eviction between
  // the two is still woken.
  action armFallbackAction: bool = all {
    s.hostBuilt,
    not(s.harnessOpen),
    not(s.scopeClosed),
    s.alarm == NO_ALARM or s.alarm >= now + HEARTBEAT,
    s' = { ...s, alarm: now + HEARTBEAT },
    now' = now
  }

  // The cold-acquire half that opens: one Harness per boot, and `onWake`
  // arms from its first wake.
  action openAction: bool = all {
    s.hostBuilt,
    not(s.harnessOpen),
    not(s.scopeClosed),
    nondet delta = WAKE_DELTAS.oneOf()
    nondet active = BOOLS.oneOf()
    s' = {
      ...s,
      harnessOpen: true,
      opensSinceBoot: s.opensSinceBoot + 1,
      wake: mkWake(delta, active, now),
      alarm: alarmTime(mkWake(delta, active, now), now),
      preArmed: false,
    },
    now' = now
  }

  // A commit changes the harness's wake; `onWake` re-arms with it.
  action commitWakeAction: bool = all {
    s.hostBuilt,
    s.harnessOpen,
    not(s.scopeClosed),
    nondet delta = WAKE_DELTAS.oneOf()
    nondet active = BOOLS.oneOf()
    s' = {
      ...s,
      wake: mkWake(delta, active, now),
      alarm: alarmTime(mkWake(delta, active, now), now),
      wakeChanged: true,
    },
    now' = now
  }

  // The host's `arm` before a call that can start work: the register gets the
  // heartbeat for the current wake before the commit changes it.
  action preArmAction: bool = all {
    s.hostBuilt,
    s.harnessOpen,
    not(s.scopeClosed),
    s' = {
      ...s,
      alarm: alarmTime({ ...s.wake, active: true }, now),
      preArmed: true,
    },
    now' = now
  }

  // A work-starting action (submit or resume) is only enabled after a
  // pre-arm, so an early alarm is handed over before the commit.
  action startWorkAction: bool = all {
    s.hostBuilt,
    s.harnessOpen,
    s.preArmed,
    not(s.scopeClosed),
    nondet delta = WAKE_DELTAS.oneOf()
    s' = {
      ...s,
      workStarted: true,
      lastStartPreArmed: s.preArmed,
      preArmed: false,
      wake: mkWake(delta, true, now),
      alarm: alarmTime(mkWake(delta, true, now), now),
      wakeChanged: true,
    },
    now' = now
  }

  // `onWake`'s alarm write rejects. The host records the typed failure and
  // the platform's reset (or the next alarm) must recover it; the register has
  // no wake until that happens.
  action failAlarmWriteAction: bool = all {
    s.hostBuilt,
    s.harnessOpen,
    not(s.scopeClosed),
    // The write never reached the platform: keep the failure visible, and
    // leave the register with no wake rather than the value the write wanted.
    s' = { ...s, alarmWriteFailed: true, alarm: NO_ALARM },
    now' = now
  }

  // The abort resets the object: memo and Harness are gone, and the next
  // constructor build arms the fallback again.
  action abortAfterFailedWriteAction: bool = all {
    s.alarmWriteFailed,
    not(s.scopeClosed),
    s' = {
      ...s,
      boot: s.boot + 1,
      opensSinceBoot: 0,
      harnessOpen: false,
      alarmWriteFailed: false,
      aborted: true,
      hostBuilt: false,
      preArmed: false,
    },
    now' = now
  }

  // The platform fires the armed alarm: an open harness resumes and re-arms
  // from a fresh wake; a built host opens root itself; a missing host refuses
  // without opening anything.
  action alarmFiresAction: bool = all {
    s.alarm != NO_ALARM,
    now >= s.alarm,
    any {
      all {
        s.hostBuilt,
        s.harnessOpen,
        nondet delta = WAKE_DELTAS.oneOf()
        nondet active = BOOLS.oneOf()
        s' = { ...s, wake: mkWake(delta, active, now), alarm: alarmTime(mkWake(delta, active, now), now) },
        now' = now
      },
      all {
        s.hostBuilt,
        not(s.harnessOpen),
        not(s.scopeClosed),
        nondet delta = WAKE_DELTAS.oneOf()
        nondet active = BOOLS.oneOf()
        s' = {
          ...s,
          harnessOpen: true,
          opensSinceBoot: s.opensSinceBoot + 1,
          wake: mkWake(delta, active, now),
          alarm: alarmTime(mkWake(delta, active, now), now),
          recoveredByAlarm: true,
          recoveredByAbort: s.aborted,
        },
        now' = now
      },
      all {
        not(s.hostBuilt),
        not(s.scopeClosed),
        s' = { ...s, alarm: NO_ALARM, noHostAlarmRefused: true },
        now' = now
      }
    },
  }

  // Eviction: the register and committed storage persist; the memo does not.
  action crashAction: bool = all {
    not(s.scopeClosed),
    s' = {
      ...s,
      boot: s.boot + 1,
      opensSinceBoot: 0,
      harnessOpen: false,
      hostBuilt: false,
      preArmed: false,
    },
    now' = now
  }

  // The host's scope closes: the Harness closes with it and the host is
  // terminal. A register left behind cannot reopen anything.
  action closeScopeAction: bool = all {
    not(s.scopeClosed),
    s' = {
      ...s,
      scopeClosed: true,
      harnessOpen: false,
      opensSinceBoot: 0,
      hostBuilt: false,
      preArmed: false,
    },
    now' = now
  }

  action tickAction: bool = all {
    not(s.scopeClosed),
    nondet d = TICKS.oneOf()
    all {
      s' = s,
      now' = now + d,
    },
  }

  action step: bool = any {
    buildHostAction,
    loseHostAction,
    acquireAction,
    armFallbackAction,
    openAction,
    commitWakeAction,
    preArmAction,
    startWorkAction,
    alarmFiresAction,
    crashAction,
    closeScopeAction,
    tickAction,
  }

  // Safety: one Harness per boot, no matter how many callers.
  val memoizedHarness: bool = s.opensSinceBoot <= 1

  // Safety: while a Harness is open, a wake can never be lost — an active
  // agent always has an alarm, and an idle one has no alarm beyond its
  // committed sleep — no matter how far `now` has advanced since the write.
  // (The register is absolute, so it is not recomputed by time passing.) A
  // pre-arm deliberately writes the active heartbeat before its work commit
  // changes the wake, so only that transient state is exempt.
  val alarmTracksWake: bool =
    not(s.harnessOpen) or s.preArmed or alarmConsistent(s.wake, s.alarm)

  // Safety: no Harness outlives the scope that owns it.
  val scopeOwnsHarness: bool = not(s.scopeClosed) or not(s.harnessOpen)

  // Safety: work only starts after the host handed over an early alarm.
  val workStartsPreArmed: bool = not(s.workStarted) or s.lastStartPreArmed

  // Witnesses: each named state must be reachable in sampled runs.
  val twoCallersShareHarness: bool =
    s.acquireCalls >= 2 and s.opensSinceBoot <= 1 and s.harnessOpen
  val crashRecoveredByAlarm: bool = s.recoveredByAlarm
  val scopeClosedReached: bool = s.scopeClosed
  val wakeRecommitted: bool = s.wakeChanged
  val preArmedBeforeWork: bool = s.workStarted and s.lastStartPreArmed
  val abortRecoveredByAlarm: bool = s.recoveredByAbort
  val noHostAlarmReached: bool = s.noHostAlarmRefused
}

// The concrete instance the CLI runs; `--main=seam`.
module seam {
  import
    AgentHostSeam(
      HEARTBEAT = 5,
      WAKE_DELTAS = Set(-1, 2, 7),
      TICKS = Set(1, 2),
      BOOLS = Set(true, false),
    ).*
}
