// tests/codex-client.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const run = promisify(execFile);
const CLIENT = fileURLToPath(new URL("../scripts/codex-client.mjs", import.meta.url));
const FAKE = fileURLToPath(new URL("./fake-app-server.mjs", import.meta.url));

function tmp(name) { return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cc-")), name); }
function fakeEnv(extra = {}) {
  return { ...process.env, CODEX_COLLAB_COMMAND: process.execPath, CODEX_COLLAB_ARGS: JSON.stringify([FAKE]), ...extra };
}

test("turn writes threadId and text to --out", async () => {
  const promptFile = tmp("p.txt"); fs.writeFileSync(promptFile, "hi");
  const out = tmp("o.json");
  await run(process.execPath, [CLIENT, "turn", "--sandbox", "read-only", "--prompt-file", promptFile, "--out", out],
    { env: fakeEnv({ FAKE_TURN_TEXT: "answer" }) });
  const res = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(res.text, "answer");
  assert.match(res.threadId, /^thread-/);
});

test("turn with --schema parses structured output", async () => {
  const promptFile = tmp("p.txt"); fs.writeFileSync(promptFile, "hi");
  const schema = tmp("s.json"); fs.writeFileSync(schema, '{"type":"object"}');
  const out = tmp("o.json");
  await run(process.execPath, [CLIENT, "turn", "--sandbox", "read-only", "--prompt-file", promptFile, "--schema", schema, "--out", out],
    { env: fakeEnv({ FAKE_STRUCTURED: '{"stance":"yes"}' }) });
  const res = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.deepEqual(res.structured, { stance: "yes" });
});

test("turn normalizes the schema for STRICT mode before sending it to Codex", async () => {
  // Real Codex rejects our on-disk schemas with 400 invalid_json_schema; the
  // client must hand the app-server a normalized copy, not the raw file.
  const promptFile = tmp("p.txt"); fs.writeFileSync(promptFile, "hi");
  const schema = tmp("s.json");
  fs.writeFileSync(schema, JSON.stringify({
    version: "3.0.0", type: "object", additionalProperties: false, required: ["a"],
    properties: { a: { type: "string" }, b: { type: "number", minimum: 0 } },
  }));
  const out = tmp("o.json");
  await run(process.execPath, [CLIENT, "turn", "--sandbox", "read-only", "--prompt-file", promptFile, "--schema", schema, "--out", out],
    { env: fakeEnv({ FAKE_ECHO_SCHEMA: "1" }) });
  const sent = JSON.parse(fs.readFileSync(out, "utf8")).structured;
  assert.ok(!("version" in sent), "non-standard version keyword must be dropped");
  assert.deepEqual(sent.required, ["a", "b"], "every property key must be required");
  assert.deepEqual(sent.properties.b, { type: ["number", "null"], minimum: 0 }, "optional prop nullable, range constraint preserved");
});

test("check reports ok against a working server", async () => {
  const out = tmp("o.json");
  await run(process.execPath, [CLIENT, "check", "--out", out], { env: fakeEnv() });
  const res = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(res.ok, true);
});

test("check records phase=turn-completed on success (Item C)", async () => {
  const out = tmp("o.json");
  await run(process.execPath, [CLIENT, "check", "--out", out], { env: fakeEnv() });
  const res = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(res.ok, true);
  assert.equal(res.phase, "turn-completed");
});

test("check records how far it got on a turn error: phase + ok:false (Item C)", async () => {
  const out = tmp("o.json");
  let err;
  try {
    await run(process.execPath, [CLIENT, "check", "--out", out],
      { env: fakeEnv({ FAKE_TURN_ERROR: "boom" }), timeout: 10000 });
  } catch (e) { err = e; }
  assert.ok(err, "check should exit non-zero on a turn error");
  const res = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(res.ok, false);
  // The handshake WAS reached (initialize + thread/start succeeded); only the
  // turn failed -> phase reflects how far it got, not "spawned".
  assert.equal(res.phase, "thread-started");
  assert.match(res.error, /boom/);
});

test("turn writes an error marker to --out on turn failure and exits 1 (Item E)", async () => {
  const promptFile = tmp("p.txt"); fs.writeFileSync(promptFile, "hi");
  const out = tmp("o.json");
  // Pre-seed with a PRIOR round's result — the marker must overwrite it, not leave it stale.
  fs.writeFileSync(out, JSON.stringify({ threadId: "STALE", text: "old answer", structured: { x: 1 }, status: "completed" }));
  let err;
  try {
    await run(process.execPath, [CLIENT, "turn", "--sandbox", "read-only", "--prompt-file", promptFile, "--out", out],
      { env: fakeEnv({ FAKE_TURN_ERROR: "boom" }), timeout: 10000 });
  } catch (e) { err = e; }
  assert.ok(err, "turn should exit non-zero on a turn error");
  assert.ok(!err.killed, `turn must not be killed by timeout (it hung): signal=${err.signal}`);
  assert.equal(err.code, 1, `expected exit code 1, got code=${err.code} killed=${err.killed} signal=${err.signal}`);
  const res = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(res.status, "error");
  assert.equal(res.structured, null);
  assert.match(res.error, /boom/);
});

test("turn overwrites a stale --out with an error marker on a local input error", async () => {
  const out = tmp("o.json");
  // A PRIOR run's result sits at --out; the prompt file does not exist. Without
  // the pending-marker-first write, the stale result survives and a downstream
  // reader (e.g. /codex-collab:ask) would present the old answer as this turn's.
  fs.writeFileSync(out, JSON.stringify({ threadId: "STALE", text: "old answer", structured: { x: 1 }, status: "completed" }));
  let err;
  try {
    await run(process.execPath, [CLIENT, "turn", "--sandbox", "read-only", "--prompt-file", "/nonexistent/prompt.txt", "--out", out],
      { env: fakeEnv(), timeout: 10000 });
  } catch (e) { err = e; }
  assert.ok(err, "turn should exit non-zero when the prompt file is missing");
  assert.equal(err.code, 1);
  const res = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(res.status, "error");
  assert.equal(res.threadId, null);
  assert.match(res.error, /ENOENT|prompt/i);
});

test("check closes the client and exits promptly on a server error", async () => {
  const out = tmp("o.json");
  let err;
  try {
    await run(process.execPath, [CLIENT, "check", "--out", out],
      { env: fakeEnv({ FAKE_TURN_ERROR: "boom" }), timeout: 10000 });
  } catch (e) { err = e; }
  // With the bug (client never closed on the error path) the child stays alive,
  // the parent event loop never empties, and execFile kills it after `timeout`
  // → err.killed === true / SIGTERM. With the fix, close() runs in `finally`,
  // the process exits 1 quickly → err.code === 1, not killed.
  assert.ok(err, "check should exit non-zero on a server error");
  assert.ok(!err.killed, `check must not be killed by timeout (it hung): signal=${err.signal}`);
  assert.equal(err.code, 1, `expected exit code 1, got code=${err.code} killed=${err.killed} signal=${err.signal}`);
  const res = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(res.ok, false);
  assert.match(res.error, /boom/);
});

test("interrupted turns write errors and check cannot report ok", async () => {
  const promptFile = tmp("p.txt"); fs.writeFileSync(promptFile, "hi");
  for (const sub of ["turn", "check"]) {
    const out = tmp("o.json");
    const args = [CLIENT, sub, "--out", out];
    if (sub === "turn") args.push("--prompt-file", promptFile, "--run-id", "test-run");
    await assert.rejects(run(process.execPath, args, { env: fakeEnv({ FAKE_STATUS: "interrupted" }), timeout: 5000 }));
    const result = JSON.parse(fs.readFileSync(out));
    assert.match(result.error, /interrupted/);
    if (sub === "check") assert.equal(result.ok, false);
    else { assert.equal(result.status, "error"); assert.equal(result.runId, "test-run"); }
  }
});

test("CLI forwards model and effort and records run ID, timing and token usage", async () => {
  const promptFile = tmp("p.txt"); fs.writeFileSync(promptFile, "hi");
  const out = tmp("o.json");
  await run(process.execPath, [CLIENT, "turn", "--prompt-file", promptFile, "--out", out,
    "--model", "test-model", "--effort", "low", "--run-id", "test-run"], { env: fakeEnv({ FAKE_ECHO_OPTIONS: "1" }) });
  const r = JSON.parse(fs.readFileSync(out));
  assert.deepEqual(JSON.parse(r.text), { model: "test-model", effort: "low", sandbox: "read-only" });
  assert.equal(r.runId, "test-run");
  assert.equal(r.tokenUsage.total.totalTokens, 123);
  assert.equal(r.metrics.promptBytes, 2);
  assert.ok(r.metrics.totalMs >= r.metrics.turnMs);
  // No --service-tier: the key is not sent at all (deepEqual above), and
  // metrics hold what the server reported, with the turn's effort override.
  assert.equal(r.metrics.model, "test-model");
  assert.equal(r.metrics.effort, "low");
  assert.equal(r.metrics.serviceTier, null);
});

test("CLI forwards service tier on start and resume and records the server's effective settings", async () => {
  const promptFile = tmp("p.txt"); fs.writeFileSync(promptFile, "hi");
  for (const resume of [[], ["--resume", "thread-xyz"]]) {
    const out = tmp("o.json");
    await run(process.execPath, [CLIENT, "turn", "--prompt-file", promptFile, "--out", out, "--service-tier", "fast", ...resume],
      { env: fakeEnv({ FAKE_ECHO_OPTIONS: "1" }) });
    const r = JSON.parse(fs.readFileSync(out));
    assert.equal(JSON.parse(r.text).serviceTier, "fast");
    assert.deepEqual([r.metrics.model, r.metrics.effort, r.metrics.serviceTier], ["fake-default", "medium", "priority"]);
  }
});

test("bundled evaluation rejects parseable JSON that violates its contract", async () => {
  const promptFile = tmp("p.txt"); fs.writeFileSync(promptFile, "hi");
  const out = tmp("o.json");
  const schema = fileURLToPath(new URL("../schemas/evaluation.json", import.meta.url));
  await assert.rejects(run(process.execPath, [CLIENT, "turn", "--prompt-file", promptFile, "--out", out, "--schema", schema], {
    env: fakeEnv({ FAKE_STRUCTURED: '{"summary":"x","findings":[],"confidence":2}' }), timeout: 5000,
  }));
  assert.match(JSON.parse(fs.readFileSync(out)).error, /confidence/);
});
