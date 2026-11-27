# Testing an agent

This repo's tests drive the public API against a real Harness. No test replaces
pi-durable with a mock, and no test asserts on this package's internals. The same
rule works for your app.

## Start with the real thing

One `MemoryHost` opens one Harness with one root conversation, and its scope
owns the Harness. Build it once per test. The credential-free example is
[`snippets/hello-agent.ts`](./snippets/hello-agent.ts): a definition, a
`MemoryHost`, and an `ask`.

`it.layer(MemoryHost(), { buildPerTest: true })` gives each test a fresh Harness;
the default shares one layer and leaks entries between tests.

Assert on what the Harness returns: a committed entry's `kind` and `data`, the
shared `conversationId`, the settled submission, or a typed failure. "The
function was called" is not an assertion.

## Control the clock and the timer

`MemoryHost` takes three options that make time-dependent tests deterministic:

- `now` fixes the clock the Harness reads, in epoch milliseconds. A sleeping
  task stores its deadline against it.
- `setTimer` replaces `setTimeout`. A fake records the callbacks, and the test
  fires them by hand.
- `readOnly` opens the Harness for reads only. A commit that writes rejects, and
  a read still works.

With no options it uses `Date.now`, `setTimeout`, and a read-write Harness.

## Script the model, not the runtime

`Agent.script(responses)` installs a faux provider whose script is consumed one
turn at a time. The definition's `agent` names the faux model, so a new
conversation starts on it. See
[`snippets/scripted-model.ts`](./snippets/scripted-model.ts).

Inspect the script after the turn:

- `models.pending()` — responses not yet consumed;
- `models.calls()` — provider calls made;
- `models.assertExhausted` — fails with `AgentModelError` when a response is
  left over.

An unconsumed response hides the turn your test expected. A scripted model proves
how the runtime handles a supplied response; it does not prove a real model will
choose that response. Test model quality with a live evaluation instead.

## Write a story for the turn under test

`AgentStory` is the shortest way to say "given this history, when this input,
then this answer". See [`snippets/testing.ts`](./snippets/testing.ts).

`AgentStory.make` opens a fresh `MemoryHost` per run, so a story needs no
`it.layer`. Use `given`/`givenEntries` for history, `when` for the turn under
test, and `replied`, `repliedWith`, `toolCalled`, `toolReplied`, or `rejected`
for the assertion. `steps.then` takes a custom assertion over the whole
`Transcript`.

## Prove a host's contract

A custom host can run the same cases the package's hosts run. See
[`snippets/host-conformance.ts`](./snippets/host-conformance.ts).

`HostConformance.hostConformance()` covers one memoized Harness, one definition
per host, the conflict on a second definition, anonymous first-wins, and another
conversation through `submitTo`/`entriesPage`. Declare `capabilities` only for a
host that genuinely cannot express one; the suite exists to find the host that
can and does not.

## Run the same contract on every transport

The published `AgentApi` is one language, so its behaviour must not depend on
whether a call arrives in process, over HTTP, or over a WebSocket. Drive the
same cases through each typed client and assert on what the client returns:

- `AgentApi.clientInProcess(agent)` for a tool or another agent;
- `AgentApi.clientHttp(url)` behind `agentApiHandler` for a Worker or server;
- `agentWebSocketClient(url, …)` for a hibernating browser socket.

The cases in `test/fixtures/ApiConformance.ts` are the reference: commit and
read back a write, settle a submission idempotently, create and fork with a
`commandId`, configure the conversation, map an unknown conversation to
`AgentApiError`, and open a live read with a snapshot. A transport that passes
only the first case has not implemented the language.

## Restart a host over its own storage

A durable host's central promise is that a new activation over the same storage
serves the same conversation. The crash section below proves the seam ordering
with failpoints; the host suites also reopen a real adapter:

1. open the host in a scope and commit a write and a sleeping task;
2. close the scope, which closes the Harness;
3. build a fresh host over the same Durable Object state (or the same Rivet
   actor database) and acquire again;
4. assert the committed transcript is intact and the alarm is armed at or
   before the committed sleep.

`test/Cloudflare.test.ts` and `test/Rivet.test.ts` carry these cases.
`test/CloudflareObject.runtime.test.ts` runs the same promise on Workerd: it
commits, evicts the object, wakes it, and reads the pre-eviction transcript
back. A restart that only shares a conversation id is not enough; the entries
must be the ones the first activation committed.

## Deploy the whole loop

The fakes prove the host; the dev suite proves the packaging. `pnpm test:deploy`
uses `@alchemy.run/test` with `dev: true` to boot
`test/deploy/fixtures/Stack.ts` in local workerd: one
`CloudflareAgentPlatform` yielded in the Worker init, the published Api, and the
live route. It writes and reads an entry, opens a live snapshot, and destroys the
local stage in `afterAll`. No credentials are needed.

`pnpm test:deploy:live` runs the same assertions against a real stage and is
opt-in: without `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, and
`OPENAI_API_KEY` it skips itself. Passive calls never reach the model, so the
OpenAI key only satisfies the Worker secret.

```sh
CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... OPENAI_API_KEY=... \
  pnpm test:deploy:live
```

`ALCHEMY_STAGE` pins the stage alchemy deploys to, and `NO_DESTROY=1` keeps the
deployed stack for inspection. The live suite destroys the stage before deploying
too, so an interrupted run is reclaimed. Keep the live set small: a deploy costs
minutes and a real account.

## Enforce a coverage floor

`pnpm test:coverage` measures the Node suite and fails below the floor in
`vitest.coverage.config.ts`. The Workerd suite runs in a different runtime and is
not merged into the report, so the floor is about the shared kernel, the Api, the
object core, and the sandbox adapters. Treat an uncovered branch in those modules
as a missing case, not as a threshold to lower.

## Crash a host on purpose

`HostFailpointLocations` names the seam steps where a process can die. A
`HostFailpointHandler` on an `AgentHostPlatform` defects at the chosen location;
the next activation over the same storage and alarm must recover from committed
state:

```ts docs/snippets/failpoint.ts#failpoint
export const crashOnAcquire = (base: AgentHostPlatform): AgentHostPlatform => ({
  ...base,
  failpoint: (location) =>
    location === "acquire:before-open" ? Effect.die(new Error("crash")) : Effect.void,
});
```

`test/AgentHostSeam.test.ts` is the reference: it crashes before open, after the
Harness opens, after the pre-work arm, and during a turn, then rebuilds the host
and fires the alarm. Assert that the committed transcript is unchanged and that a
second alarm does not duplicate a settled answer.

Failpoints live on the shared host kernel, so they cover `CloudflareHost`,
`RivetHost`, and any custom host built with `agentHostLayer`. `MemoryHost` owns
its own in-process implementation and has no alarm to crash; use the kernel
reference when you need to prove crash recovery.

## Keep sandbox tests opt-in

`pnpm test` is the credential-free gate. `pnpm test:e2e` runs the sandbox
adapters against real E2B and Daytona sandboxes and is skipped without
`E2B_API_KEY` / `DAYTONA_API_KEY`. There is no emulator; do not fake one into
the default suite.

`E2B_TEMPLATE` names the template alias (default `base`) and `E2B_TEMPLATE_ID`
names one by id, which skips the alias lookup a key may not be allowed to make.

The live suite runs the shared conformance contract, so a provider that cannot
express a case says so instead of passing it quietly. Daytona resolves a
symbolic link before its file API answers, so no entry can be reported as a link
and `openBinaryReader(…, { noFollow: true })` answers `not_supported`; the Daytona
suite drops the symlink cases (`liveCases(open, id, { symlinks: false })`) and the
adapter's `unsupportedNoFollow` states why. E2B and Daytona also both report a
program they could not start as exit 127, which is the one status the adapters
read as `spawn_error`.

## The package's own suites

Three more suites cover runtimes the Node suite cannot reach:

- `pnpm test:cloudflare` runs the Durable Object host and its live reads under
  Workerd, including an eviction that must keep the transcript.
- `pnpm verify:seam` model-checks the host seam in Quint.
- `pnpm test:coverage` fails below the floor in `vitest.coverage.config.ts`.

All three run in CI alongside every example.

The Rivet platform form is covered by `test/RivetPlatform.test.ts` for the
route options and the remote stream-error envelope, by
`test/RivetPlatform.form.test.ts` for the class Layer and pool registration, by
`test/RivetPlatform.gateway.test.ts` for a real actor record behind a local
fetch-RPC gateway, and by `examples/rivet-object` for the actor record itself.

`pnpm test:deploy:rivet` is the opt-in real deployment. Set `RIVET_DEPLOY=1`
to run it; it needs a Docker daemon, initializes a local Swarm on first use, and
deploys a real Rivet control plane, pool, and Docker front through
`alchemy-test`. Set `NO_DESTROY=1` to keep the scratch stack between runs. It
covers bundling, node connectivity, and a real WebSocket handshake that the
credential-free fakes cannot.
