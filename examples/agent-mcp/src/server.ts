import { createServer, type IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { agentApiHandler, MemoryHost, PiDurable } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import { Assistant } from "./agent.ts";

const bodyOf = async (request: IncomingMessage): Promise<Buffer | undefined> => {
  const chunks: Array<Buffer> = [];

  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  return chunks.length === 0 ? undefined : Buffer.concat(chunks);
};

/** One web `Request` from the Node request, with the body buffered; the CLI sends small JSON bodies. */
const requestOf = async (request: IncomingMessage): Promise<Request> => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  const headers = new Headers();

  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;

    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }

  return new Request(url, {
    method: request.method ?? "GET",
    headers,
    body: await bodyOf(request),
  });
};

const serve = (handler: (request: Request) => Promise<Response>, port: number) =>
  createServer((request, response) => {
    void (async () => {
      try {
        const answered = await handler(await requestOf(request));

        response.writeHead(answered.status, Object.fromEntries(answered.headers));

        if (answered.body === null) {
          response.end();
        } else {
          await pipeline(Readable.fromWeb(answered.body), response);
        }
      } catch (error) {
        console.error(error);

        if (!response.headersSent) response.writeHead(500);
        response.end();
      }
    })();
  }).listen(port, () => {
    console.log(`agent listening on http://localhost:${port}/api/agent`);
  });

/**
 * The long-lived process the CLI talks to. `MemoryHost` keeps the conversation
 * for this process only; a deployed host gives the same URL a durable one.
 */
const program = Effect.gen(function* () {
  const agent = yield* PiDurable(Assistant);
  const { handler } = agentApiHandler(agent, { path: "/api/agent" });
  const port = Number(process.env.AGENT_PORT ?? 8787);

  yield* Effect.acquireRelease(
    Effect.sync(() => serve(handler, port)),
    (server) => Effect.sync(() => server.close()),
  );

  yield* Effect.never;
});

Effect.runPromise(Effect.scoped(program.pipe(Effect.provide(MemoryHost())))).catch(
  (error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  },
);
