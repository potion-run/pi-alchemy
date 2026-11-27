// Behavioural tests for the Cloudflare host's process seam
// (`AgentHostSeam.qnt`), run with `quint test`.
//
// The sampled check (`quint run`) proves the invariants over random traces;
// these tests pin the behaviours by name: two callers share one Harness per
// boot, an eviction between arming and opening is recovered by the fallback
// alarm, a closed scope never runs again, work is pre-armed, a failed alarm
// write aborts into fallback recovery, and a no-host alarm never opens.
//
// `expect` asserts on the state an action left behind and then rolls it back,
// so it ends a run. `step.fail()` is the action-level assertion that a step is
// disabled, which is what "terminal" means here.

module AgentHostSeamTest {
  import
    AgentHostSeam(
      HEARTBEAT = 5,
      WAKE_DELTAS = Set(-1, 2, 7),
      TICKS = Set(1, 2),
      BOOLS = Set(true, false),
    ).* from "./AgentHostSeam"

  // Two acquires after one open: the memo wins, so the Harness opens once.
  run twoAcquiresShareOneHarnessTest =
    init
      .then(buildHostAction)
      .then(armFallbackAction)
      .then(openAction)
      .then(acquireAction)
      .then(acquireAction)
      .expect(s.harnessOpen and s.opensSinceBoot == 1 and s.acquireCalls == 2)

  // An eviction between arming and opening is woken by the fallback alarm.
  // Five ticks advance `now` by at least HEARTBEAT, whichever delta is
  // picked, so `now >= alarm` holds for every nondeterministic choice.
  run crashBeforeOpenRecoversByAlarmTest =
    init
      .then(buildHostAction)
      .then(armFallbackAction)
      .then(crashAction)
      .then(buildHostAction)
      .then(tickAction)
      .then(tickAction)
      .then(tickAction)
      .then(tickAction)
      .then(tickAction)
      .then(alarmFiresAction)
      .expect(s.recoveredByAlarm and s.harnessOpen and s.opensSinceBoot == 1 and s.boot == 1)

  // Once the scope closes, no step is enabled and no Harness reopens.
  run scopeCloseIsTerminalTest =
    init
      .then(buildHostAction)
      .then(armFallbackAction)
      .then(openAction)
      .then(closeScopeAction)
      .then(all {
        s.scopeClosed,
        not(s.harnessOpen),
        s.opensSinceBoot == 0,
        step.fail(),
      })

  // Work-starting is disabled until the host has pre-armed the current wake.
  run startWorkNeedsPreArmTest =
    init
      .then(buildHostAction)
      .then(armFallbackAction)
      .then(openAction)
      .then(startWorkAction.fail())

  // After the pre-arm, work starts and leaves the early alarm in place.
  run preArmBeforeWorkTest =
    init
      .then(buildHostAction)
      .then(armFallbackAction)
      .then(openAction)
      .then(preArmAction)
      .then(startWorkAction)
      .expect(s.workStarted and s.lastStartPreArmed and s.alarm != NO_ALARM)

  // A rejected alarm write aborts the object; the rebuilt host arms the
  // fallback and the next alarm opens the Harness after the reset.
  run failedAlarmWriteRecoversByAbortTest =
    init
      .then(buildHostAction)
      .then(armFallbackAction)
      .then(openAction)
      .then(failAlarmWriteAction)
      .then(abortAfterFailedWriteAction)
      .then(buildHostAction)
      .then(tickAction)
      .then(tickAction)
      .then(tickAction)
      .then(tickAction)
      .then(tickAction)
      .then(alarmFiresAction)
      .expect(s.aborted and s.recoveredByAbort and s.harnessOpen and s.opensSinceBoot == 1 and s.boot == 1)

  // An alarm that fires with no host memo does not open a Harness; it only
  // clears the register and records the refusal.
  run alarmWithoutHostDoesNotOpenTest =
    init
      .then(buildHostAction)
      .then(loseHostAction)
      .then(tickAction)
      .then(tickAction)
      .then(tickAction)
      .then(tickAction)
      .then(tickAction)
      .then(alarmFiresAction)
      .expect(not(s.hostBuilt) and not(s.harnessOpen) and s.noHostAlarmRefused and s.alarm == NO_ALARM)
}
