import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import DeployWorker from "./DeployWorker.ts";

/**
 * The scratch stack the integration suites deploy and destroy. Local state
 * keeps the dev suite credential-free and makes the live suite's teardown
 * reclaim exactly what its own run created.
 */
export default Alchemy.Stack(
  "PiAlchemyDeployTest",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const worker = yield* DeployWorker;

    return { url: worker.url.as<string>() };
  }),
);
