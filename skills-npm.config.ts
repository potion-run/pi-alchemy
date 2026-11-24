import { defineConfig } from "skills-npm";

/**
 * This repository is the package: its own `skills/` directory is only visible
 * as a dependency of `examples/cloudflare-chat`, so the scan walks the
 * workspace. The target is `universal` — the `.agents/skills` directory every
 * agent using the shared layout reads — so the checked-in link is one path, not
 * one vendor directory per developer's installed agent.
 */
export default defineConfig({
  recursive: true,
  agents: ["universal"],
});
