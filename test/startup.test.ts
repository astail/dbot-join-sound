import assert from "node:assert/strict";
import test, { beforeEach, mock } from "node:test";
import { ChannelType, Collection, type Guild, type VoiceState } from "discord.js";

// 実際の参加には Discord への音声接続が要るため、接続と player だけ差し替える。
// どの通話に入るか、誰の名前を読み上げるかの判定は本物を通す
const actualVoice = await import("@discordjs/voice");
const { AudioPlayerStatus } = actualVoice;

// 接続が Ready になるまでの待ち。複数の Bot が同時に参加する場面を作るため、
// テストから止めておけるようにする
let connecting: Promise<void> = Promise.resolve();

mock.module("@discordjs/voice", {
  namedExports: {
    ...actualVoice,
    createAudioPlayer: () => {
      const player = {
        state: { status: AudioPlayerStatus.Idle },
        on: () => player,
        play() {
          player.state = { status: AudioPlayerStatus.Playing };
        },
        stop() {},
      };
      return player;
    },
    createAudioResource: () => ({ volume: { setVolume() {} } }),
    joinVoiceChannel: () => ({
      state: { status: "ready" },
      subscribe() {},
      on() {},
      destroy() {},
    }),
    entersState: () => connecting,
  },
});

// 辞書は sounds/yomi.json ひとつを共有し、テストファイルの並行実行で奪い合うため
// モックする。置き換えの中身は yomi.test.ts で確かめている
mock.module("../src/yomi.ts", {
  namedExports: {
    applyYomi: (displayName: string) => displayName.replace("dbot", "ディーボット"),
  },
});

// 外部サービス（VOICEVOX）はモックする。どの Bot の声で何を読んだかを
// "<Bot の ID>:<kind>:<読み上げる名前>" で記録する
const synthesized: string[] = [];
mock.module("../src/voicevox.ts", {
  namedExports: {
    synthesizeNotice: async (name: string, kind: string, botId: string) => {
      synthesized.push(`${botId}:${kind}:${name}`);
      return Buffer.from("wav");
    },
    synthesize: async () => null,
  },
});

// ここで見たいのはどこに入って何を読むかで、入室前の待ちは関係ない
process.env.ANNOUNCE_DELAY_MS = "0";

const { getSession, handleVoiceStateUpdate, joinOccupiedChannel, leaveAllChannels } =
  await import("../src/voice.ts");

// 同じプロセスで動く全 Bot
const BOT_IDS = ["bot-a", "bot-b"];

// セッションは guild ごとに持たれるので、テストごとに別 guild を使って隔離する
let guildSeq = 0;
let guildId = "";

beforeEach(() => {
  guildId = `guild-${++guildSeq}`;
  synthesized.length = 0;
  connecting = Promise.resolve();
});

type ChannelSpec = {
  id: string;
  humans?: number;
  bots?: number;
  // 再起動の前にこの通話にいた Bot。前のプロセスの接続が Discord に残っている
  previousBots?: string[];
  type?: ChannelType;
  joinable?: boolean;
};

// 起動したときに Bot から見えるサーバー。Bot ごとにキャッシュを持つので、
// 同じサーバーでも Bot ごとに作る
function guildSeenBy(
  botId: string,
  channels: ChannelSpec[],
  { afkChannelId = null as string | null, botName = "読み上げBot" } = {},
): Guild {
  const client = { user: { id: botId } };
  const previous = channels.find((spec) => spec.previousBots?.includes(botId));
  const guild = {
    id: guildId,
    afkChannelId,
    client,
    voiceAdapterCreator: () => ({}),
    members: {
      me: { displayName: botName, voice: { channelId: previous?.id ?? null } },
    },
    channels: { cache: new Collection<string, unknown>() },
  };
  for (const spec of channels) {
    const members = new Collection<string, { id: string; user: { bot: boolean } }>();
    const add = (id: string, bot: boolean) => members.set(id, { id, user: { bot } });
    for (let i = 0; i < (spec.humans ?? 0); i++) add(`${spec.id}-human-${i}`, false);
    for (let i = 0; i < (spec.bots ?? 0); i++) add(`${spec.id}-bot-${i}`, true);
    for (const id of spec.previousBots ?? []) add(id, true);
    guild.channels.cache.set(spec.id, {
      id: spec.id,
      type: spec.type ?? ChannelType.GuildVoice,
      joinable: spec.joinable ?? true,
      members,
      client,
      guild,
    });
  }
  return guild as unknown as Guild;
}

// Bot が起動して、人がいる通話を探す。lastChannels は前回の終了時に保存した、
// 各 Bot がいた通話（Bot の ID → チャンネル ID）
function startup(
  botId: string,
  channels: ChannelSpec[],
  {
    lastChannels,
    ...options
  }: NonNullable<Parameters<typeof guildSeenBy>[2]> & {
    lastChannels?: Record<string, string>;
  } = {},
): Promise<void> {
  return joinOccupiedChannel(guildSeenBy(botId, channels, options), BOT_IDS, lastChannels);
}

// 誰かが VC に入る
async function humanJoins(
  botId: string,
  userId: string,
  displayName: string,
  channelId: string,
): Promise<void> {
  const state = (channel: string | null) =>
    ({
      id: userId,
      guild: { id: guildId, afkChannelId: null },
      client: { user: { id: botId } },
      member: { user: { bot: false }, displayName },
      channelId: channel,
      channel: channel && {
        id: channel,
        type: ChannelType.GuildVoice,
        joinable: true,
        client: { user: { id: botId } },
        guild: { id: guildId, voiceAdapterCreator: () => ({}) },
        members: { filter: () => ({ size: 1 }) },
      },
    }) as unknown as VoiceState;
  await handleVoiceStateUpdate(state(null), state(channelId));
}

test("人がいる通話があれば起動時に入り、Bot 自身の名前と声で入室を読み上げる", async () => {
  await startup("bot-a", [{ id: "vc-1", humans: 2 }], { botName: "読み上げBot" });

  assert.equal(getSession("bot-a", guildId)?.channelId, "vc-1");
  assert.deepEqual(
    synthesized,
    ["bot-a:join:読み上げBot"],
    "すでにいる人の入室は読み上げない",
  );
});

test("Bot の名前にも登録された読みを使う", async () => {
  await startup("bot-a", [{ id: "vc-1", humans: 1 }], { botName: "dbot" });

  assert.deepEqual(synthesized, ["bot-a:join:ディーボット"]);
});

test("人がいなければ起動時にどこにも入らない", async () => {
  await startup("bot-a", [
    { id: "vc-1" },
    // ほかの Bot しかいない通話も、人がいないのと同じ
    { id: "vc-2", bots: 1 },
  ]);

  assert.equal(getSession("bot-a", guildId), undefined);
  assert.deepEqual(synthesized, []);
});

test("AFK・参加できない通話・ボイスチャンネル以外には、人がいても入らない", async () => {
  await startup(
    "bot-a",
    [
      { id: "vc-afk", humans: 3 },
      { id: "vc-locked", humans: 3, joinable: false },
      { id: "stage", humans: 3, type: ChannelType.GuildStageVoice },
    ],
    { afkChannelId: "vc-afk" },
  );

  assert.equal(getSession("bot-a", guildId), undefined);
  assert.deepEqual(synthesized, []);
});

test("人がいる通話が複数あれば、人が多い通話に入る", async () => {
  await startup("bot-a", [
    { id: "vc-1", humans: 1 },
    // Bot は人数に数えない
    { id: "vc-2", humans: 2, bots: 3 },
    { id: "vc-3", humans: 3 },
  ]);

  assert.equal(getSession("bot-a", guildId)?.channelId, "vc-3");
});

test("再起動の前にいた通話に人が残っていれば、人が多い通話より優先して戻る", async () => {
  await startup("bot-a", [
    { id: "vc-1", humans: 1, previousBots: ["bot-a"] },
    { id: "vc-2", humans: 5 },
  ]);

  assert.equal(getSession("bot-a", guildId)?.channelId, "vc-1");
});

test("前にいた通話は、残っている自分の接続の分で満員に見えても戻る", async () => {
  await startup("bot-a", [
    { id: "vc-1", humans: 1, previousBots: ["bot-a"], joinable: false },
    { id: "vc-2", humans: 5 },
  ]);

  assert.equal(getSession("bot-a", guildId)?.channelId, "vc-1");
});

test("前にいた通話に人が残っていなければ、人が多い通話に入る", async () => {
  await startup("bot-a", [
    { id: "vc-1", previousBots: ["bot-a"] },
    { id: "vc-2", humans: 1 },
    { id: "vc-3", humans: 2 },
  ]);

  assert.equal(getSession("bot-a", guildId)?.channelId, "vc-3");
});

test("終了時に保存した通話に人が残っていれば、人が多い通話より優先して戻る", async () => {
  // 終了の前に抜けているので、Discord には前の接続が残っていない
  await startup("bot-a", [{ id: "vc-1", humans: 1 }, { id: "vc-2", humans: 5 }], {
    lastChannels: { "bot-a": "vc-1" },
  });

  assert.equal(getSession("bot-a", guildId)?.channelId, "vc-1");
});

test("終了時に保存した通話に人が残っていなければ、人が多い通話に入る", async () => {
  await startup(
    "bot-a",
    [{ id: "vc-1" }, { id: "vc-2", humans: 1 }, { id: "vc-3", humans: 2 }],
    { lastChannels: { "bot-a": "vc-1" } },
  );

  assert.equal(getSession("bot-a", guildId)?.channelId, "vc-3");
});

test("ほかの Bot が終了時にいた通話は、先に処理しても取らずにその Bot のために空けておく", async () => {
  const channels = [
    { id: "vc-1", humans: 2 },
    { id: "vc-2", humans: 1 },
  ];
  const lastChannels = { "bot-b": "vc-1" };

  await startup("bot-a", channels, { botName: "Aさん", lastChannels });
  await startup("bot-b", channels, { botName: "Bさん", lastChannels });

  assert.equal(getSession("bot-a", guildId)?.channelId, "vc-2");
  assert.equal(getSession("bot-b", guildId)?.channelId, "vc-1");
  assert.deepEqual(synthesized, ["bot-a:join:Aさん", "bot-b:join:Bさん"]);
});

test("ほかの Bot が前にいた通話は、先に処理しても取らずにその Bot のために空けておく", async () => {
  const channels = [
    { id: "vc-1", humans: 2, previousBots: ["bot-b"] },
    { id: "vc-2", humans: 1 },
  ];

  await startup("bot-a", channels, { botName: "Aさん" });
  await startup("bot-b", channels, { botName: "Bさん" });

  assert.equal(getSession("bot-a", guildId)?.channelId, "vc-2");
  assert.equal(getSession("bot-b", guildId)?.channelId, "vc-1");
  assert.deepEqual(synthesized, ["bot-a:join:Aさん", "bot-b:join:Bさん"]);
});

test("複数の Bot が同時に起動しても、人が多い通話から 1 体ずつ入る", async () => {
  const channels = [
    { id: "vc-1", humans: 1 },
    { id: "vc-2", humans: 3 },
    { id: "vc-3", humans: 2 },
  ];
  // 1 体目の接続が Ready になる前に、2 体目が通話を選ぶ
  let ready = () => {};
  connecting = new Promise<void>((resolve) => {
    ready = resolve;
  });

  const joiningA = startup("bot-a", channels, { botName: "Aさん" });
  const joiningB = startup("bot-b", channels, { botName: "Bさん" });
  ready();
  await Promise.all([joiningA, joiningB]);

  assert.equal(getSession("bot-a", guildId)?.channelId, "vc-2");
  assert.equal(getSession("bot-b", guildId)?.channelId, "vc-3");
  assert.deepEqual(synthesized, ["bot-a:join:Aさん", "bot-b:join:Bさん"]);
});

test("別の Bot がいる通話には起動時に入らない", async () => {
  const channels = [{ id: "vc-1", humans: 2 }];

  await startup("bot-a", channels);
  await startup("bot-b", channels);

  assert.equal(getSession("bot-a", guildId)?.channelId, "vc-1");
  assert.equal(getSession("bot-b", guildId), undefined);
  assert.deepEqual(synthesized, ["bot-a:join:読み上げBot"], "読み上げも 1 回だけ");
});

test("全 Bot の準備を待つ間に通話へ参加していれば、起動時の参加はしない", async () => {
  await humanJoins("bot-a", "u-1", "アステル", "vc-1");

  await startup("bot-a", [{ id: "vc-2", humans: 5 }]);

  assert.equal(getSession("bot-a", guildId)?.channelId, "vc-1");
  assert.deepEqual(synthesized, ["bot-a:join:アステル"]);
});

test("起動後に誰かが入ってきて自動参加したときは、Bot の名前は読み上げない", async () => {
  await startup("bot-a", [{ id: "vc-1" }]);
  assert.equal(getSession("bot-a", guildId), undefined);

  await humanJoins("bot-a", "u-1", "アステル", "vc-1");

  assert.equal(getSession("bot-a", guildId)?.channelId, "vc-1");
  assert.deepEqual(synthesized, ["bot-a:join:アステル"]);
});

// 終了したあとは通話に入らなくなり、ほかのテストに響くので最後に置く
test("終了するときは参加中の通話をすべて抜けてどこにいたかを返し、そのあとは入り直さない", async () => {
  const channels = [
    { id: "vc-1", humans: 2 },
    { id: "vc-2", humans: 1 },
  ];
  await startup("bot-a", channels);
  await startup("bot-b", channels);

  const left = leaveAllChannels();

  assert.deepEqual(left[guildId], { "bot-a": "vc-1", "bot-b": "vc-2" });
  assert.equal(getSession("bot-a", guildId), undefined);
  assert.equal(getSession("bot-b", guildId), undefined);
  // 抜けたあとに誰かが入ってきても、自動参加しない
  await assert.rejects(humanJoins("bot-a", "u-1", "アステル", "vc-1"));
  assert.equal(getSession("bot-a", guildId), undefined);
});
