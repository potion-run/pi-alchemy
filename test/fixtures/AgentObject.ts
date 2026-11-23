/// <reference types="@cloudflare/workers-types" />

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createRegistry,
  defineExtension,
  defineTask,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { DurableObject } from "cloudflare:workers";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import { type AgentConfig, AgentHost } from "../../src/AgentHost.ts";
import { CloudflareAlarm, CloudflareHost } from "../../src/Cloudflare.ts";
import { Models } from "../../src/Models.ts";
import { PiDurable, type AgentHandle } from "../../src/PiDurable.ts";

export interface AgentObjectEnv {
  /** The secret an app reads from its environment to configure pi-ai. */
  readonly AGENT_API_KEY: string;
}

/** A note's text, or `null` because not every committed entry is a note with a text. */
const textOf = (data: EntryRecord["data"]): string | null => {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return null;

  const text = data["text"];

  return typeof text === "string" ? text : null;
};

/** The transcript view one RPC call returns: ids and note text, never Harness objects. */
export interface AgentObjectNote {
  readonly conversationId: number;
  readonly entries: ReadonlyArray<{ readonly kind: string; readonly text: string | null }>;
}

const Sleep = defineTask<{ at: number }, { phase: "wait" }, null>({
  name: "fixture.sleep",
  version: 1,
  initial: () => ({ phase: "wait" }),
  phases: {
    wait: (task, runtime, context) => runtime.sleepUntil(task.input.at, { phase: "wait" }, context),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

const registry = () => {
  const installed = createRegistry();
  installed.install(defineExtension({ name: "fixture", tasks: [Sleep] }));

  return installed;
};

const configFromKey = async (apiKey: string): Promise<AgentConfig> => {
  const models = await Effect.runPromise(
    Models.fromSecrets({
      providers: { anthropic: Effect.succeed(Redacted.make(apiKey)) },
    }),
  );

  return { models, registry: registry() };
};

/**
 * A Durable Object an app would deploy: the host layer built once for the
 * object's lifetime, and `alarm()` delegating to `CloudflareAlarm`.
 */
export class AgentObject extends DurableObject<AgentObjectEnv> {
  readonly #context: Promise<Context.Context<AgentHost>>;
  readonly #config: Promise<AgentConfig>;

  constructor(ctx: DurableObjectState, env: AgentObjectEnv) {
    super(ctx, env);

    this.#context = Effect.runPromise(
      Layer.buildWithScope(CloudflareHost(ctx), Scope.makeUnsafe()),
    );
    this.#config = configFromKey(env.AGENT_API_KEY);
  }

  async note(text: string): Promise<AgentObjectNote> {
    const agent = await this.#agent();

    await Effect.runPromise(
      agent.submit({ type: "write", entry: { kind: "app.note", data: { text } } }),
    );

    const entries = await Effect.runPromise(agent.entries());

    return {
      conversationId: agent.conversationId,
      entries: entries.map((entry) => ({ kind: entry.kind, text: textOf(entry.data) })),
    };
  }

  async sleepUntil(at: number): Promise<number> {
    const agent = await this.#agent();
    const conversation = await Effect.runPromise(
      Effect.promise(() => agent.harness.root(BACKGROUND_CONTEXT)),
    );

    await Effect.runPromise(
      Effect.promise(() =>
        conversation.commit(
          (tx) => tx.createTask(Sleep, { at }, { ownership: { kind: "conversation" } }),
          BACKGROUND_CONTEXT,
        ),
      ),
    );
    await Effect.runPromise(agent.resume);

    return agent.conversationId;
  }

  override async alarm(): Promise<void> {
    // The host layer owns the memo `CloudflareAlarm` reuses; wait for the
    // constructor's build before delegating, or a fast alarm sees no host.
    const [context, config] = await Promise.all([this.#context, this.#config]);

    await Effect.runPromise(CloudflareAlarm(this.ctx, config).pipe(Effect.provideContext(context)));
  }

  async #agent(): Promise<AgentHandle> {
    const [context, config] = await Promise.all([this.#context, this.#config]);

    return Effect.runPromise(
      Effect.gen(function* () {
        return yield* PiDurable({ models: config.models, registry: config.registry });
      }).pipe(Effect.provideContext(context)),
    );
  }
}

declare global {
  namespace Cloudflare {
    interface Env extends AgentObjectEnv {
      readonly AGENT_OBJECT: DurableObjectNamespace<AgentObject>;
    }
  }
}
