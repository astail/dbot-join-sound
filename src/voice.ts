import {
  AudioPlayerStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  getVoiceConnection,
  joinVoiceChannel,
  StreamType,
  VoiceConnectionStatus,
  type AudioPlayer,
  type AudioResource,
} from "@discordjs/voice";
import {
  ChannelType,
  type Guild,
  type VoiceBasedChannel,
  type VoiceChannel,
  type VoiceState,
} from "discord.js";
import { createReadStream, existsSync } from "node:fs";
import { Readable } from "node:stream";
import { listenForSpeech, voiceTranslation } from "./k2j.js";
import {
  MAX_SOUND_SECONDS,
  joinSoundEnabled,
  offPath,
  soundPath,
} from "./sounds.js";
import { synthesize, synthesizeNotice, type NoticeKind } from "./voicevox.js";
import { applyYomi } from "./yomi.js";

const DEFAULT_PLAYBACK_VOLUME = 0.4;
const DEFAULT_VOICEVOX_VOLUME = 0.8;
const DEFAULT_ANNOUNCE_DELAY_MS = 500;
// 間の長さとして意味のある範囲は大きく超えているので、秒とミリ秒の取り違えのような
// 明らかな設定ミスだけを弾くための上限
const MAX_ANNOUNCE_DELAY_MS = 5000;
const DEFAULT_FADE_IN_MS = 1000;
// 入室音はトリム上限より長くならないので、これを超えるフェードは鳴り終わるまでに完了しない
const MAX_FADE_IN_MS = MAX_SOUND_SECONDS * 1000;
const FADE_STEP_MS = 50;

function resolveVolume(
  value: string | undefined,
  variableName: string,
  defaultVolume: number,
): number {
  if (value === undefined || value.trim() === "") {
    return defaultVolume;
  }

  const volume = Number(value);
  if (!Number.isFinite(volume) || volume < 0 || volume > 1) {
    throw new Error(`${variableName} は 0 以上 1 以下の数値で指定してください`);
  }
  return volume;
}

export function resolvePlaybackVolume(value: string | undefined): number {
  return resolveVolume(value, "PLAYBACK_VOLUME", DEFAULT_PLAYBACK_VOLUME);
}

export function resolveVoicevoxVolume(value: string | undefined): number {
  return resolveVolume(value, "VOICEVOX_VOLUME", DEFAULT_VOICEVOX_VOLUME);
}

export function resolveAnnounceDelayMs(value: string | undefined): number {
  if (value === undefined || value.trim() === "") {
    return DEFAULT_ANNOUNCE_DELAY_MS;
  }

  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_ANNOUNCE_DELAY_MS) {
    throw new Error(
      `ANNOUNCE_DELAY_MS は 0 以上 ${MAX_ANNOUNCE_DELAY_MS} 以下のミリ秒で指定してください`,
    );
  }
  return ms;
}

export function resolveFadeInMs(value: string | undefined): number {
  if (value === undefined || value.trim() === "") {
    return DEFAULT_FADE_IN_MS;
  }

  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_FADE_IN_MS) {
    throw new Error(
      `JOIN_SOUND_FADE_IN_MS は 0 以上 ${MAX_FADE_IN_MS} 以下のミリ秒で指定してください`,
    );
  }
  return ms;
}

const playbackVolume = resolvePlaybackVolume(process.env.PLAYBACK_VOLUME);
const voicevoxVolume = resolveVoicevoxVolume(process.env.VOICEVOX_VOLUME);
const defaultFadeInMs = resolveFadeInMs(process.env.JOIN_SOUND_FADE_IN_MS);
const announceDelayMs = resolveAnnounceDelayMs(process.env.ANNOUNCE_DELAY_MS);

// 入室で登録済みなら音声ファイル、それ以外は読み上げる名前と入退室の別。
// チャットの読み上げは本文をそのまま持つ
type QueueItem =
  | { path: string }
  | { name: string; kind: NoticeKind }
  | { text: string };

type Session = {
  botId: string;
  channelId: string;
  player: AudioPlayer;
  queue: QueueItem[];
  // 音声合成を待つ間も player は Idle のままなので、再入して二重に再生しないための印
  playing: boolean;
  destroyed: boolean;
};

// Bot ごとに guild 単位で持つ（Bot が参加中の VC）。トークンを複数指定すると
// 1 プロセスで複数の Bot が動くので、キーに Bot の ID を含める
const sessions = new Map<string, Session>();

// 終了に向けて通話を抜けたあとは、入室やコマンドをきっかけに入り直さない
let closing = false;

function sessionKey(botId: string, guildId: string): string {
  return `${botId}:${guildId}`;
}

export function getSession(botId: string, guildId: string): Session | undefined {
  return sessions.get(sessionKey(botId, guildId));
}

// どれかの Bot がそのチャンネルにいるか。同じ通話に 2 体入って二重に鳴らさないため
export function isChannelAttended(guildId: string, channelId: string): boolean {
  for (const [key, session] of sessions) {
    if (key.endsWith(`:${guildId}`) && session.channelId === channelId) return true;
  }
  return false;
}

// どれかの Bot がこのサーバーの通話にいるか
export function hasSessionInGuild(guildId: string): boolean {
  for (const key of sessions.keys()) {
    if (key.endsWith(`:${guildId}`)) return true;
  }
  return false;
}

export function leaveChannel(botId: string, guildId: string): boolean {
  const session = getSession(botId, guildId);
  if (!session) return false;
  destroySession(botId, guildId, session);
  return true;
}

// 終了するときに、全 Bot が参加中の通話をすべて抜ける。次の起動で戻れるよう、
// どこにいたか（サーバー ID → Bot の ID → チャンネル ID）を返す
export function leaveAllChannels(): Record<string, Record<string, string>> {
  closing = true;
  const left: Record<string, Record<string, string>> = {};
  for (const [key, session] of [...sessions]) {
    const guildId = key.slice(session.botId.length + 1);
    (left[guildId] ??= {})[session.botId] = session.channelId;
    destroySession(session.botId, guildId, session);
  }
  return left;
}

export async function joinChannel(
  channel: VoiceBasedChannel,
  initialJoiner?: { id: string; displayName: string | undefined },
): Promise<Session> {
  if (closing) throw new Error("終了中なので通話に入りません");
  const guildId = channel.guild.id;
  const botId = channel.client.user.id;
  const translatesSpeech = voiceTranslation() !== null;
  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId,
    // 同じ guild に複数の Bot が接続するので、接続を Bot ごとに分ける
    group: botId,
    adapterCreator: channel.guild.voiceAdapterCreator,
    // 音声翻訳を使うときは発話を受け取るので、スピーカーをミュートしない
    selfDeaf: !translatesSpeech,
    selfMute: false,
  });

  const player = createAudioPlayer();
  connection.subscribe(player);

  const session: Session = {
    botId,
    channelId: channel.id,
    player,
    queue: [],
    playing: false,
    destroyed: false,
  };
  // Ready を待つ間に別チャンネルへの参加が走らないよう、先にセッションを予約する
  sessions.set(sessionKey(botId, guildId), session);
  if (translatesSpeech) listenForSpeech(connection, channel.guild, session);

  player.on(AudioPlayerStatus.Idle, () => void playNext(session));
  player.on("error", (err) => {
    console.error("audio player error:", err.message);
    void playNext(session);
  });

  // リスナーがないと error イベントでプロセスが落ちる
  connection.on("error", (err) => {
    console.error("voice connection error:", err.message);
  });

  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    // チャンネル移動等でも一時的に Disconnected になるため、少し待って再接続の気配がなければ破棄
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      destroySession(botId, guildId, session);
    }
  });

  // 最初の入室者は Ready を待つ前にキューへ積む。待機中に後続の入室イベントが
  // enqueue しても到着順が保たれる（Ready までは AutoPaused で再生保留される）
  if (initialJoiner) {
    enqueue(session, initialJoiner.id, initialJoiner.displayName, "join");
  }

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
  } catch (err) {
    destroySession(botId, guildId, session);
    throw err;
  }
  return session;
}

// 起動時に、人がいる通話へ自分から入る。通話中に再起動しても、誰かが入り直すか
// 呼び直すまで戻ってこない、ということがないようにする。きっかけになった人がいないので
// すでにいる人の入室音は鳴らさず、Bot 自身の名前で入室を読み上げる（Bot は音声を
// 登録できないので、必ず名前の読み上げになる）。botIds は同じプロセスで動く全 Bot の ID、
// lastChannels は前回の終了時に保存した、このサーバーで各 Bot がいた通話（Bot の ID → チャンネル ID）
export async function joinOccupiedChannel(
  guild: Guild,
  botIds: string[],
  lastChannels: Record<string, string> = {},
): Promise<void> {
  const botId = guild.client.user.id;
  // 全 Bot の準備ができるのを待つ間に、誰かの入室をきっかけに参加していることがある
  if (getSession(botId, guild.id)) return;

  // 担当していた通話の人から Bot が離れたり入れ替わったりしないよう、前にいた通話に人が
  // 残っていれば戻る。ふつうは終了時に保存した通話でわかる。保存できずに落ちたときは、
  // 前のプロセスの接続が Discord に残っているので、そこからわかる
  const previous = lastChannels[botId] ?? guild.members.me?.voice.channelId;
  // 自動参加と同じ条件で絞る
  const candidates = guild.channels.cache
    .filter(
      (channel): channel is VoiceChannel =>
        channel.type === ChannelType.GuildVoice &&
        channel.id !== guild.afkChannelId &&
        // joinable は残っている自分の接続も人数に数え、上限ちょうどだと満員と判定する。
        // 前にいた通話は直前まで入れていたので見ない
        (channel.id === previous || channel.joinable) &&
        !isChannelAttended(guild.id, channel.id) &&
        // ほかの Bot が前にいた通話は、その Bot が戻るので空けておく
        !botIds.some(
          (id) =>
            id !== botId && (lastChannels[id] === channel.id || channel.members.has(id)),
        ),
    )
    .map((channel) => ({
      channel,
      humans: channel.members.filter((m) => !m.user.bot).size,
    }))
    .filter(({ humans }) => humans > 0);
  // 戻る先がなければ人が多い通話に入る。複数の Bot がいれば、残りの通話には後から
  // 処理した Bot が入る（参加の予約は joinChannel 内で await より前に済む）
  const target =
    candidates.find(({ channel }) => channel.id === previous) ??
    candidates.sort((a, b) => b.humans - a.humans)[0];
  if (!target) return;

  await joinChannel(target.channel, {
    id: botId,
    displayName: guild.members.me?.displayName,
  });
}

function destroySession(botId: string, guildId: string, expected?: Session): void {
  const session = getSession(botId, guildId);
  // 遅延実行される catch からの呼び出しで、後から作られた別セッションを壊さない
  if (expected && session !== expected) return;
  sessions.delete(sessionKey(botId, guildId));
  if (session) {
    session.destroyed = true;
    session.queue.length = 0;
    session.player.stop(true);
  }
  const connection = getVoiceConnection(guildId, botId);
  if (connection && connection.state.status !== VoiceConnectionStatus.Destroyed) {
    connection.destroy();
  }
}

function enqueue(
  session: Session,
  userId: string,
  displayName: string | undefined,
  kind: NoticeKind,
): void {
  // off にした人は登録音も読み上げも鳴らさないため、分岐より前で弾く
  if (existsSync(offPath(userId))) return;

  const path = soundPath(userId);
  // 退室は全員共通の読み上げ。登録できるのは入室音だけ。
  // 登録を受け付けないモードでは、登録済みの人も読み上げに回す
  if (kind === "join" && joinSoundEnabled && existsSync(path)) {
    session.queue.push({ path });
  } else if (displayName) {
    // 表示名のまま読ませると読み違えられる部分を、登録済みの読みに置き換える
    session.queue.push({ name: applyYomi(displayName), kind });
  } else {
    return; // 表示名が取れない
  }

  if (session.player.state.status === AudioPlayerStatus.Idle) {
    void playNext(session);
  }
}

// チャットの本文を入退室と同じキューに積み、入退室の音と重ならないようにする
export function enqueueText(session: Session, text: string): void {
  session.queue.push({ text });
  if (session.player.state.status === AudioPlayerStatus.Idle) {
    void playNext(session);
  }
}

// 合成に失敗した項目は飛ばして、次に再生できるものを探す
async function playNext(session: Session): Promise<void> {
  if (session.playing) return;
  session.playing = true;
  try {
    for (let item = session.queue.shift(); item; item = session.queue.shift()) {
      // 入室の直後にいきなり鳴らさず一拍置く（登録音は入室にしか鳴らない）。退室・移動と
      // チャットは待たない。待ちと合成を並行させるので、合成が
      // 待ちより短いうちは登録音と読み上げで間の長さが揃う（長引けば合成待ちになる）。
      // 0 のときは await しない（1 tick でも遅れると再生順の判定が変わる）。
      // node:timers/promises ではなくグローバルの setTimeout を使うのは、テストから
      // タイマーを差し替えて実時間を待たずに検証できるようにするため
      const isJoin = "path" in item || ("kind" in item && item.kind === "join");
      const pause =
        isJoin && announceDelayMs > 0
          ? new Promise((resolve) => setTimeout(resolve, announceDelayMs))
          : null;

      if ("path" in item) {
        if (pause) await pause;
        if (session.destroyed) return;
        session.player.play(createJoinSoundResource(item.path));
        return; // 続きは Idle イベントが呼び出す
      }

      const wav =
        "text" in item
          ? await synthesize(item.text, session.botId)
          : await synthesizeNotice(item.name, item.kind, session.botId);
      if (pause) await pause;
      // 待つ間に全員退出していたら再生しない。購読者のいない player は
      // AutoPaused のままになり、変換中の ffmpeg が終了しなくなる
      if (session.destroyed) return;
      if (!wav) continue;
      session.player.play(createNoticeResource(wav));
      return;
    }
  } catch (err) {
    console.error("failed to play next:", err);
  } finally {
    session.playing = false;
  }
}

export function createJoinSoundResource(
  path: string,
  volume = playbackVolume,
  fadeInMs = defaultFadeInMs,
): AudioResource {
  // Opus を一度 PCM に戻して音量を調整するため、opusscript が必要。
  // 入室音は最大8秒なので、変換コストより既存ファイルにも即時適用できることを優先する。
  const resource = createAudioResource(createReadStream(path), {
    inputType: StreamType.OggOpus,
    inlineVolume: true,
  });
  const control = resource.volume;
  if (!control) {
    throw new Error("音量調整用のオーディオリソースを作成できませんでした");
  }

  if (fadeInMs === 0) {
    control.setVolume(volume);
    return resource;
  }

  // 突然鳴り出して驚かせないよう、無音から目標音量まで上げていく。経過時間ではなく
  // playbackDuration を見るのは、接続待ちで AutoPaused の間にフェードだけ進むのを防ぐため。
  // playbackDuration は Discord へ送出した時点で進む一方、音量変換はストリームの
  // バッファ分だけ先を処理しているので、実際に聞こえるフェードは指定より少し長くなる
  control.setVolume(0);
  const timer = setInterval(() => {
    const progress = Math.min(resource.playbackDuration / fadeInMs, 1);
    control.setVolume(volume * progress);
    // フェード中に鳴り終わる短い音もあるので、ended でも止める
    if (progress >= 1 || resource.ended) clearInterval(timer);
  }, FADE_STEP_MS);
  // 再生されないまま捨てられたリソースのタイマーがプロセスを起こし続けないようにする
  timer.unref();
  return resource;
}

export function createNoticeResource(
  wav: Buffer,
  volume = voicevoxVolume,
): AudioResource {
  // VOICEVOX が返すのは 24kHz の WAV。Arbitrary にすると @discordjs/voice が
  // ffmpeg 経由で opus へ変換するため、一時ファイルを作らずに済む
  const resource = createAudioResource(Readable.from(wav), {
    inputType: StreamType.Arbitrary,
    inlineVolume: true,
  });
  if (!resource.volume) {
    throw new Error("音量調整用のオーディオリソースを作成できませんでした");
  }
  resource.volume.setVolume(volume);
  return resource;
}

export async function handleVoiceStateUpdate(
  oldState: VoiceState,
  newState: VoiceState,
): Promise<void> {
  const guildId = newState.guild.id;
  // 複数の Bot が同じイベントを受け取るので、それぞれ自分のセッションについてだけ動く
  const botId = newState.client.user.id;

  // Bot 自身: 切断されたらセッション破棄、移動させられたら追従
  if (newState.id === botId) {
    const session = getSession(botId, guildId);
    if (!session) return;
    if (!newState.channelId) {
      destroySession(botId, guildId, session);
      return;
    }
    // 別の Bot がいる通話へ移されたら、二重に鳴らさないよう自分が抜ける。参加直後や
    // ミュート切替でも自分のイベントは届くので、チャンネルが変わったときだけ見る
    // （そのときは自分のセッションがまだ移動元を指すので、自分自身には当たらない）
    if (
      newState.channelId !== session.channelId &&
      isChannelAttended(guildId, newState.channelId)
    ) {
      destroySession(botId, guildId, session);
      return;
    }
    session.channelId = newState.channelId;
    // 無人チャンネルへ移動させられた場合も「全員退出で即切断」に合わせて抜ける
    const humans =
      newState.channel?.members.filter((m) => !m.user.bot).size ?? 0;
    if (humans === 0) destroySession(botId, guildId, session);
    return;
  }

  if (newState.member?.user.bot) return;
  // ミュート切替・画面共有等ではチャンネルは変わらない
  if (oldState.channelId === newState.channelId) return;

  const session = getSession(botId, guildId);

  // Bot のいるチャンネルからの退室: 人間が 0 人になったら即切断（移動先には追従しない）
  if (session && oldState.channelId === session.channelId) {
    const humans =
      oldState.channel?.members.filter((m) => !m.user.bot).size ?? 0;
    if (humans === 0) {
      destroySession(botId, guildId, session);
      return;
    }
    // 残っている人に向けた退室の読み上げ。別の VC へ移っただけなら移動と読む
    enqueue(
      session,
      oldState.id,
      oldState.member?.displayName,
      newState.channelId ? "move" : "leave",
    );
    return;
  }

  // 入室
  if (!newState.channel) return;
  if (!session) {
    // 未接続なら最初に誰かが入った VC に参加し、本人の入室音も鳴らす
    const channel = newState.channel;
    // 別の Bot が先に入っていればそちらが鳴らす。参加の予約（sessions への登録）は
    // joinChannel 内で await より前に済むため、後から同じイベントを処理した Bot はここで弾かれる
    if (isChannelAttended(guildId, channel.id)) return;
    // ステージ・AFK チャンネル・参加権限がない/満員のチャンネルには入らない
    if (channel.type !== ChannelType.GuildVoice) return;
    if (channel.id === newState.guild.afkChannelId) return;
    if (!channel.joinable) return;
    await joinChannel(channel, {
      id: newState.id,
      displayName: newState.member?.displayName,
    });
  } else if (newState.channelId === session.channelId) {
    enqueue(session, newState.id, newState.member?.displayName, "join");
  }
  // 接続中に別チャンネルへ入った人は、空いている別の Bot に任せる
}
