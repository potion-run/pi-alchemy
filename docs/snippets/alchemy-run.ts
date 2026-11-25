import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import { ChatWorker } from "./cloudflare-deploy.ts";

export default Alchemy.Stack(
  "Chat",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const worker = yield* ChatWorker;

    return { url: worker.url.as<string>() };
  }),
);
