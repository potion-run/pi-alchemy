import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import DeployWorker from "./DeployWorker.ts";

/**
 * The scratch stack the deploy suite deploys and destroys: one alchemy Worker,
 * the Api, and the live route. The stage is the only isolation, so a pinned
 * `PI_ALCHEMY_DEPLOY_STAGE` reuses a stack.
 */
export default Alchemy.Stack(
  "PiAlchemyDeployTest",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const worker = yield* DeployWorker;

    return worker.url.as<string>();
  }),
);
