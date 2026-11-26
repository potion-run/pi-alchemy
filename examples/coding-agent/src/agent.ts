import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { createRegistry, defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { listWorkspace, workspaceTextOf } from "./workspace-listing.ts";
import { WORKSPACE_ROOT } from "./workspace-wire.ts";

/**
 * The model the conversation starts with. The Worker's catalog is the source
 * of truth; this reference only names one entry in it.
 */
export const DEFAULT_MODEL = { provider: "openai", modelId: "gpt-6-luna" } as const;

/**
 * The deploy-time catalog: pi-ai's OpenAI provider with no key yet. The stack
 * validates its settings while planning, and the Worker replaces it with
 * `Models.fromConfig` at runtime.
 */
export function codingCatalog() {
  const models = createModels();

  models.setProvider(openaiProvider());

  return models;
}

const listFilesTool = defineTool({
  name: "list_files",
  description:
    "List the workspace's files and directories. Paths are relative to the workspace root; directories end in `/`.",
  parameters: obj({ path: opt(str()) }),
  execute: async (args, api, context) => {
    const env = api.env;

    if (env === undefined) {
      return {
        output: [{ type: "text", text: "This conversation has no workspace attached." }],
        isError: true,
      };
    }

    const listed = await listWorkspace(env, args.path ?? WORKSPACE_ROOT, context);

    if (!listed.ok) {
      return {
        output: [{ type: "text", text: `Could not list the workspace: ${listed.error.message}` }],
        isError: true,
      };
    }

    const text = workspaceTextOf(listed.value);

    return {
      output: [
        {
          type: "text",
          text: listed.value.truncated ? `${text}\n(the listing was truncated)` : text,
        },
      ],
      details: { truncated: listed.value.truncated },
    };
  },
});

/**
 * The app's half of the agent: the coding tools pi-durable ships, a read-only
 * workspace listing, and the one section that explains the sandbox. The host
 * owns storage, the alarm, and recovery; the Worker supplies the sandbox
 * environment.
 */
const Coder = defineExtension({
  name: "coder",
  tools: [listFilesTool],
  sections: [
    section(
      "workspace",
      (input) =>
        "You are a coding agent working in a persistent Linux sandbox. The conversation's files and shell live in `" +
        (input.agent.cwd ?? WORKSPACE_ROOT) +
        "`, and they survive a host restart. Use `bash` to run commands, `read`/`write`/`edit` for files, and `list_files` to inspect the tree. Keep the workspace buildable, and report what you changed.",
      { tag: false },
    ),
  ],
});

/** The registry the Worker and the tests install: coding tools plus the app's extension. */
export function codingRegistry() {
  const registry = createRegistry();

  registry.install(CodingTools);
  registry.install(Coder);

  return registry;
}
