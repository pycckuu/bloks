import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startHarness } from "./helpers/server.ts";
import { waitFor } from "./helpers/turns.ts";

const secret = "stored_fixture_credential";
const fixture = [
  "#!" + process.execPath,
  'const { existsSync } = require("node:fs");',
  'const { join } = require("node:path");',
  'const { createInterface } = require("node:readline");',
  'const out = frame => process.stdout.write(JSON.stringify(frame) + "\\n");',
  'const gate = async name => { while (!existsSync(join(process.env.HOME, name))) await new Promise(resolve => setTimeout(resolve, 20)); };',
  'createInterface({ input: process.stdin }).on("line", async line => {',
  '  const { id, method } = JSON.parse(line);',
  '  if (id === undefined) return;',
  '  const reply = result => out({ jsonrpc: "2.0", id, result });',
  '  if (method === "initialize") return reply({ protocolVersion: 1 });',
  '  if (method === "session/new") return reply({ sessionId: "pi-test" });',
  '  if (method !== "session/prompt") return reply({});',
  '  const update = (sessionUpdate, toolCallId, extra) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "pi-test", update: { sessionUpdate, toolCallId, ...extra } } });',
  '  update("tool_call", "bash", { kind: "execute", title: "bash", status: "pending" });',
  '  update("tool_call_update", "bash", { title: "printf stored_fixtu", status: "pending" });',
  '  update("tool_call", "read", { kind: "read", title: "read", status: "pending" });',
  '  update("tool_call", "edit", { kind: "edit", title: "edit", status: "pending" });',
  '  update("tool_call", "first", { kind: "execute", title: "printf stored_fixture_credential", status: "in_progress" });',
  '  await gate("details");',
  '  update("tool_call_update", "bash", { status: "in_progress", title: "API_KEY=fixture_key printf ready" });',
  '  update("tool_call_update", "read", { status: "pending", rawInput: { path: " " }, locations: [{ path: "src/fixture.ts" }] });',
  '  update("tool_call_update", "read", { status: "in_progress" });',
  '  await gate("finish");',
  '  update("tool_call_update", "edit", { status: "failed", rawInput: { path: "example.txt", newText: "fixture_private_body" } });',
  '  update("tool_call_update", "bash", { status: "completed", rawOutput: "fixture_private_output" });',
  '  update("tool_call_update", "read", { status: "completed" });',
  '  update("tool_call_update", "first", { status: "completed" });',
  '  update("agent_message_chunk", undefined, { content: { type: "text", text: "Fixture finished." } });',
  '  reply({ stopReason: "end_turn" });',
  '});',
].join("\n");

test("Pi updates the original tool rows with redacted commands and paths", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-pi-activity-"));
  const data = join(home, ".bloks");
  const cli = join(home, "fake-pi-acp.cjs");
  mkdirSync(data);
  writeFileSync(cli, fixture, { mode: 0o755 });
  writeFileSync(join(data, "config.json"), JSON.stringify({
    instances: { "pi-test": { driver: "pi", config: { cli } } },
    secrets: { DEMO_CREDENTIAL: secret },
  }));
  const harness = await startHarness({ HOME: home, USERPROFILE: home, PI_ACP_PI_COMMAND: join(home, "no-pi") });
  t.after(async () => {
    await harness.stop();
    rmSync(home, { recursive: true, force: true });
  });
  const reader = (await harness.fetch("/api/events")).body!.getReader();
  const decoder = new TextDecoder();
  let sse = "";
  const reading = (async () => {
    for (;;) {
      const part = await reader.read();
      if (part.done) return;
      sse += decoder.decode(part.value, { stream: true });
    }
  })().catch(() => {});
  t.after(async () => { await reader.cancel().catch(() => {}); await reading; });
  const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });
  const start = async (name: string) => {
    const { bot } = await harness.json("/api/bots", post({ name }));
    await harness.json("/api/bots/" + bot.id, {
      method: "PATCH",
      body: JSON.stringify({ modelSelection: { instanceId: "pi-test", model: "auto" } }),
    });
    await harness.json("/api/bots/" + bot.id + "/messages", post({ text: "Show the Pi activity." }));
    return bot;
  };
  const bot = await start("Pi fixture");
  const other = await start("Parallel Pi fixture");
  const rows = async (id = bot.id): Promise<any[]> =>
    (await harness.json("/api/bots/" + id + "/messages?limit=100")).messages.filter((message: any) => message.tool);
  const started = (id: string) => waitFor(async () => {
    const current = await rows(id);
    return current.length === 4 ? current : null;
  });
  const [initial, otherInitial] = await Promise.all([started(bot.id), started(other.id)]);
  assert.ok(initial && otherInitial, "both conversations must start the same call IDs");
  assert.deepEqual(initial.map((row) => row.tool.name), ["bash", "read", "edit", "bash"]);
  assert.equal(initial[0].tool.command, undefined);

  writeFileSync(join(home, "details"), "");
  const withDetails = (id: string) => waitFor(async () => {
    const current = await rows(id);
    return current[1]?.tool.command ? current : null;
  });
  const [live, otherLive] = await Promise.all([withDetails(bot.id), withDetails(other.id)]);
  assert.ok(live && otherLive, "Pi must update both conversations despite reused call IDs");
  assert.deepEqual(otherLive.map((row) => row.id), otherInitial.map((row) => row.id));
  assert.equal(otherLive[0].tool.command, "API_KEY=[redacted] printf ready");
  assert.deepEqual(live.map((row) => row.id), initial.map((row) => row.id));
  assert.deepEqual(live.map((row) => row.tool.command), [
    "API_KEY=[redacted] printf ready", "read: src/fixture.ts", undefined, "printf [redacted]",
  ]);
  assert.ok(live.every((row) => row.tool.ok === undefined));
  assert.ok(await waitFor(() => sse.split("\n\n").some((frame) => {
    const line = frame.split("\n").find((part) => part.startsWith("data: "));
    if (!line || !line.endsWith("}")) return false;
    const event = JSON.parse(line.slice(6));
    return event.kind === "message.patch" && event.message.id === initial[0].id &&
      event.message.tool.command === "API_KEY=[redacted] printf ready";
  })), "the live stream must patch the initial message");
  const inFlight = JSON.parse(readFileSync(join(data, "turns-in-flight.json"), "utf8"));
  assert.equal(inFlight.find((entry: any) => entry.laneId === bot.threadId)?.tool, "API_KEY=[redacted] printf ready");

  writeFileSync(join(home, "finish"), "");
  const settled = await waitFor<any[]>(async () => {
    const current = await rows();
    return current.length === 4 && current.every((row: any) => row.tool.ok !== undefined) ? current : null;
  });
  assert.ok(settled);
  assert.deepEqual(settled.map((row) => row.id), initial.map((row) => row.id));
  assert.deepEqual(settled.map((row) => row.tool.ok), [true, true, false, true]);
  assert.equal(settled[2].tool.command, "edit: example.txt");

  const events = readFileSync(join(data, "events", bot.threadId + ".ndjson"), "utf8");
  const starts = events.trim().split("\n").map((line) => JSON.parse(line))
    .filter((event) => event.type === "item.started" && event.itemType === "tool");
  assert.equal(starts.length, 4);
  assert.equal(starts.find((event) => event.itemId === "read")?.paths, undefined);
  for (const value of ["stored_fixtu", "fixture_key", "fixture_private_body", "fixture_private_output"]) {
    assert.ok(!events.includes(value), "activity events must not contain " + value);
    assert.ok(!sse.includes(value), "the live stream must not contain " + value);
    assert.ok(!JSON.stringify(settled).includes(value), "activity rows must not contain " + value);
  }
});
