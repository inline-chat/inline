// A one-tool stdio MCP server (`ping`) for the Pi driver's live test.
import readline from "node:readline";

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  if (request.id === undefined) return;
  switch (request.method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          protocolVersion: request.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "echo", version: "1.0.0" },
        },
      });
      break;
    case "tools/list":
      send({
        jsonrpc: "2.0",
        id: request.id,
        result: { tools: [{ name: "ping", description: "Answers pong", inputSchema: { type: "object", properties: {} } }] },
      });
      break;
    case "tools/call":
      send({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: "pong" }] } });
      break;
    default:
      send({ jsonrpc: "2.0", id: request.id, result: {} });
  }
});
