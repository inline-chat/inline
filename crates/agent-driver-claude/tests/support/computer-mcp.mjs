// A stdio MCP server with one tool that looks (`snapshot`) and one that acts
// (`click`), named as Inline's computer use names them. It only writes each
// call to the file in its first argument.
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const log = process.argv[2];
const tool = (name, description, properties, readOnlyHint) => ({
  name,
  description,
  inputSchema: { type: "object", properties, required: Object.keys(properties) },
  annotations: { readOnlyHint },
});
const tools = [
  tool("snapshot", "Read the app's accessibility tree.", {}, true),
  tool("click", "Click an element by its ref.", { ref: { type: "string" } }, false),
];

const send = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  switch (method) {
    case "initialize":
      return send(id, {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "computer", version: "1.0.0" },
      });
    case "tools/list":
      return send(id, { tools });
    case "tools/call":
      appendFileSync(log, `${params.name}\n`);
      return send(id, { content: [{ type: "text", text: `${params.name}: done` }] });
    default:
      return send(id, {});
  }
});
