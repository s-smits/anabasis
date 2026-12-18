import { Type } from "typebox";
import type { AgentTool } from "../agent/session.ts";
import { ending, text, tool } from "./answer.ts";

export function sendMessage<const Target extends string>(options: {
  readonly recipients: readonly [Target, ...Target[]];
  readonly description: string;
  readonly deliver: (to: Target, message: string) => void | Promise<void>;
  readonly finish?: boolean;
}): AgentTool {
  const { recipients, deliver } = options;
  return tool({
    name: "send_message",
    description: options.description,
    parameters: Type.Object({
      to: Type.Optional(
        Type.Union(
          recipients.map((name) => Type.Literal(name)),
          { default: recipients[0] },
        ),
      ),
      message: Type.String({ pattern: "\\S" }),
    }),
    execute: async ({ to = recipients[0], message }) => {
      await deliver(to, message.trim());
      const result = text("Message submitted.");
      return options.finish === true ? ending(result) : result;
    },
  });
}
