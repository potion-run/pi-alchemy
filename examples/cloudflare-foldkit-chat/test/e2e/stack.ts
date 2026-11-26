import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createEmulator, type Emulator } from "emulate";

const exampleRoot = fileURLToPath(new URL("../../", import.meta.url));
const emulatorPort = 4014;
const stage = "foldkit-e2e";

let emulator: Emulator | undefined;
let dev: ChildProcess | undefined;

const stop = (child: ChildProcess | undefined): void => {
  if (child?.pid === undefined) return;

  try {
    // `alchemy dev` spawns workerd and Vite; signal the whole process group.
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // The process already exited.
    }
  }
};

const waitForHttp = async (url: string, timeoutMs: number): Promise<void> => {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });

      if (response.ok) {
        await response.body?.cancel();
        return;
      }
    } catch {
      // The dev server is still starting.
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error(`The app at ${url} did not answer within ${timeoutMs}ms`);
};

/**
 * The stack behind the browser suite: one emulate.dev AI server, then
 * `alchemy dev` bound to it. The URL is handed to the browser command through
 * the environment; the command drives the app in real Chrome.
 */
export async function setup(): Promise<void> {
  emulator = await createEmulator({ service: "ai", port: emulatorPort });

  try {
    const child = spawn(
      "pnpm",
      ["exec", "alchemy", "dev", "--no-input", "--stage", stage, "--log-level", "info"],
      {
        cwd: exampleRoot,
        detached: process.platform !== "win32",
        env: {
          ...process.env,
          OPENAI_API_KEY: "foldkit-e2e-key",
          PI_TEST_PROVIDER_BASE_URL: `${emulator.url}/v1`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    dev = child;

    const url = await new Promise<string>((resolve, reject) => {
      let output = "";
      const timeout = setTimeout(() => {
        reject(new Error(`alchemy dev did not report a URL:\n${output}`));
      }, 120_000);

      const read = (chunk: Buffer): void => {
        output += chunk.toString();
        const match = /ready at (https?:\/\/[^\s]+)/u.exec(output);

        if (match?.[1] === undefined) return;

        clearTimeout(timeout);
        resolve(match[1].replace(/\/+$/u, ""));
      };

      child.stdout?.on("data", read);
      child.stderr?.on("data", read);
      child.once("exit", (code) => {
        clearTimeout(timeout);
        reject(new Error(`alchemy dev exited with ${code}:\n${output}`));
      });
    });

    process.env.FOLDKIT_E2E_URL = url;
    await waitForHttp(url, 60_000);
  } catch (error) {
    stop(dev);
    dev = undefined;
    await emulator.close();
    emulator = undefined;
    throw error;
  }
}

export async function teardown(): Promise<void> {
  stop(dev);
  dev = undefined;
  await emulator?.close();
  emulator = undefined;
}
