import {
  ActivityType,
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  type Guild,
} from "discord.js";
import { join } from "node:path";
import { readChatMessage, scheduleVcChatDeletion } from "./chat.js";
import { commands, handleInteraction } from "./commands.js";
import { ReactionTranslator } from "./reaction.js";
import { configureVoiceTranslation } from "./k2j.js";
import { type LastChannels, saveLastChannels, takeLastChannels } from "./last-channels.js";
import { handleMessage } from "./register.js";
import { soundsDir } from "./sounds.js";
import { TranslationIndex } from "./translations.js";
import { createTranslator } from "./translator.js";
import { handleVoiceStateUpdate, joinOccupiedChannel, leaveAllChannels } from "./voice.js";
import { assignSpeaker, prepareFixedPhrases } from "./voicevox.js";

// カンマ区切りで複数指定すると、その数だけ Bot が動く。同時に別々の通話へ入れるように
// するためで、登録音・読み方・読み上げチャンネルはすべての Bot で共通
const tokens = [
  ...new Set(
    (process.env.DISCORD_TOKEN ?? "")
      .split(",")
      .map((token) => token.trim())
      .filter((token) => token !== ""),
  ),
];
if (tokens.length === 0) {
  console.error("DISCORD_TOKEN が設定されていません（.env を確認してください）");
  process.exit(1);
}

// イメージのビルド時に埋め込まれる。どのコードが動いているか Discord から確認できる
const commit = process.env.GIT_COMMIT || "unknown";

// 翻訳エンジンの API キーがなければ null。リアクション翻訳だけを止めて起動する
const translator = createTranslator();
console.log(
  translator
    ? `reaction translation: enabled (${translator.name})`
    : "reaction translation: disabled (no API key for MT_PROVIDER)",
);
// 音声翻訳は、翻訳エンジンに加えて文字起こし用の OpenAI の API キーも要る
console.log(
  configureVoiceTranslation(translator)
    ? "voice translation: enabled"
    : "voice translation: disabled (needs OPENAI_API_KEY and an API key for MT_PROVIDER)",
);

// ギルドごとに登録すると即座に反映される（グローバル登録は反映まで最大1時間かかる）。
// 失敗しても入室音の再生には関係ないので、Bot は止めずにログだけ残す
function registerCommands(guild: Guild): void {
  guild.commands.set(commands).catch((err) => {
    console.error(`failed to register commands for guild ${guild.id}:`, err);
  });
}

function createClient(index: number): Client {
  const registersCommands = index === 0;
  // リアクション翻訳も 1 体目だけが受け持つ。全員が反応すると翻訳が Bot の数だけ投稿される
  const translatesReactions = index === 0 && translator !== null;
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMessages,
      // チャットの読み上げに本文が要る。Developer Portal での有効化が必要な特権 Intent
      GatewayIntentBits.MessageContent,
      ...(translatesReactions ? [GatewayIntentBits.GuildMessageReactions] : []),
    ],
    // 起動より前の発言（キャッシュにないメッセージ）へのリアクションや削除も受け取るため。
    // DM は受け取らないので Partials.Channel は要らない
    partials: translatesReactions ? [Partials.Message, Partials.Reaction, Partials.User] : [],
    // ClientReady で設定すると再接続のたびに消えるため、IDENTIFY に載せる
    presence: {
      activities: [{ name: commit, type: ActivityType.Custom, state: commit }],
    },
  });

  client.once(Events.ClientReady, (c) => {
    console.log(`Logged in as ${c.user.tag} (commit: ${commit})`);
    assignSpeaker(c.user.id, index);
    prepareFixedPhrases(c.user.id);
    if (registersCommands) c.guilds.cache.each(registerCommands);
  });

  // 起動後に招待されたサーバーにも登録する
  if (registersCommands) client.on(Events.GuildCreate, registerCommands);

  if (translatesReactions) {
    // 元の発言と翻訳の対応は、再起動後も削除や編集に追随できるよう sounds ボリュームに保存する
    const translations = new TranslationIndex(join(soundsDir, "translations.db"));
    new ReactionTranslator(client, translator, translations).register();
  }

  // リスナーがないと error イベントでプロセスが落ちる
  client.on(Events.Error, (err) => {
    console.error("client error:", err);
  });

  client.on(Events.MessageCreate, (message) => {
    scheduleVcChatDeletion(message);
    readChatMessage(message);
    handleMessage(message).catch((err) =>
      console.error("messageCreate handler failed:", err),
    );
  });

  client.on(Events.InteractionCreate, (interaction) => {
    handleInteraction(interaction).catch((err) =>
      console.error("interactionCreate handler failed:", err),
    );
  });

  client.on(Events.VoiceStateUpdate, (oldState, newState) => {
    handleVoiceStateUpdate(oldState, newState).catch((err) =>
      console.error("voiceStateUpdate handler failed:", err),
    );
  });

  return client;
}

// スラッシュコマンドは 1 体目の Bot にだけ登録する。全員に登録すると、同じコマンドが
// Bot の数だけ候補に並ぶ（設定は共通なので、どの Bot から実行しても結果は同じ）
const clients = tokens.map((_, i) => createClient(i));

// 止めるとき（デプロイ・docker compose restart・毎日の再起動）は、通話を抜けてから終了する。
// 抜けずに落ちると前の接続が Discord にしばらく残り、通話の人からは Bot が居続けている
// ように見える。どこにいたかは保存しておき、次の起動でそこへ戻る
async function shutdown(signal: string): Promise<void> {
  console.log(`${signal} received: leaving voice channels before exit`);
  const left = leaveAllChannels();
  try {
    await saveLastChannels(left);
  } catch (err) {
    console.error("failed to save last channels:", err);
  }
  await waitUntilLeft(left);
  await Promise.all(clients.map((client) => client.destroy()));
  process.exit(0);
}

// docker compose は既定で 10 秒待ってから SIGKILL するので、それより短く打ち切る
const LEAVE_TIMEOUT_MS = 5_000;

// 抜ける知らせは Gateway で送られ、その送信は非同期なので、すぐ client.destroy() すると
// 届かないことがある。抜けた通話の自分の voice state が空になった（Discord が受け取った）
// のを見てから切断する
function waitUntilLeft(left: LastChannels): Promise<void> {
  const remaining = () =>
    clients.some(
      (client) =>
        client.isReady() &&
        Object.entries(left).some(
          ([guildId, bots]) =>
            client.user.id in bots &&
            client.guilds.cache.get(guildId)?.members.me?.voice.channelId,
        ),
    );
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      for (const client of clients) client.off(Events.VoiceStateUpdate, check);
      resolve();
    };
    const check = () => {
      if (!remaining()) finish();
    };
    const timer = setTimeout(() => {
      console.error("timed out waiting to leave voice channels");
      finish();
    }, LEAVE_TIMEOUT_MS);
    for (const client of clients) client.on(Events.VoiceStateUpdate, check);
    check();
  });
}

process.once("SIGTERM", (signal) => void shutdown(signal));
process.once("SIGINT", (signal) => void shutdown(signal));

// 起動時の参加は全 Bot の準備ができてから行う。ほかの Bot が前にいた通話を避けるのに、
// 全 Bot の ID が要るため
const ready = clients.map(
  (client) =>
    new Promise<Client<true>>((resolve) => client.once(Events.ClientReady, resolve)),
);
await Promise.all(clients.map((client, i) => client.login(tokens[i])));
const readyClients = await Promise.all(ready);
const botIds = readyClients.map((client) => client.user.id);
const lastChannels = takeLastChannels();
// 話者の割り当て（ClientReady）より後なので、入室の読み上げにその Bot の声を使える。
// プロセスの起動時に 1 回だけで、Gateway の再接続では動かない
for (const client of readyClients) {
  client.guilds.cache.each((guild) => {
    joinOccupiedChannel(guild, botIds, lastChannels[guild.id]).catch((err) =>
      console.error(`failed to join on startup in guild ${guild.id}:`, err),
    );
  });
}
