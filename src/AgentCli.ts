/* oxlint-disable effecttsgo/unstable-api-usage -- effect/cli and effect/rpc are this module's contract: the CLI is generated from the agent's published RPC group. effect is pinned exactly, so the adapter moves with it. */
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, enfect/prefer-option-over-null -- this module erases each call's payload and success type only after the RPC codec decoded it at the boundary; the erased shapes are what one generated command handler has to accept. */
import * as Arr from "effect/Array";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import type * as Headers from "effect/http/Headers";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as SchemaAST from "effect/SchemaAST";
import type * as Scope from "effect/Scope";
import {
  AgentApi,
  AgentApiDescriptions,
  type AgentClient,
  type AgentClientFailure,
  type AgentRpcs,
  type AgentApiTag,
} from "./AgentApi.ts";
import { AgentApiConfigError } from "./Errors.ts";

/**
 * A command line for one `AgentApi` URL: one subcommand per exposed call that
 * returns once, run as a client of the deployed Api over its HTTP protocol.
 * Live reads stay on `AgentApi`'s own clients. Not part of the barrel: an app
 * that builds no CLI never loads `effect/cli`.
 */

export interface AgentCliOptions<E = never, R = never> {
  /** The calls to give subcommands, by name. Nothing is exposed unless it is listed. */
  readonly expose: ReadonlyArray<AgentApiTag>;
  /** The root command's name. Default: `agent`. */
  readonly name?: string;
  /** The root command's help text. */
  readonly description?: string;
  /** Headers sent with every call, read once per call. */
  readonly headers?: Headers.Input | Effect.Effect<Headers.Input, E, R>;
}

/** The command-line name of a call: `Submission.status` → `submission-status`. */
export const kebab = (name: string): string =>
  name
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- effect/String.replace accepts a string replacement, and kebab-case needs a regex replacer.
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- effect/String.replace accepts a string replacement, and acronym splitting needs a regex replacer.
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- effect/String.replace accepts a string replacement; the character class is the CLI name contract.
    .replace(/[\s_.]+/g, "-")
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the chain must stay one expression; this is the same native operation effect/String.toLowerCase delegates to.
    .toLowerCase();

const RESERVED = new Set(["json", "help", "version", "wizard", "completions", "log-level"]);

/** The one-shot tags: every call whose success is not a stream. */
export type AgentOneShotTag = Exclude<
  AgentApiTag,
  "Conversation.watch" | "Activity.watch" | "Conversations.watch"
>;

const oneShot = (rpc: Rpc.AnyWithProps): boolean => !RpcSchema.isStreamSchema(rpc.successSchema);

const oneShotTags = (): ReadonlyArray<string> =>
  Arr.map(
    Arr.filter(Arr.fromIterable(AgentApi.group.requests.values()), oneShot),
    (rpc) => rpc._tag,
  );

const rpcOf = (tag: AgentApiTag): Rpc.AnyWithProps | undefined =>
  // SAFETY: every value in `AgentApi.group.requests` is a constructed RPC with its payload and success schemas; the group's map type erases that.
  AgentApi.group.requests.get(tag) as Rpc.AnyWithProps | undefined;

/** The exposed calls, or a construction failure that names what a CLI can expose. */
const selectedOf = (
  surface: string,
  expose: ReadonlyArray<AgentApiTag>,
): ReadonlyArray<Rpc.AnyWithProps> => {
  const oneShots = oneShotTags();

  const streams = Arr.filter(
    Arr.fromIterable(AgentApi.group.requests.values()),
    (rpc) => !oneShot(rpc),
  );

  const streamTags = new Set(Arr.map(streams, (rpc) => rpc._tag));

  const invalid = Arr.filter(expose, (tag) => {
    const rpc = rpcOf(tag);

    return rpc === undefined || !oneShot(rpc);
  });

  if (invalid.length > 0) {
    const what = Arr.map(invalid, (tag) =>
      streamTags.has(tag) ? `"${tag}" (a stream)` : `"${tag}"`,
    );

    throw AgentApiConfigError.make({
      message: `The agent ${surface} cannot expose ${Arr.join(what, ", ")}. It publishes only calls that return once, and ${Arr.join(
        Arr.map(oneShots, (tag) => `"${tag}"`),
        ", ",
      )} are the one-shot calls of AgentApi. Fix: list those tags in \`expose\`, or use AgentApi's own client for streams.`,
      cause: new Error(`Not one-shot AgentApi calls: ${Arr.join(invalid, ", ")}`),
    });
  }

  return Arr.filter(
    Arr.map(expose, (tag) => rpcOf(tag)),
    (rpc): rpc is Rpc.AnyWithProps => rpc !== undefined,
  );
};

type FieldKind =
  | { readonly kind: "string" }
  | { readonly kind: "number" }
  | { readonly kind: "boolean" }
  | { readonly kind: "choice"; readonly literals: ReadonlyArray<string> }
  | { readonly kind: "json" };

interface Field {
  readonly name: string;
  readonly flag: string;
  readonly kind: FieldKind;
  readonly required: boolean;
}

const membersOf = (ast: SchemaAST.AST): ReadonlyArray<SchemaAST.AST> =>
  SchemaAST.isUnion(ast) ? Arr.flatMap(ast.types, membersOf) : [ast];

/** A string, a number, a boolean or literals takes a typed flag; anything else its JSON. */
const kindOf = (ast: SchemaAST.AST): FieldKind => {
  const members = Arr.filter(membersOf(ast), (member) => !SchemaAST.isUndefined(member));

  if (members.length === 1) {
    const member = members[0];

    if (member !== undefined) {
      if (SchemaAST.isString(member)) return { kind: "string" };

      if (SchemaAST.isNumber(member)) return { kind: "number" };

      if (SchemaAST.isBoolean(member)) return { kind: "boolean" };
    }
  }

  const literals = Arr.flatMap(members, (member) =>
    SchemaAST.isLiteral(member) && Predicate.isString(member.literal) ? [member.literal] : [],
  );

  return members.length > 0 && literals.length === members.length
    ? { kind: "choice", literals }
    : { kind: "json" };
};

const fieldsOf = (tag: string, rpc: Rpc.AnyWithProps): ReadonlyArray<Field> => {
  const ast = SchemaAST.toEncoded(rpc.payloadSchema.ast);

  if (!SchemaAST.isObjects(ast)) return [];

  const seen = new Map<string, string>();

  return Arr.flatMap(ast.propertySignatures, (property) => {
    const name = String(property.name);
    const flag = kebab(name);
    const taken = seen.get(flag);

    if (RESERVED.has(flag) || taken !== undefined) {
      throw AgentApiConfigError.make({
        message: `The agent CLI cannot give ${tag}'s "${name}" a \`--${flag}\` flag. ${
          taken === undefined ? "The CLI reserves that flag" : `"${taken}" already uses it`
        }, and two meanings for one flag would silently drop one. Fix: rename the payload field.`,
        cause: new Error(`Flag conflict for ${tag}.${name}: --${flag}`),
      });
    }

    seen.set(flag, name);

    return [
      {
        name,
        flag,
        kind: kindOf(property.type),
        required: !SchemaAST.isOptional(property.type),
      },
    ];
  });
};

const flagOf = (field: Field): Flag.Flag<Option.Option<unknown>> => {
  let base: Flag.Flag<unknown>;

  switch (field.kind.kind) {
    case "string":
      base = Flag.String(field.flag);
      break;
    case "number":
      base = Flag.Finite(field.flag);
      break;
    case "boolean":
      base = Flag.Boolean(field.flag);
      break;
    case "choice":
      base = Flag.Literals(field.flag, field.kind.literals);
      break;
    case "json":
      base = Flag.String(field.flag).pipe(Flag.withMetavar("json"));
      break;
  }

  const help = Arr.join(
    Arr.filter(
      [
        field.kind.kind === "json" ? "A JSON value." : undefined,
        field.required ? "Required." : undefined,
      ],
      (part): part is string => part !== undefined,
    ),
    " ",
  );

  return base.pipe(
    (flag) => (help === "" ? flag : Flag.withDescription(flag, help)),
    Flag.optional,
  );
};

/** A JSON flag's value, or the text itself when it is not JSON. */
const parseValue = (text: string): unknown => {
  try {
    // SAFETY: a successful parse is JSON; a failure is caught below and the text itself is the flag value.
    // oxlint-disable-next-line effecttsgo/global-json -- a flag may carry a plain string (`--command-id abc`), so a failed parse must fall back to the text instead of failing the run.
    return JSON.parse(text);
  } catch {
    return text;
  }
};

const messageOf = (error: unknown): string => {
  for (let at = error, depth = 0; at !== undefined && depth < 5; depth++) {
    // SAFETY: `error` is an unknown thrown value narrowed through its message/reason/cause chain; every read is optional.
    const { message, reason, cause } = at as {
      message?: unknown;
      reason?: { message?: unknown; cause?: unknown };
      cause?: unknown;
    };

    const own = Arr.findFirst(
      [reason?.message, message],
      (candidate): candidate is string =>
        Predicate.isString(candidate) &&
        // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the trim only rejects a blank message; a non-blank trimmed value is not the value returned.
        candidate.trim() !== "",
    );

    if (Option.isSome(own)) return own.value;

    at = reason?.cause ?? cause;
  }

  return String(error);
};

const userError = (message: string, cause?: unknown) =>
  CliError.UserError.make({ cause: cause ?? message, userMessage: message });

const callOf = <Rpcs extends Rpc.Any = AgentRpcs>(
  client: AgentClient<Rpcs>,
  tag: AgentOneShotTag,
  payload: unknown,
  headers: Headers.Input | undefined,
): Effect.Effect<unknown, AgentClientFailure<Rpcs>> => {
  // SAFETY: every one-shot tag is a call on the concrete agent client; the cast only erases the per-tag payload and success types and widens the failure channel to the Api's middleware errors.
  const call = client as unknown as (
    tag: AgentOneShotTag,
    payload: unknown,
    options?: { readonly headers?: Headers.Input },
  ) => Effect.Effect<unknown, AgentClientFailure>;

  // SAFETY: `selectedOf` admitted only one-shot tags, and the flat client validates the payload against the tag's own schema; erasing the per-tag success type lets one handler print or return any of them.
  return call(
    tag,
    payload as never,
    headers === undefined ? undefined : { headers },
  ) as Effect.Effect<unknown, AgentClientFailure<Rpcs>>;
};

const commandOf = <E, R, RConnect, Rpcs extends Rpc.Any = AgentRpcs>(
  connect: Effect.Effect<AgentClient<Rpcs>, never, RConnect | Scope.Scope>,
  tag: AgentOneShotTag,
  rpc: Rpc.AnyWithProps,
  options: AgentCliOptions<E, R>,
): Command.Command<
  string,
  unknown,
  {},
  CliError.UserError | E,
  R | Exclude<RConnect, Scope.Scope>
> => {
  const fields = fieldsOf(tag, rpc);
  const config: Record<string, Flag.Flag<Option.Option<unknown>>> = {};

  Arr.forEach(fields, (field) => {
    config[field.name] = flagOf(field);
  });

  const handler = (parsed: Record<string, Option.Option<unknown>>) =>
    Effect.scoped(
      Effect.gen(function* () {
        // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- the keys are exactly this RPC's payload fields, and the flat client decodes the object against that RPC's schema.
        const payload: Record<string, unknown> = {};

        for (const field of fields) {
          const value = parsed[field.name];

          if (value === undefined) continue;

          if (Option.isNone(value)) {
            if (field.required) {
              return yield* userError(
                `The agent CLI needs \`--${field.flag}\` for ${tag}. The call's payload marks that field required. Fix: pass \`--${field.flag}\` with a ${field.kind.kind === "json" ? "JSON" : field.kind.kind} value.`,
              );
            }

            continue;
          }

          // SAFETY: `flagOf` types a JSON field as a string flag, so its parsed value is a string when the option is present.
          const decoded = value.value as string;

          payload[field.name] = field.kind.kind === "json" ? parseValue(decoded) : value.value;
        }

        const headers =
          options.headers === undefined
            ? undefined
            : Effect.isEffect(options.headers)
              ? yield* options.headers
              : options.headers;

        const client = yield* connect;

        const body = fields.length === 0 ? undefined : payload;

        const call = callOf<Rpcs>(client, tag, body, headers);

        const outcome = yield* call.pipe(
          Effect.map((value) => ({ ok: true as const, value })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
        );

        if (!outcome.ok) {
          // oxlint-disable-next-line effecttsgo/global-json-in-effect -- stderr is a CLI text sink, so the Api failure is printed as its wire JSON.
          yield* Console.error(JSON.stringify(outcome.error, null, 2));

          return yield* userError(`${tag} failed. ${messageOf(outcome.error)}`, outcome.error);
        }

        // oxlint-disable-next-line effecttsgo/global-json-in-effect -- stdout is a CLI text sink, so the success is printed as JSON.
        yield* Console.log(JSON.stringify(outcome.value, null, 2));
      }),
    );

  // SAFETY: `config` was built from the same field names `handler` reads, and oxlint cannot carry Command.Config inference through a computed record.
  return Command.make(kebab(tag), config, handler as never).pipe(
    Command.withDescription(AgentApiDescriptions[tag]),
  ) as Command.Command<
    string,
    unknown,
    {},
    CliError.UserError | E,
    R | Exclude<RConnect, Scope.Scope>
  >;
};

/**
 * An Effect CLI command for one `AgentApi` URL: each exposed one-shot call is a
 * subcommand in kebab-case (`Submission.status` → `submission-status`), each
 * payload field is a flag in kebab-case (`--conversation-id`, `--command-id`),
 * and the result is printed to stdout as JSON.
 *
 * A non-primitive field takes its JSON (`--draft '{"type":"write",...}'`). A
 * stream tag in `expose` fails construction with `AgentApiConfigError`, naming
 * the one-shot calls, so a live read is never silently dropped.
 *
 * **Example:** A CLI for a deployed agent
 * ```typescript
 * const cli = agentCli(AgentApi.clientHttp("https://app.example/api/agent"), {
 *   expose: ["Submit", "Entries.list", "Conversations.list"],
 *   headers: { authorization: `Bearer ${token}` },
 * });
 *
 * Command.run(cli, { version: "1.0.0" });
 * // $ agent submit --conversation-id 1 --draft '{"type":"write","entry":{"kind":"app.note"}}'
 * // $ agent entries-list --conversation-id 1 --take 20
 * ```
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the connect effect names the Api the CLI talks to; a pipeable form would make it the `this`, not a value.
export const agentCli = <E = never, R = never, RConnect = never, Rpcs extends Rpc.Any = AgentRpcs>(
  connect: Effect.Effect<AgentClient<Rpcs>, never, RConnect | Scope.Scope>,
  options: AgentCliOptions<E, R>,
): Command.Command<
  string,
  unknown,
  {},
  CliError.UserError | E,
  R | Exclude<RConnect, Scope.Scope>
> => {
  const selected = selectedOf("CLI", options.expose);
  const name = options.name ?? "agent";

  const commands = Arr.map(selected, (rpc) => {
    // SAFETY: `selectedOf` returned only one-shot RPCs, so its tag is one of `AgentOneShotTag`.
    const tag = rpc._tag as AgentOneShotTag;
    // SAFETY: `selectedOf` reads constructed RPCs from `AgentApi.group.requests`; the group's map type only erased their schema fields.
    const constructed = rpc as Rpc.AnyWithProps;

    return commandOf(connect, tag, constructed, options);
  });

  // SAFETY: a subcommand list is the one place the CLI's precise command type cannot be inferred, and every command was built by `commandOf`.
  const root =
    commands.length === 0
      ? Command.make(name)
      : Command.make(name).pipe(Command.withSubcommands(commands as never));

  // SAFETY: `root` is the generated command tree; the cast only widens its handler error to the declared `E`.
  return (
    options.description === undefined ? root : Command.withDescription(root, options.description)
  ) as Command.Command<
    string,
    unknown,
    {},
    CliError.UserError | E,
    R | Exclude<RConnect, Scope.Scope>
  >;
};
