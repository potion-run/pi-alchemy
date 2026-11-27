# Glossary

Use these terms in code, errors, and documentation. A synonym is a bug in the vocabulary.

**Agent definition**

One `Agent.define(name, options)` value: the models, registry, settings, and default
agent change an agent runs with. It is platform-free and carries a `definitionId`
symbol, so a host can prove it is serving the same definition. One definition
per host.

**Host**

`AgentHost`: the platform seam that opens storage, owns the one Harness, wires
`onWake`, and closes the Harness when its scope closes. `MemoryHost` opens it in
process; `CloudflareHost` and `RivetHost` open it on the object that owns the
conversation. Hosts are peers: a capability in one and not another is a
finding unless the platform cannot express it.

**Host kernel**

The shared ceremony behind Cloudflare and Rivet: `agentHostLayer(key, platform)`
owns memoization, wake ordering, the fallback alarm, and the scope that closes
the Harness. A platform supplies storage, the single alarm, and typed error
wording. `agentAlarm` is what an object's `alarm()` delegates to.

**Seam**

The two halves of this package: `PiDurable` (reads the ambient `AgentHost`,
acquires the Harness, returns an `AgentHandle`) and the hosts that provide
`AgentHost`. Every change lands in one of them.

**Harness**

pi-durable's `Harness`: the durable conversation, registry, settings, and
scheduling engine. One host opens one Harness; wrap a call only when the
wrapper adds a typed failure or a durable guarantee.

**Conversation**

One durable transcript inside a Harness, identified by `ConversationId`. A host
opens `root`; `createConversation` and `forkConversation` add children to the
same Harness. The host's _root_ conversation is the one its platform instance
names, so a second tenant is a second host.

**Submission**

A durably admitted unit of input, a write, or a continue. Accepting one creates
an obligation to settle it. `wait` returns the settled record; `ask` submits an
answerable input, waits, and returns the answer entry.

**Entry**

One committed record in a conversation's transcript, with a `kind`, `data`, and
optional `model` content. Tests assert on committed entries, not on internal
calls.

**Draft**

The value a caller submits: `{ type: "input", content }`, `{ type: "write",
entry: { kind, data } }`, or `{ type: "continue" }`. The portable `AgentApi`
draft is the subset a browser or CLI may send.

**commandId**

A client-allocated id on a write or conversation command. It becomes the
submission's durable `requestId`, so a retry with the same id returns the first
result instead of creating a second one.

**requestId**

The durable id a submission is keyed by. It is the `commandId` the caller sent.

**Wake**

The Harness's answer to "does this agent need a running process now, and when is
the next sleep?" A wake is `{ active, at }`. `onWake` reports a changed wake;
`arm` hands the current wake to the platform before a call that can start work.

**Alarm**

The platform's one wakeup register. A Durable Object has one; a Rivet actor
schedules one. Every alarm write goes through the host kernel's serialized queue,
and the fallback alarm recovers an instance that evicted before its Harness
opened.

**Host conflict**

`AgentHostConflict`: a host that serves one definition was asked to serve a
different one. The registry and settings are Harness-wide, so the caller needs a
second host, object, or actor.

**Live reads**

The hibernating WebSocket transport (`hibernatingAgentLive`) for `AgentApi`
streams. It keeps only a small schema-versioned attachment, accepts through
`AgentLiveSockets`, and rebuilds the RPC server and its socket registry from
`all()` on wake. A host without sockets rejects `live` with `AgentLiveError`.

**Agent story**

`AgentStory.make(definition)` plus `given/when/replied/toolCalled/toolReplied/
rejected` steps. A story opens a fresh `MemoryHost`, runs one turn, and asserts on
the committed transcript. `Transcript.textOf`, `toolResultOf`, and `toolTextOf`
read entries without coupling a test to the model.

**Host conformance**

`HostConformance.hostConformance()` returns the runner-independent cases every
host must pass: one memoized Harness, one definition per host, the same
definition for every caller, anonymous first-wins, and other conversations.
Register them with the test runner you already use; a host that declares a
capability it lacks is the bug the suite exists to find.

**Host failpoint**

A test-only injection point in the host kernel (`HostFailpointLocations`). A
handler must defect, simulating a process death; the next activation over the
same storage and alarm must recover from committed state. It is not a production
error path.

**Sandbox policy**

`SandboxPolicy`: what an app asks of any sandbox provider — the idle rule
(`after` and `action`, `suspend` or `delete`) and the conversation's `cwd`. A
provider module turns it into its own create options; a policy the platform
cannot express is rejected, not ignored.

**Sandbox image**

`SandboxImage`: the portable filesystem a conversation boots from — exactly one
of `image` or `dockerfile`, optional `run` build steps, and an optional resource
name. A provider lowers it to its own template/snapshot and creates the policy
`cwd`; a base it cannot lower is a `SandboxCapabilityError`.

**Sandbox workspace**

The value a provider module returns: `env` (the definition's `ExecutionEnv`),
`providers` (the stack layer the composition root merges), and `cwd` (the
definition's `agent.cwd`). Swapping providers replaces the module that produces
it; the Worker and the definition do not change.

**Model**

A pi-ai provider/model reference, such as `{ provider: "openai", modelId: "..." }`.
Hosts never choose one; `Agent.define`'s `agent` or `Conversation.configure` does.

**Model lock**

`Agent.verify(definition)` / `Models.validate`: the deploy-time check that every
model reference and setting the definition names exists in the configured
catalog. It opens no host.

**Read-only host**

`MemoryHost({ readOnly: true })`: serves reads and rejects every write. A viewer
uses it; it is not a durable host.
