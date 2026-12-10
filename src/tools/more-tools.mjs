import { validateValue } from "../json-schema.mjs";
import { asToolResult } from "../tool-results.mjs";
import { TOOL_GROUPS } from "../tool-sets.mjs";

function groupOf(name) {
  return (
    Object.entries(TOOL_GROUPS).find(([, names]) =>
      names.includes(name),
    )?.[0] ?? null
  );
}

// The first sentence, ending at a period: descriptions use "?" inside
// glob syntax.
function firstSentence(text) {
  const match = text.match(/^.*?\.(\s|$)/s);
  return (match ? match[0] : text).trim();
}

// The tools MCP_BROWSER_TOOLS leaves out of the list are still there: this
// lists them, describes one, or calls one, so an agent can find and use a
// tool without every turn paying for its definition. run_steps and
// run_tabs steps can use them too.
export function moreToolsTool(hidden, advertise, withDefaultSession) {
  const lookup = (name) => {
    const tool = hidden.get(name);
    if (!tool) {
      throw new Error(
        `${name} is not one of the tools more_tools offers: ${Array.from(hidden.keys()).join(", ")}`,
      );
    }
    return tool;
  };
  return [
    "more_tools",
    {
      definition: {
        name: "more_tools",
        description:
          "Tools not listed here, to keep each turn small, for what no listed tool does: watching a page, drag, cookies, storage, request mocking, HAR, performance, and more. No arguments lists them and name describes one, changing nothing; name with arguments calls one, which may change or delete what that tool does; an unknown name fails with the list. They also work as run_steps steps.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "A tool from the list." },
            arguments: {
              type: "object",
              description: "Call the tool with these arguments.",
            },
          },
          additionalProperties: false,
        },
      },
      handler: async (args, options) => {
        if (args.name === undefined) {
          if (args.arguments !== undefined) {
            throw new Error("more_tools needs name to call a tool");
          }
          return {
            tools: Array.from(hidden, ([name, tool]) => ({
              name,
              group: groupOf(name),
              description: firstSentence(tool.definition.description),
            })),
            usage:
              'more_tools {"name":"set_network"} shows a tool\'s arguments; {"name":"set_network","arguments":{...}} calls it, as does a run_steps step.',
          };
        }
        const tool = lookup(args.name);
        if (args.arguments === undefined) {
          return {
            ...advertise(tool.definition),
            group: groupOf(args.name),
          };
        }
        const toolArgs = withDefaultSession(
          tool.definition.inputSchema,
          args.arguments,
        );
        validateValue(
          "arguments.arguments",
          toolArgs,
          tool.definition.inputSchema,
        );
        tool.validate?.(toolArgs);
        return tool.handler(toolArgs, options);
      },
      // A call's result is formatted as the tool itself would format it;
      // the list goes as one line per tool, which costs less than JSON.
      formatResult: (result, args) => {
        if (args.name !== undefined && args.arguments !== undefined) {
          return (lookup(args.name).formatResult ?? asToolResult)(
            result,
            args.arguments,
          );
        }
        if (args.name !== undefined) {
          return asToolResult(result);
        }
        const lines = result.tools.map(
          ({ name, group, description }) =>
            `${name} (${group}): ${description}`,
        );
        return {
          content: [
            { type: "text", text: [...lines, result.usage].join("\n") },
          ],
          structuredContent: result,
        };
      },
    },
  ];
}
