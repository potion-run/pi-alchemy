# `quint/` — the Cloudflare host's process seam

`AgentHostSeam.qnt` is the formal model of the seam `src/Cloudflare.ts`
implements: one Durable Object owns one conversation's Harness, `acquire`
memoizes it per boot, every alarm write shares one serialized queue, and the
layer's scope owns the Harness. The model is the ground truth for that seam;
the implementation follows it, never the other way round.

`AgentHostSeamTest.qnt` holds the behavioural tests. `pnpm verify:seam` runs
both files, the sampled invariant check, and the tests. It is deliberately
**not** wired into `pnpm check`: the gate's step list is fixed in `AGENTS.md`.

## What the model covers

- **Memoized acquire.** `opensSinceBoot <= 1` in every boot (`memoizedHarness`),
  and the `twoCallersShareHarness` witness reaches a state with two acquires
  and one open Harness.
- **One serialized alarm writer.** While the Harness is open, the register is
  derived from the committed wake by one rule: the heartbeat while active,
  never later than a committed sleep; the committed sleep when idle; no alarm
  when there is neither. `alarmTracksWake` pins it, except between a pre-arm
  and the work commit it protects: that transient state deliberately holds the
  active heartbeat while the old wake is still idle. `onWake`, the host-layer
  fallback, the pre-work arm, and `CloudflareAlarm` all run through that one
  writer, so a slow earlier write cannot overwrite a newer wake.
- **Pre-arm before work.** `startWorkAction` is disabled until `preArmAction`
  has handed the current wake to the platform. The `preArmedBeforeWork`
  witness reaches that state, and `workStartsPreArmed` pins the ordering.
- **Scope owns Harness.** Closing the scope closes the Harness, makes the host
  terminal, and disables every step; a register left behind cannot reopen it
  (`scopeOwnsHarness`).
- **Crash-stop eviction.** The alarm register and committed storage survive an
  eviction; the in-memory memo and Harness do not. `crashAction` drops
  `hostBuilt`, and the object's constructor runs `buildHostAction` on the next
  activation before the alarm handler. A fallback alarm is armed by host
  construction and again before the Harness opens, so an eviction between
  arming and opening is recovered when the alarm fires
  (`crashRecoveredByAlarm`).
- **Failed alarm write.** `failAlarmWriteAction` models `onWake`'s rejected
  write: it empties the register and sets `alarmWriteFailed`, so the strict
  `alarmTracksWake` sees the lost wake. `abortAfterFailedWriteAction` resets
  the object, host construction re-arms the fallback, and the next alarm opens
  the Harness (`abortRecoveredByAlarm`). The failure injection is not in
  `step`; the tests and the audit file call it directly.
- **No host, no open.** An alarm that fires with no host memo only clears the
  register and records the refusal; it never opens a Harness
  (`noHostAlarmReached`).

## What it does not cover

- Storage internals (SQLite layout, transactions, entry encoding).
- Conversation plurality. The model opens `root` by construction; one host is
  one conversation, so two conversations are two hosts, not a modelled case.
- The busy/idle conversation protocol.
- Any second scheduler. There is none to model — all alarm writes share one
  serialized queue.
- The queue's implementation (promise chain versus semaphore); the model keeps
  only its ordering guarantee.
- Liveness. The invariants are safety properties; a crash before the fallback
  is armed leaves an object with no alarm, which is allowed by the model.
- A platform without `abort` (Rivet). `agentAlarm` re-arms the fallback after a
  recorded failed wake; `test/AgentHostSeam.test.ts` covers that path, but this
  model only arms the Cloudflare abort path.

## Why `alarmTracksWake` is not `alarm == alarmTime(wake, now)`

That was the first formulation, and the sampled check rejected it within two
states: the alarm register is an absolute time written at arm time, so once
`now` ticks, recomputing `alarmTime(wake, now)` no longer equals the stored
register. The property that actually holds — and that the host needs — is
stated without `now`:

- active: an alarm is always armed, and it is never later than a committed
  sleep;
- idle: the register is exactly the committed sleep, or clear when there is
  none.

`alarmConsistent` is that predicate. Do not "simplify" it back to the
recomputed equality; it cannot hold for an absolute register. The same
distinction is why `tickAction` leaves the register alone.

## Tests

`quint test` runs definitions whose names end in `Test`:

- `twoAcquiresShareOneHarnessTest` — arm, open, acquire twice; the Harness
  opened once and both calls share it.
- `crashBeforeOpenRecoversByAlarmTest` — arm, evict, rebuild the host the way
  the constructor does on wake, five ticks, alarm; the cold path opens root
  and records the recovery. Five ticks advance `now` by at least `HEARTBEAT`
  for every nondeterministic delta, so the assertion is not seed-dependent.
- `scopeCloseIsTerminalTest` — close the scope, then `step.fail()`: no action
  is enabled, no Harness is open, and the open counter is back to zero.
- `startWorkNeedsPreArmTest` — `startWorkAction` is disabled before a pre-arm.
- `preArmBeforeWorkTest` — after the pre-arm it runs and leaves an alarm and
  the pre-arm record behind.
- `failedAlarmWriteRecoversByAbortTest` — fail an alarm write, abort/restart,
  rebuild the host, advance past the fallback, then fire the alarm: the
  Harness reopens and the abort recovery is recorded.
- `alarmWithoutHostDoesNotOpenTest` — build a host, lose its memo while the
  alarm survives, advance past the alarm, then fire it: no Harness opens and
  the refusal is recorded.

Tests are randomized when an action contains `nondet`, so `quint test` samples
each one 10,000 times by default. The original mutations tried against the
suite (removing a scope guard; clearing the alarm on crash) still fail the
relevant test, so the cases are not vacuous.

## Running it

```sh
pnpm verify:seam
```

or individually, from the repository root:

```sh
pnpm exec quint typecheck quint/AgentHostSeam.qnt
pnpm exec quint typecheck quint/AgentHostSeamTest.qnt
pnpm exec quint run quint/AgentHostSeam.qnt --main=seam --max-steps 16 \
  --max-samples 10000 \
  --invariants memoizedHarness --invariants alarmTracksWake \
  --invariants scopeOwnsHarness --invariants workStartsPreArmed \
  --witnesses twoCallersShareHarness --witnesses crashRecoveredByAlarm \
  --witnesses scopeClosedReached --witnesses wakeRecommitted \
  --witnesses preArmedBeforeWork --witnesses noHostAlarmReached
pnpm exec quint test quint/AgentHostSeamTest.qnt
```

`pnpm verify:seam` runs the original core invariant/witness set from
`package.json`; the extra flags above are the fuller local check and can be
added to the same command. `abortRecoveredByAlarm` is not in the sampled
`step`: a failed write is injected by `failedAlarmWriteRecoversByAbortTest`,
where the abort/rebuild path is asserted directly.

`--witnesses` is deprecated in Quint 0.34 in favour of observations, but an
observation stops at the first trace that reaches it and cannot report a count
per witness. Counting all four in one run is what the reachability claim
needs, so the deprecated flag stays until observations can replace it.

## When to update

Before any change to `src/Cloudflare.ts`. If the host's behaviour changes on
purpose, change the model, the tests, and this README in the same change, then
the implementation. Never edit the model to match code you know is broken.

## Grammar facts (Quint 0.34)

Recorded so the next session does not rediscover them:

- `if (c) a else b` — there is no `then` keyword.
- Negation is the function `not(p)`, not a prefix operator.
- `const` declarations carry no value. Sentinels (`NO_SLEEP`, `NO_ALARM`) are
  module-level `val`s; the instance module at the bottom of the file gives the
  four real consts their values.
- `pure def`s may not read state variables. `now` is passed in explicitly
  (`mkWake(delta, active, now)`, `alarmTime(w, now)`).
- A `nondet x = …` binding ends bare (newline, no comma) and scopes only over
  the next conjunct. If two later lines use `x`, wrap them in `all { … }`.
- Every other conjunct is comma-separated, including the closing brace of a
  multiline record literal (`},`). Comma-conjuncts are independent
  expressions, which is why a `nondet` bound before a comma is not in scope
  after it.
- Cross-file imports need an explicit source: `import M(…).* from "./M"`.
  Without `from`, Quint imports the module only from the same file.
- In a `run`, `.then(assert(p))` does not typecheck after primed assignments:
  `then` requires the following action to carry the same update effect. Use
  `.expect(p)` to assert on the state an action left behind (it rolls that
  action back, so it ends the run), and `action.fail()` to assert that an
  action is disabled.
