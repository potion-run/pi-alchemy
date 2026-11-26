import { createEmulator, type Emulator } from "emulate";

/**
 * The suite's OpenAI stand-in. Workerd cannot host emulate.dev (it is a Node
 * server), so Vitest's main process starts it once on a fixed loopback port and
 * the Miniflare binding points the agent's provider at it. No test needs an
 * OpenAI account, and the prompt echo is deterministic.
 */
let emulator: Emulator | undefined;

export async function setup(): Promise<void> {
  emulator = await createEmulator({ service: "ai", port: 4014 });
}

export async function teardown(): Promise<void> {
  await emulator?.close();
  emulator = undefined;
}
