import { createRegistry, defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { listWorkspace, workspaceTextOf } from "./workspace-listing.ts";

/**
 * The model the conversation starts with. The Worker's catalog is the source of
 * truth, so the pickable list lives in `models.ts` beside it.
 */
export { DEFAULT_MODEL } from "./models.ts";

/** What a workspace failure that never reached a mutation says to the model. */
const NO_WORKSPACE = "Nothing ran; retrying is safe.";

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
        diagnostics: [
          { severity: "warn" as const, code: "workspace-not-started", message: NO_WORKSPACE },
        ],
      };
    }

    const listed = await listWorkspace(env, args.path ?? ".", context);

    if (!listed.ok) {
      return {
        output: [{ type: "text", text: `Could not list the workspace: ${listed.error.message}` }],
        isError: true,
        diagnostics: [
          { severity: "warn" as const, code: "workspace-not-started", message: NO_WORKSPACE },
        ],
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
        "You are a coding agent working in a persistent Linux sandbox. The conversation's files and shell live in " +
        (input.agent.cwd === undefined ? "the workspace root" : `\`${input.agent.cwd}\``) +
        ", and they survive a host restart. Use `bash` to run commands, `read`/`write`/`edit` for files, and `list_files` to inspect the tree. Keep the workspace buildable, and report what you changed. " +
        "A failed workspace result with the diagnostic `workspace-not-started` means nothing ran, so retrying is safe. " +
        "Any other workspace failure means a command or write may have started, so inspect the workspace before retrying a mutation.",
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
