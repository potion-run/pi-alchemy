// oxlint-disable-next-line effecttsgo/node-builtin-import -- the opt-in test bootstraps the host Docker Swarm.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
/** The local control plane and pool the agent deployment test runs on. */
import * as RivetDocker from "@alchemy.run/rivet/Docker";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Str from "effect/String";

export const RIVET_CONTROL_PLANE_PORT = 16490;

export const RIVET_FRONT_PORT = 18490;

export const RivetCluster = RivetDocker.SwarmControlPlane("RivetAgent", {
  port: RIVET_CONTROL_PLANE_PORT,
});

export const RivetPool = RivetDocker.SwarmPool("AgentPool").pipe(Layer.provide(RivetCluster));

const run = promisify(execFile);

/** A local Docker swarm, initialized on first use. Opt-in tests own the host. */
export const ensureDockerSwarm = Effect.gen(function* () {
  const state = yield* Effect.promise(() =>
    run("docker", ["info", "--format", "{{.Swarm.LocalNodeState}}"]),
  );

  if (Str.trim(state.stdout) === "active") return;

  yield* Effect.promise(() => run("docker", ["swarm", "init"]));
});
