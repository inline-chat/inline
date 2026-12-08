// Minimal OpenAI-compatible chat completions server with scripted replies,
// so a real `pi` can run turns without credentials.
//
// - last user text contains "use bash"  -> a bash tool call (`echo pi-bridge`)
// - last user text contains "Run `cmd`" -> a bash tool call running `cmd`
// - last message is a tool result        -> "Ran it: <output>"
// - last user text contains "slow"      -> streams slowly (for steer/stop tests)
// - last user text contains "tools?"    -> "tools: <declared tool names>"
// - otherwise                            -> "pong: <last user text>"
import http from "node:http";

const port = Number(process.env.PORT || 0);

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    return (m.content || []).filter((p) => p.type === "text").map((p) => p.text).join("\n");
  }
  return "";
}

function chunk(res, delta, finish = null) {
  const body = {
    id: "chatcmpl-fake",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: "fake",
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
  res.write(`data: ${JSON.stringify(body)}\n\n`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "fake-1" }] }));
    return;
  }
  let raw = "";
  for await (const part of req) raw += part;
  const body = JSON.parse(raw || "{}");
  const messages = body.messages || [];
  const last = messages[messages.length - 1] || {};
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const user = lastUserText(messages);
  if (last.role === "tool") {
    const out = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
    for (const word of `Ran it: ${out.trim()}`.split(/(?<= )/)) chunk(res, { content: word });
    chunk(res, {}, "stop");
  } else if (/tools\?/i.test(user)) {
    const names = (body.tools || []).map((tool) => tool.function?.name).filter(Boolean).sort();
    chunk(res, { content: `tools: ${names.join(",")}` });
    chunk(res, {}, "stop");
  } else if (/use bash/i.test(user) || /Run `[^`]+`/.test(user)) {
    const command = user.match(/Run `([^`]+)`/)?.[1] ?? "echo pi-bridge";
    chunk(res, { content: "Running a command." });
    chunk(res, {
      tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: "" } }],
    });
    chunk(res, { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ command }) } }] });
    chunk(res, {}, "tool_calls");
  } else {
    const slow = /slow/i.test(user);
    for (const word of `pong: ${user.split("\n").pop()}`.split(/(?<= )/)) {
      chunk(res, { content: word });
      if (slow) await sleep(400);
    }
    chunk(res, {}, "stop");
  }
  res.write("data: [DONE]\n\n");
  res.end();
});

server.listen(port, "127.0.0.1", () => {
  process.stdout.write(`${server.address().port}\n`);
});
