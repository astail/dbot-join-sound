import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { saveLastChannels, takeLastChannels } from "../src/last-channels.ts";

// sounds/ はテストファイルの並行実行で共有されるので、テストごとに別のディレクトリを使う
function tempPath(): string {
  return join(mkdtempSync(join(tmpdir(), "last-channels-")), "last-channels.json");
}

test("終了時に保存した通話を、次の起動で読める", async () => {
  const path = tempPath();
  const channels = { "guild-1": { "bot-a": "vc-1", "bot-b": "vc-2" } };

  await saveLastChannels(channels, path);

  assert.deepEqual(takeLastChannels(path), channels);
});

test("読んだら消し、次の起動では使わない", async () => {
  const path = tempPath();
  await saveLastChannels({ "guild-1": { "bot-a": "vc-1" } }, path);

  takeLastChannels(path);

  assert.equal(existsSync(path), false);
  assert.deepEqual(takeLastChannels(path), {}, "保存せずに落ちた次の起動と同じ");
});

test("保存がなければ、どこにもいなかったことにする", () => {
  assert.deepEqual(takeLastChannels(tempPath()), {});
});

test("壊れていれば、どこにもいなかったことにして消す", () => {
  const path = tempPath();
  writeFileSync(path, "[1, 2");

  assert.deepEqual(takeLastChannels(path), {});
  assert.equal(existsSync(path), false);
});
