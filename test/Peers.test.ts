import type { CreateSandboxClient, DaytonaSandbox } from "@alchemy.run/daytona";
import type { E2BSandbox, SandboxesClient } from "@alchemy.run/e2b";
import { expectTypeOf, it } from "vitest";
import type {
  SandboxClient as DaytonaSandboxClient,
  SandboxHandle as DaytonaSandboxHandle,
} from "../src/Daytona.ts";
import type {
  SandboxClient as E2BSandboxClient,
  SandboxHandle as E2BSandboxHandle,
} from "../src/E2B.ts";

it("E2B's real client satisfies the adapter's structural view", () => {
  expectTypeOf<E2BSandbox>().toExtend<E2BSandboxHandle>();
  expectTypeOf<SandboxesClient>().toExtend<E2BSandboxClient>();
});

it("Daytona's real client satisfies the adapter's structural view", () => {
  expectTypeOf<DaytonaSandbox>().toExtend<DaytonaSandboxHandle>();
  expectTypeOf<CreateSandboxClient>().toExtend<DaytonaSandboxClient>();
});
