import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { soundsDir } from "./sounds.js";

// 終了するときに各 Bot がいた通話。サーバー ID → Bot の ID → チャンネル ID。
// 終了の前に通話を抜けるので、次の起動でどこへ戻るかを Discord からは知れなくなるため保存する
export type LastChannels = Record<string, Record<string, string>>;

const lastChannelsPath = join(soundsDir, "last-channels.json");

export async function saveLastChannels(
  channels: LastChannels,
  path = lastChannelsPath,
): Promise<void> {
  // ほかの保存と同じく、一時ファイルへ書いてから rename で置き換える
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(channels, null, 2));
  await rename(tmp, path);
}

// 起動したときに 1 回だけ読み、読んだら消す。残しておくと、保存できずに落ちたあとの起動で
// 古い通話に戻ってしまう
export function takeLastChannels(path = lastChannelsPath): LastChannels {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("前にいた通話の記録が JSON のオブジェクトではありません");
    }
    return parsed as LastChannels;
  } catch (err) {
    // 前回が保存せずに落ちていればファイルはない
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("failed to read last channels:", err);
    }
    return {};
  } finally {
    rmSync(path, { force: true });
  }
}
