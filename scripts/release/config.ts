/**
 * Shared config for the release scripts.
 *
 * PI_ALCHEMY_REPO   `<owner>/<repo>` for changelog/release-note URLs. Defaults to
 *                this package's own repository, so a fork only sets it to get
 *                its own compare links.
 */
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as String from "effect/String";

export class InvalidRepo extends Schema.TaggedError<
  InvalidRepo,
  { readonly brand: unique symbol }
>()("InvalidRepo", {
  message: Schema.String,
}) {}

const defaultRepo = "potion-run/pi-alchemy";

/** `PI_ALCHEMY_REPO`, as `<owner>/<repo>`. */
export const repository = Effect.gen(function* () {
  const configured = yield* Config.String("PI_ALCHEMY_REPO").pipe(Config.withDefault(defaultRepo));
  const repo = String.trim(configured);

  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    return yield* InvalidRepo.make({
      message: `PI_ALCHEMY_REPO must be <owner>/<repo> (got: ${repo}). Fix: unset it to use ${defaultRepo}, or export PI_ALCHEMY_REPO=<owner>/<repo>.`,
    });
  }

  return repo;
});
