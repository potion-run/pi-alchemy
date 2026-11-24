import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { Agent, AgentStory } from "@potion.run/pi-alchemy";

const models = Agent.script([fauxAssistantMessage([fauxText("I checked the note.")])]);

const Assistant = Agent.define("Assistant", {
  models,
  agent: { model: { provider: "faux", modelId: "faux-1" } },
});

const story = AgentStory.make(Assistant, { models });

export const run = story(
  AgentStory.given({
    type: "write",
    entry: { kind: "app.note", data: { text: "history" } },
  }),
  AgentStory.when("What did I write?"),
  AgentStory.replied("I checked the note."),
);
