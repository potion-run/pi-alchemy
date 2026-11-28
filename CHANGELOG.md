# `@potion.run/pi-alchemy`

## v0.0.1

The first release. The foundation: the `PiDurable` handle, the `AgentHost`
seam, the `MemoryHost` layer, and the tests that pin one conversation per host
and typed call failures. Since then: the Cloudflare and Rivet hosts, the
platform declarations, the published `AgentApi` and its clients, the formal
seam model, and the sandbox provider modules.

### &nbsp;&nbsp;&nbsp;🚨 Breaking Changes

- Declare Cloudflare agents in the Worker &nbsp;-&nbsp; by **nafees nazik** [<samp>(0b460)</samp>](https://github.com/potion-run/pi-alchemy/commit/0b46049)
- Run an app's own object routes as an HttpEffect &nbsp;-&nbsp; by **nafees nazik** [<samp>(4d920)</samp>](https://github.com/potion-run/pi-alchemy/commit/4d9202f)

### &nbsp;&nbsp;&nbsp;🚀 Features

- Init &nbsp;-&nbsp; by **nafees nazik** [<samp>(7b9a8)</samp>](https://github.com/potion-run/pi-alchemy/commit/7b9a805)
- Ship the Cloudflare host and the six DX layers &nbsp;-&nbsp; by **nafees nazik** [<samp>(5d1a8)</samp>](https://github.com/potion-run/pi-alchemy/commit/5d1a891)
- Add alchemy cloudflare chat example &nbsp;-&nbsp; by **nafees nazik** [<samp>(42cc1)</samp>](https://github.com/potion-run/pi-alchemy/commit/42cc161)
- Publish the agent api and port the chat example &nbsp;-&nbsp; by **nafees nazik** [<samp>(e250e)</samp>](https://github.com/potion-run/pi-alchemy/commit/e250eb6)
- Add named agent definitions and one-definition-per-host guard &nbsp;-&nbsp; by **nafees nazik** [<samp>(7de14)</samp>](https://github.com/potion-run/pi-alchemy/commit/7de1406)
- Add in-process, flat, and subset AgentApi clients &nbsp;-&nbsp; by **nafees nazik** [<samp>(97ffb)</samp>](https://github.com/potion-run/pi-alchemy/commit/97ffbf0)
- Add Agent.verify for deploy-time definition checks &nbsp;-&nbsp; by **nafees nazik** [<samp>(ecc03)</samp>](https://github.com/potion-run/pi-alchemy/commit/ecc038e)
- Add MemoryHost test controls for clock, timers, and read-only views &nbsp;-&nbsp; by **nafees nazik** [<samp>(342af)</samp>](https://github.com/potion-run/pi-alchemy/commit/342afac)
- Add CloudflareAgentObject Durable Object factory &nbsp;-&nbsp; by **nafees nazik** [<samp>(0c446)</samp>](https://github.com/potion-run/pi-alchemy/commit/0c4461c)
- Publish one-shot agent calls as a CLI and MCP server &nbsp;-&nbsp; by **nafees nazik** [<samp>(26a9d)</samp>](https://github.com/potion-run/pi-alchemy/commit/26a9d1a)
- Add an OpenAPI REST facade for one-shot agent calls &nbsp;-&nbsp; by **nafees nazik** [<samp>(496c5)</samp>](https://github.com/potion-run/pi-alchemy/commit/496c56d)
- Bridge durable agent spans to an Effect tracer &nbsp;-&nbsp; by **nafees nazik** [<samp>(59575)</samp>](https://github.com/potion-run/pi-alchemy/commit/59575ae)
- Deploy several agent classes from one Worker &nbsp;-&nbsp; by **nafees nazik** [<samp>(bf894)</samp>](https://github.com/potion-run/pi-alchemy/commit/bf894e5)
- Add a Rivet actor host for AgentHost &nbsp;-&nbsp; by **nafees nazik** [<samp>(e7cc1)</samp>](https://github.com/potion-run/pi-alchemy/commit/e7cc173)
- Serve agent live reads over a WebSocket &nbsp;-&nbsp; by **nafees nazik** [<samp>(c4594)</samp>](https://github.com/potion-run/pi-alchemy/commit/c4594b6)
- Add hibernating agent live reads and the examples ladder &nbsp;-&nbsp; by **nafees nazik** [<samp>(f0021)</samp>](https://github.com/potion-run/pi-alchemy/commit/f002187)
- Uypdate dx &nbsp;-&nbsp; by **nafees nazik** [<samp>(d66eb)</samp>](https://github.com/potion-run/pi-alchemy/commit/d66eba3)
- Authorize hibernating upgrades before accepting sockets &nbsp;-&nbsp; by **nafees nazik** [<samp>(3ebbb)</samp>](https://github.com/potion-run/pi-alchemy/commit/3ebbb4c)
- Alchemy-shaped AgentApi with protocol clients and middleware &nbsp;-&nbsp; by **nafees nazik** [<samp>(801f0)</samp>](https://github.com/potion-run/pi-alchemy/commit/801f0f3)
- Definition defaults, ask, transcript, story &nbsp;-&nbsp; by **nafees nazik** [<samp>(62732)</samp>](https://github.com/potion-run/pi-alchemy/commit/6273208)
- Merge another Api into the agent surface, structurally &nbsp;-&nbsp; by **nafees nazik** [<samp>(f38e0)</samp>](https://github.com/potion-run/pi-alchemy/commit/f38e0aa)
- Object layers, api route, memory object, rivet preset &nbsp;-&nbsp; by **nafees nazik** [<samp>(fdceb)</samp>](https://github.com/potion-run/pi-alchemy/commit/fdceb7a)
- Object layers and api route, memory object, rivet preset &nbsp;-&nbsp; by **nafees nazik** [<samp>(22459)</samp>](https://github.com/potion-run/pi-alchemy/commit/224591a)
- One way to reach a conversation &nbsp;-&nbsp; by **nafees nazik** [<samp>(ddd00)</samp>](https://github.com/potion-run/pi-alchemy/commit/ddd001f)
- The alchemy-first DX, merged &nbsp;-&nbsp; by **nafees nazik** [<samp>(db045)</samp>](https://github.com/potion-run/pi-alchemy/commit/db04539)
- One host contract, seam failpoints, and inspectable scripts &nbsp;-&nbsp; by **nafees nazik** [<samp>(235f7)</samp>](https://github.com/potion-run/pi-alchemy/commit/235f717)
- Add Foldkit client over AgentApi &nbsp;-&nbsp; by **nafees nazik** [<samp>(fc16e)</samp>](https://github.com/potion-run/pi-alchemy/commit/fc16e18)
- Add cloudflare-foldkit-chat example &nbsp;-&nbsp; by **nafees nazik** [<samp>(7bb80)</samp>](https://github.com/potion-run/pi-alchemy/commit/7bb803c)
- Accept any secret source, and declare from options &nbsp;-&nbsp; by **nafees nazik** [<samp>(dca36)</samp>](https://github.com/potion-run/pi-alchemy/commit/dca3640)
- Add effect-shaped fetch and fetcher clients to AgentApi &nbsp;-&nbsp; by **nafees nazik** [<samp>(a7b71)</samp>](https://github.com/potion-run/pi-alchemy/commit/a7b716e)
- Let a fetcher-backed client name the Api route &nbsp;-&nbsp; by **nafees nazik** [<samp>(eb304)</samp>](https://github.com/potion-run/pi-alchemy/commit/eb30462)
- Bind agents as tagged Durable Objects &nbsp;-&nbsp; by **nafees nazik** [<samp>(b5400)</samp>](https://github.com/potion-run/pi-alchemy/commit/b540066)
- Type the agent Durable Object binding &nbsp;-&nbsp; by **nafees nazik** [<samp>(3f3a4)</samp>](https://github.com/potion-run/pi-alchemy/commit/3f3a4cb)
- Add a live atoms client and hibernating chat transport &nbsp;-&nbsp; by **nafees nazik** [<samp>(7fad7)</samp>](https://github.com/potion-run/pi-alchemy/commit/7fad770)
- Add shared sandbox listing and polling watch &nbsp;-&nbsp; by **nafees nazik** [<samp>(9247b)</samp>](https://github.com/potion-run/pi-alchemy/commit/9247be9)
- Add a Foldkit coding agent with an E2B sandbox &nbsp;-&nbsp; by **nafees nazik** [<samp>(e4237)</samp>](https://github.com/potion-run/pi-alchemy/commit/e423722)
- Host the Api over a swappable agent platform &nbsp;-&nbsp; by **nafees nazik** [<samp>(742e0)</samp>](https://github.com/potion-run/pi-alchemy/commit/742e044)
- Authorize live upgrades before the Worker forwards them &nbsp;-&nbsp; by **nafees nazik** [<samp>(62da0)</samp>](https://github.com/potion-run/pi-alchemy/commit/62da01e)
- Forward app-owned object routes from AgentApi.serve &nbsp;-&nbsp; by **nafees nazik** [<samp>(576c0)</samp>](https://github.com/potion-run/pi-alchemy/commit/576c056)
- Split one-shot calls from live reads in one client &nbsp;-&nbsp; by **nafees nazik** [<samp>(1f318)</samp>](https://github.com/potion-run/pi-alchemy/commit/1f31884)
- Expose the conversation's environment on AgentSession &nbsp;-&nbsp; by **nafees nazik** [<samp>(1bf9b)</samp>](https://github.com/potion-run/pi-alchemy/commit/1bf9b87)
- Share the public session route shape &nbsp;-&nbsp; by **nafees nazik** [<samp>(9f577)</samp>](https://github.com/potion-run/pi-alchemy/commit/9f5777f)
- Resolve relative live socket URLs &nbsp;-&nbsp; by **nafees nazik** [<samp>(ab885)</samp>](https://github.com/potion-run/pi-alchemy/commit/ab88587)
- Expose the flat remote surface on the owned object class &nbsp;-&nbsp; by **nafees nazik** [<samp>(4e8e3)</samp>](https://github.com/potion-run/pi-alchemy/commit/4e8e35b)
- Adapt an owned object binding for AgentApi.serve &nbsp;-&nbsp; by **nafees nazik** [<samp>(7e0f8)</samp>](https://github.com/potion-run/pi-alchemy/commit/7e0f863)
- Add more property test &nbsp;-&nbsp; by **nafees nazik** [<samp>(3759a)</samp>](https://github.com/potion-run/pi-alchemy/commit/3759ab2)
- Route sessions through AgentRoutes and expose the sandbox lifecycle &nbsp;-&nbsp; by **nafees nazik** [<samp>(1a2b6)</samp>](https://github.com/potion-run/pi-alchemy/commit/1a2b664)
- Make the sandbox a provider module &nbsp;-&nbsp; by **nafees nazik** [<samp>(30847)</samp>](https://github.com/potion-run/pi-alchemy/commit/3084755)
- Portable sandbox images, an in-process provider, and workspace reset &nbsp;-&nbsp; by **nafees nazik** [<samp>(3dcff)</samp>](https://github.com/potion-run/pi-alchemy/commit/3dcff2a)
- Ask whether a conversation has a sandbox without creating one &nbsp;-&nbsp; by **nafees nazik** [<samp>(cf71f)</samp>](https://github.com/potion-run/pi-alchemy/commit/cf71f23)
- **example**: Port Foldkit chat to pi-durable-cloudflare &nbsp;-&nbsp; by **nafees nazik** [<samp>(cbc96)</samp>](https://github.com/potion-run/pi-alchemy/commit/cbc9614)
- **examples**: Run the coding-agent page without credentials &nbsp;-&nbsp; by **nafees nazik** [<samp>(2e6de)</samp>](https://github.com/potion-run/pi-alchemy/commit/2e6de60)

### &nbsp;&nbsp;&nbsp;🐞 Bug Fixes

- Harden the host and sandbox seams &nbsp;-&nbsp; by **nafees nazik** [<samp>(4ff00)</samp>](https://github.com/potion-run/pi-alchemy/commit/4ff00a0)
- Include middleware errors in AgentClientFailure &nbsp;-&nbsp; by **nafees nazik** [<samp>(57dda)</samp>](https://github.com/potion-run/pi-alchemy/commit/57dda11)
- Run the agent's fetch as the Durable Object bridge expects &nbsp;-&nbsp; by **nafees nazik** [<samp>(0aac6)</samp>](https://github.com/potion-run/pi-alchemy/commit/0aac62e)
- Make sandbox cleanup and cwd mutations reliable &nbsp;-&nbsp; by **nafees nazik** [<samp>(39e42)</samp>](https://github.com/potion-run/pi-alchemy/commit/39e425c)
- Watch symlinked directories without canonical paths &nbsp;-&nbsp; by **nafees nazik** [<samp>(36126)</samp>](https://github.com/potion-run/pi-alchemy/commit/3612639)
- Forward Rivet app sockets and reach onDefect from a failing watch &nbsp;-&nbsp; by **nafees nazik** [<samp>(eb07f)</samp>](https://github.com/potion-run/pi-alchemy/commit/eb07fd8)
- Run exec output, spawn failures, renames and watches the way each platform reports them &nbsp;-&nbsp; by **nafees nazik** [<samp>(6e0a8)</samp>](https://github.com/potion-run/pi-alchemy/commit/6e0a805)
- Type platform transport failures and cover the actor remote surface &nbsp;-&nbsp; by **nafees nazik** [<samp>(be07d)</samp>](https://github.com/potion-run/pi-alchemy/commit/be07d0e)
- Preserve typed watch failures over RPC &nbsp;-&nbsp; by **nafees nazik** [<samp>(8766e)</samp>](https://github.com/potion-run/pi-alchemy/commit/8766ec4)
- Include the conversation default model in the deploy-time lock &nbsp;-&nbsp; by **nafees nazik** [<samp>(3493f)</samp>](https://github.com/potion-run/pi-alchemy/commit/3493f35)
- Keep the workspace error message on a failed read &nbsp;-&nbsp; by **nafees nazik** [<samp>(17254)</samp>](https://github.com/potion-run/pi-alchemy/commit/17254e9)
- Close the seam gaps the audit models found &nbsp;-&nbsp; by **nafees nazik** [<samp>(61cae)</samp>](https://github.com/potion-run/pi-alchemy/commit/61caecc)
- Close the state-machine audit findings &nbsp;-&nbsp; by **nafees nazik** [<samp>(0b6f3)</samp>](https://github.com/potion-run/pi-alchemy/commit/0b6f39b)
- Resolve the package name from src and use Worker-declared globals &nbsp;-&nbsp; by **nafees nazik** [<samp>(de2d7)</samp>](https://github.com/potion-run/pi-alchemy/commit/de2d7bd)
- **example**: Trace the durable run with agentTelemetry &nbsp;-&nbsp; by **nafees nazik** [<samp>(6bcdc)</samp>](https://github.com/potion-run/pi-alchemy/commit/6bcdc74)
