// Audit/regression tests for the corrected `AgentHostSeam.qnt` model.
//
// The original audit found the model letting an eviction keep `hostBuilt`, a
// failed write leave the register looking correct, and `loseHostAction` fire
// without a host. These tests pin the corrected states. They are not part of
// `pnpm check`; `pnpm verify:seam` runs the main suite.

module AgentHostSeamAuditTest {
  import
    AgentHostSeam(
      HEARTBEAT = 5,
      WAKE_DELTAS = Set(-1, 2, 7),
      TICKS = Set(1, 2),
      BOOLS = Set(true, false),
    ).* from "./AgentHostSeam"

  // An eviction drops the memo, so the constructor must build again before an
  // alarm can open anything.
  run crashDropsHostTest =
    init
      .then(buildHostAction)
      .then(crashAction)
      .expect(not(s.hostBuilt) and not(s.harnessOpen) and s.boot == 1)

  // An alarm after the eviction, before a rebuild, refuses instead of opening
  // a Harness with no host memo.
  run crashThenAlarmRefusesTest =
    init
      .then(buildHostAction)
      .then(armFallbackAction)
      .then(crashAction)
      .then(tickAction)
      .then(tickAction)
      .then(tickAction)
      .then(tickAction)
      .then(tickAction)
      .then(alarmFiresAction)
      .expect(not(s.harnessOpen) and s.noHostAlarmRefused)

  // A rejected alarm write loses the wake: the strict invariant must see it.
  run failedWriteLosesAlarmTest =
    init
      .then(buildHostAction)
      .then(armFallbackAction)
      .then(openAction)
      .then(preArmAction)
      .then(startWorkAction)
      .then(failAlarmWriteAction)
      .expect(
        s.alarmWriteFailed and
        s.alarm == NO_ALARM and
        not(alarmTracksWake) and
        not(s.recoveredByAlarm)
      )

  // A host that was never built cannot be lost.
  run loseUnbuiltHostTest =
    init
      .then(all {
        not(s.hostBuilt),
        loseHostAction.fail(),
      })
}
