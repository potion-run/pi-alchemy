import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import AssistantWorker from "./src/worker.ts";

/**
 * One alchemy Worker, and nothing else. The agent's Durable Object class is
 * declared inside the Worker's init (`src/worker.ts`), so this stack never
 * names a class, a namespace binding, a migration, or a compatibility setting.
 */
export default Alchemy.Stack(
  "PiDurableCloudflareObject",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const worker = yield* AssistantWorker;

    return { url: worker.url.as<string>() };
  }),
);
