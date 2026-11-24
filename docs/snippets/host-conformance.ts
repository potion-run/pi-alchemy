import { describe, it } from "@effect/vitest";
import { HostConformance, MemoryHost } from "@potion.run/pi-alchemy";

describe("memory host", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    for (const testCase of HostConformance.hostConformance()) {
      it.effect(testCase.name, () => testCase.run);
    }
  });
});
