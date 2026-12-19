import { Plugin } from "@utils/pluginBase";
import { getCurrentGenerationContext } from "@utils/runtimeManager";
import { getPrefixes } from "@utils/pluginManager";
import { getGlobalClient } from "@utils/runtimeManager";
import { createDirectoryInAssets } from "@utils/pathHelpers";
import { Api, TelegramClient } from "teleproto";
import { openStore, type Store } from "@utils/lowdbStore";
import path from "path";
import fs from "fs";
import bigInt from "big-integer";
import { safeGetReplyMessage } from "@utils/safeGetMessages";

import { safeGetMe } from "@utils/authGuards";
import { htmlEscape } from "@utils/htmlEscape";

const prefixes = getPrefixes();
const mainPrefix = prefixes[0];

// p-limit 是 ESM-only，必须动态加载
let pLimit: typeof import("p-limit").default;
let pLimitReady: Promise<void> | null = null;
// 不自动装包：p-limit 缺失时用内置等价限流实现兜底
function fallbackPLimit(concurrency: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    if (active >= concurrency || queue.length === 0) return;
    active++;
    queue.shift()!();
  };
  return <T>(fn: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      queue.push(() => {
        fn().then(resolve, reject).finally(() => { active--; next(); });
      });
      next();
    });
}
async function ensurePLimit(): Promise<typeof pLimit> {
  if (pLimit) return pLimit;
  if (!pLimitReady) {
    pLimitReady = (async () => {
      try {
        pLimit = (await import("p-limit")).default;
      } catch {
        pLimit = fallbackPLimit as unknown as typeof pLimit;
      }
    })();
  }
  await pLimitReady;
  return pLimit;
}

// 解析 FLOOD_WAIT 错误中的等待秒数；非 flood 错返回 null
function getFloodWaitSeconds(error: unknown): number | null {
  const msg = error instanceof Error ? error.message : String(error || "");
  // teleproto 抛出的 RPCError 里通常带 "FLOOD_WAIT_X" 或 "wait of N seconds"
  let m = msg.match(/FLOOD_WAIT_(\d+)/);
  if (m) return parseInt(m[1], 10);
  m = msg.match(/wait of (\d+) seconds?/i);
  if (m) return parseInt(m[1], 10);
  // teleproto FloodWaitError 的 seconds 字段
  const seconds = (error as any)?.seconds;
  if (typeof seconds === "number" && Number.isFinite(seconds)) return seconds;
  return null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ==================== 配置常量 ====================
const CONFIG = {
  MESSAGE_AUTO_DELETE: 10,
  HELP_AUTO_DELETE: 60,
  BATCH_CONCURRENCY: 4, // 批量封禁/解封/权限核查并发，防 FLOOD
  RESOLVE_CONCURRENCY: 4, // 跨管理群解析用户并发
  CACHE_TTL_MS: 24 * 3600 * 1000,
  CACHE_DB_NAME: "aban_cache.json"
};

// ==================== 帮助文本 ====================
const HELP_TEXT = `<b>封禁管理</b>

<code>${mainPrefix}aban</code> 查看本帮助
<code>${mainPrefix}kick</code> 踢出（可重新入群）
<code>${mainPrefix}ban</code> 封禁并清理其在当前群的消息
<code>${mainPrefix}unban</code> 解封
<code>${mainPrefix}mute [time]</code> 禁言，如 60s/5m/1h/1d，不填则永久
<code>${mainPrefix}unmute</code> 解禁言（不会解除封禁）
<code>${mainPrefix}sb</code> 在全部有封禁权的群批量封禁
<code>${mainPrefix}unsb</code> 在全部有封禁权的群批量解封
<code>${mainPrefix}refresh</code> 刷新管理群缓存

目标：回复消息 / <code>@用户名</code> / <code>用户ID</code>，如 <code>${mainPrefix}mute 5m</code> 回复使用、<code>${mainPrefix}ban @用户名</code>
目标是管理员时，命令后加 <code>true</code> 确认，如 <code>${mainPrefix}ban @用户名 true</code>
<code>用户ID</code> 不要求对方在当前群；会从会话缓存与管理群解析
基础群仅支持 kick/ban 移出，不支持 mute/unban/unmute`;

// ==================== 工具函数 ====================
// __PURE_HELPERS_START__
// 解析时间字符串
function parseTimeString(timeStr?: string): number {
  if (!timeStr) return 0; // 无参数返回0（永久）
  const m = /^(\d+)([smhd])$/i.exec(timeStr.trim());
  if (!m) return -1; // 格式无效，调用方报错，避免误变永久
  const num = parseInt(m[1], 10);
  if (!Number.isFinite(num) || num <= 0) return -1;
  const unit = m[2].toLowerCase();
  const secs = unit === 'd' ? num * 86400 : unit === 'h' ? num * 3600 : unit === 'm' ? num * 60 : num;
  return secs > 366 * 86400 ? -1 : secs; // 上限 366 天，防溢出误变永久/立即解除
}

function formatDuration(seconds: number): string {
  if (seconds >= 86400) return `${Math.floor(seconds / 86400)}d`;
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)}m`;
  return `${seconds}s`;
}

// 命令参数：按任意空白切分，去掉命令本身
function splitArgs(messageText?: string | null): string[] {
  const parts = (messageText || "").trim().split(/\s+/).filter(Boolean);
  return parts.slice(1);
}

type ParsedArgs = {
  target?: string;
  confirm: boolean;
  duration: number; // 0 = 永久（仅 mute）
  invalid?: string;
};

/**
 * 解析目标 / 确认位 / 禁言时长，顺序任意：
 * 回复 + `.mute 5m`、`.mute @user 5m`、`.ban @user true` 都可。
 * 形似时长但格式错误（如 5min、5x、0m、999d）直接报错，
 * 绝不静默降级为永久禁言。裸数字始终是用户 ID，不是秒数。
 */
function parseCommandArgs(args: string[], allowDuration: boolean): ParsedArgs {
  let target: string | undefined;
  let confirm = false;
  let duration = 0;
  let durationSeen = false;
  for (const arg of args) {
    const lower = arg.toLowerCase();
    if (lower === "true" || lower === "confirm") { confirm = true; continue; }
    if (lower === "false") { continue; }
    if (allowDuration && /^\d+[smhd]$/i.test(arg)) {
      if (durationSeen) return { confirm, duration, invalid: "时长只能填一个" };
      durationSeen = true;
      duration = parseTimeString(arg);
      if (duration < 0) return { confirm, duration: 0, invalid: `时长无效：${arg}（可用 60s/5m/1h/1d，上限 366d）` };
      continue;
    }
    if (allowDuration && /^\d+(\.\d+)?[a-z]+$/i.test(arg)) {
      return { confirm, duration: 0, invalid: `时长格式无效：${arg}，请用如 60s/5m/1h/1d` };
    }
    if (!target) target = arg;
    // 其余多余词（如备注）忽略，不当目标
  }
  return { target, confirm, duration };
}
// __PURE_HELPERS_END__

// ==================== 缓存管理器 ====================
type CacheData = {
  cache: Record<string, any>;
};

class CacheManager {
  private db: Store<CacheData> | null = null;
  private static instance: CacheManager;
  private initPromise: Promise<void>;
  private writeQueue: Promise<void> = Promise.resolve();

  private constructor() {
    this.initPromise = this.initDb();
  }

  static getInstance(): CacheManager {
    if (!this.instance) {
      this.instance = new CacheManager();
    }
    return this.instance;
  }

  private async initDb(): Promise<void> {
    try {
      const dir = createDirectoryInAssets("aban");
      const dbPath = path.join(dir, CONFIG.CACHE_DB_NAME);
      this.db = await openStore<CacheData>(dbPath, { cache: {} }) as any;
      if (!this.db!.data || typeof this.db!.data !== "object") {
        this.db!.data = { cache: {} };
        await this.db!.write();
      } else if (!this.db!.data.cache || typeof this.db!.data.cache !== "object" || Array.isArray(this.db!.data.cache)) {
        this.db!.data.cache = {};
        await this.db!.write();
      }
      // 缓存含群 accessHash，收紧权限（best-effort，失败不影响功能）
      try { fs.chmodSync(dir, 0o700); } catch {}
      try { fs.chmodSync(dbPath.replace(/\.json$/, ".jsonl"), 0o600); } catch {}
    } catch (error) {
      // 缓存不可用时降级为无缓存运行，不让整条命令失败
      console.error(`[aban] 缓存初始化失败，降级无缓存: ${error instanceof Error ? error.message : error}`);
      this.db = null;
    }
  }

  async get(key: string): Promise<any> {
    await this.initPromise;
    if (!this.db) return null;
    return this.db.data.cache[key] ?? null;
  }

  async set(key: string, value: any): Promise<void> {
    await this.initPromise;
    if (!this.db) return;
    // 串行写，避免并发 set 互相覆盖/丢更新
    const run = async () => {
      this.db!.data.cache[key] = value;
      await this.db!.write();
    };
    this.writeQueue = this.writeQueue.then(run, run);
    await this.writeQueue;
  }
}

// ==================== 用户解析器 ====================
type ResolvedTarget = {
  user: any;
  uid: number | null;
  participant?: any;
  source: "reply" | "username" | "numeric" | "unknown";
  resolutionError?: string;
  chatType?: "channel" | "chat" | "private" | "unknown";
};

class UserResolver {
  static async resolveTarget(
    client: TelegramClient,
    message: Api.Message,
    targetArg?: string
  ): Promise<ResolvedTarget> {
    // 目标已由 parseCommandArgs 剥离确认位/时长；无目标时回落到回复消息
    if (targetArg) {
      return await this.resolveFromString(client, message, targetArg);
    }
    
    // 从回复消息解析
    const reply = await safeGetReplyMessage(message);
    if (reply?.senderId) {
      const uid = Number(reply.senderId);
      const sender = await this.getReplySender(reply);
      const participant = sender instanceof Api.User
        ? await this.safeGetInputEntity(client, sender)
        : await this.safeGetInputEntity(client, uid);
      const fallbackParticipant = participant || await this.resolveParticipantFromContext(client, message, uid, sender);

      return {
        user: sender || reply.sender,
        uid,
        participant: fallbackParticipant,
        source: "reply",
        resolutionError: fallbackParticipant ? undefined : "TARGET_ENTITY_UNRESOLVABLE",
        chatType: this.getChatType(message),
      };
    }
    
    return { user: null, uid: null, source: "unknown", resolutionError: "NO_TARGET", chatType: this.getChatType(message) };
  }

  private static async resolveFromString(
    client: TelegramClient,
    message: Api.Message,
    target: string
  ): Promise<ResolvedTarget> {
    try {
      // @username 格式
      if (target.startsWith("@")) {
        const entity = await this.safeGetEntity(client, target);
        const participant = entity ? await this.safeGetInputEntity(client, entity) : undefined;
        const uid = entity?.id ? Number(entity.id) : null;
        const fallbackParticipant = uid
          ? participant || await this.resolveParticipantFromContext(client, message, uid, entity)
          : undefined;
        return {
          user: entity,
          uid,
          participant: fallbackParticipant,
          source: "username",
          resolutionError: fallbackParticipant || uid === null ? undefined : "TARGET_ENTITY_UNRESOLVABLE",
          chatType: this.getChatType(message),
        };
      }
      
      // 纯数字 ID（不要求目标在当前聊天）；负数是 marked 群/频道 ID，不是用户
      if (/^\d+$/.test(target)) {
        const userId = parseInt(target, 10);
        if (!Number.isSafeInteger(userId) || userId <= 0) {
          return { user: null, uid: null, source: "unknown", resolutionError: "INVALID_TARGET", chatType: this.getChatType(message) };
        }
        const resolved = await this.resolveNumericUser(client, message, userId);
        return {
          user: resolved.user,
          uid: userId,
          participant: resolved.participant,
          source: "numeric",
          resolutionError: resolved.participant ? undefined : "TARGET_ENTITY_UNRESOLVABLE",
          chatType: this.getChatType(message),
        };
      }
    } catch (error) {
      console.error(`[UserResolver] 解析失败: ${error}`);
    }
    
    return { user: null, uid: null, source: "unknown", resolutionError: "INVALID_TARGET", chatType: this.getChatType(message) };
  }

  private static async getReplySender(reply: Api.Message): Promise<any> {
    try {
      return await (reply as any).getSender?.();
    } catch {
      return reply.sender;
    }
  }

  private static getChatType(message: Api.Message): "channel" | "chat" | "private" | "unknown" {
    if ((message as any).isChannel) return "channel";
    if ((message as any).isGroup) return "chat";
    if ((message as any).isPrivate) return "private";
    return "unknown";
  }

  private static async safeGetEntity(
    client: TelegramClient,
    target: any
  ): Promise<any | null> {
    try {
      return await client.getEntity(target);
    } catch {
      return null;
    }
  }

  private static async safeGetInputEntity(
    client: TelegramClient,
    target: any
  ): Promise<any | undefined> {
    try {
      return await client.getInputEntity(target);
    } catch {
      return undefined;
    }
  }

  private static async resolveParticipantFromContext(
    client: TelegramClient,
    message: Api.Message,
    userId: number,
    knownEntity?: any
  ): Promise<any | undefined> {
    const chat = (message as any).peerId;
    if (!chat) {
      return undefined;
    }

    if ((message as any).isChannel) {
      try {
        // 优先 getParticipant(accessHash=0)：目标是成员/可解析时一次成功，且不要求“当前页”
        const viaPart = await this.resolveUserViaGetParticipant(client, chat, userId);
        if (viaPart) return viaPart;

        let offset = 0;
        const limit = 200;
        for (let i = 0; i < 5; i++) {
          const res: any = await client.invoke(
            new Api.channels.GetParticipants({
              channel: chat,
              filter: new Api.ChannelParticipantsRecent(),
              offset,
              limit,
              hash: 0 as any,
            })
          );

          const participants: any[] = res?.participants || [];
          const users: any[] = res?.users || [];
          const matchedUser = users.find((u) => Number(u?.id) === userId);
          if (matchedUser) {
            const input = await this.safeGetInputEntity(client, matchedUser);
            if (input) {
              return input;
            }
          }

          if (!participants.length) break;
          offset += participants.length;
        }
      } catch {
        return undefined;
      }
    }

    if ((message as any).isGroup) {
      try {
        void knownEntity;
        const chatId = Number((chat as any)?.chatId ?? (chat as any)?.id);
        if (!Number.isFinite(chatId)) {
          return undefined;
        }

        const full: any = await client.invoke(
          new Api.messages.GetFullChat({
            chatId: bigInt(chatId),
          })
        );

        const participants = full?.fullChat?.participants;
        if (!participants || participants instanceof Api.ChatParticipantsForbidden) {
          return undefined;
        }

        const users: any[] = full?.users || [];
        const matchedUser = users.find((u) => Number(u?.id) === userId);
        if (matchedUser) {
          return await this.safeGetInputEntity(client, matchedUser);
        }
      } catch {
        return undefined;
      }
    }

    return undefined;
  }

  /**
   * 按用户数字 ID 解析 InputPeer。
   * 目标不必在当前聊天：本地缓存 → 当前群 → 跨管理群 getParticipant → 频道 accessHash=0 试探。
   */
  private static async resolveNumericUser(
    client: TelegramClient,
    message: Api.Message,
    userId: number,
  ): Promise<{ user: any; participant?: any }> {
    let entity = await this.safeGetEntity(client, userId);
    let participant = entity
      ? await this.safeGetInputEntity(client, entity)
      : await this.safeGetInputEntity(client, userId);

    if (!participant) {
      participant = await this.resolveParticipantFromContext(client, message, userId, entity);
    }

    // 当前频道/超群：getParticipant(accessHash=0) 可回填实体（即使目标已不在群，有时仍可）
    if (!participant && (message as any).isChannel) {
      participant = await this.resolveUserViaGetParticipant(client, (message as any).peerId, userId);
      if (!entity && participant) {
        entity = await this.safeGetEntity(client, userId);
      }
    }

    if (!participant) {
      const cross = await this.resolveUserAcrossManagedGroups(client, userId, (message as any).peerId);
      if (cross.participant) {
        participant = cross.participant;
        if (!entity && cross.entity) entity = cross.entity;
      }
    }

    // 频道/超群：仍无 hash 时用 accessHash=0 试探（预封禁场景）
    if (!participant && (message as any).isChannel) {
      try {
        participant = new Api.InputPeerUser({
          userId: bigInt(userId),
          accessHash: bigInt(0),
        });
      } catch {
        participant = undefined;
      }
    }

    return { user: entity, participant };
  }

  /** 频道内用裸 userId + accessHash 0 解析成员 */
  private static async resolveUserViaGetParticipant(
    client: TelegramClient,
    chat: any,
    userId: number,
  ): Promise<any | undefined> {
    if (!chat || !userId) return undefined;
    try {
      const res: any = await client.invoke(
        new Api.channels.GetParticipant({
          channel: chat,
          participant: new Api.InputPeerUser({
            userId: bigInt(userId),
            accessHash: bigInt(0),
          }),
        })
      );
      const matched = (res?.users || []).find((u: any) => Number(u?.id) === userId);
      if (matched) {
        return await this.safeGetInputEntity(client, matched);
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  /**
   * 在管理群中按 userId 解析实体；目标不必与命令同群。
   */
  private static async resolveUserAcrossManagedGroups(
    client: TelegramClient,
    userId: number,
    excludePeer?: any,
  ): Promise<{ participant?: any; entity?: any }> {
    if (!userId) return {};
    let groups: ManagedGroup[] = [];
    try {
      groups = await GroupManager.getManagedGroups(client);
    } catch {
      return {};
    }
    if (!groups.length) return {};

    const excludeId = excludePeer
      ? Number(
          excludePeer?.channelId ??
            excludePeer?.chatId ??
            excludePeer?.userId ??
            excludePeer?.id ??
            0,
        )
      : 0;

    const ordered = [
      ...groups.filter((g) => g.kind === "channel"),
      ...groups.filter((g) => g.kind === "chat"),
    ];

    const limit = (await ensurePLimit())(CONFIG.RESOLVE_CONCURRENCY);
    let found: { participant?: any; entity?: any } = {};

    await Promise.all(
      ordered.map((group) =>
        limit(async () => {
          if (found.participant) return;
          if (excludeId && Number(group.id) === excludeId) return;
          try {
            if (group.kind === "channel") {
              const channel = await resolveChannelInput(client, group);
              const res: any = await client.invoke(
                new Api.channels.GetParticipant({
                  channel: channel as any,
                  participant: new Api.InputPeerUser({
                    userId: bigInt(userId),
                    accessHash: bigInt(0),
                  }),
                })
              );
              const matched = (res?.users || []).find((u: any) => Number(u?.id) === userId);
              if (matched && !found.participant) {
                const input = await this.safeGetInputEntity(client, matched);
                if (input) found = { participant: input, entity: matched };
              }
              return;
            }

            const full: any = await client.invoke(
              new Api.messages.GetFullChat({
                chatId: bigInt(Math.abs(Number(group.id))),
              })
            );
            const matched = (full?.users || []).find((u: any) => Number(u?.id) === userId);
            if (matched && !found.participant) {
              const input = await this.safeGetInputEntity(client, matched);
              if (input) found = { participant: input, entity: matched };
            }
          } catch {
            // skip
          }
        }),
      ),
    );

    return found;
  }

  static formatUser(user: any, userId: number): string {
    if (user?.firstName || user?.first_name) {
      let name = user.firstName || user.first_name || String(userId);
      if (user.lastName || user.last_name) {
        name += ` ${user.lastName || user.last_name}`;
      }
      if (user.username) {
        name += ` (@${user.username})`;
      }
      return name;
    } else if (user?.title) {
      return `频道: ${user.title}${user.username ? ` (@${user.username})` : ''}`;
    }
    return String(userId);
  }
}

// ==================== 消息管理器 ====================
class MessageManager {
  static async smartEdit(
    message: Api.Message,
    text: string,
    deleteAfter: number = CONFIG.MESSAGE_AUTO_DELETE,
    parseMode: "html" | "md" = "html"
  ): Promise<Api.Message> {
    try {
      const client = await getGlobalClient();
      if (!client) return message;

      const doEdit = () => client.editMessage(message.peerId, {
        message: message.id,
        text: text,
        parseMode: parseMode,
        linkPreview: false,
      });
      try {
        await doEdit();
      } catch (editError) {
        const floodSecs = getFloodWaitSeconds(editError);
        if (floodSecs === null || floodSecs > 8) throw editError;
        await sleep((floodSecs + 1) * 1000);
        await doEdit();
      }

      if (deleteAfter > 0) {
        const lifecycle = getCurrentGenerationContext();
        if (lifecycle) {
          lifecycle.setTimeout(async () => {
            try {
              await client.deleteMessages(message.peerId, [message.id], {
                revoke: true,
              });
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e);
              if (!msg.includes('MESSAGE_ID_INVALID')) {
                console.error(`删除消息失败: ${e}`);
              }
            }
          }, deleteAfter * 1000, { label: 'aban:smartEdit-delayed-delete' });
        }
      }

      return message;
    } catch (error: any) {
      const errMsg = error.message || String(error);
      if (errMsg.includes('MESSAGE_ID_INVALID')) {
        // Expected when the target message was already deleted - not actionable
      } else {
        console.error(`编辑消息失败: ${errMsg}`);
      }
      return message;
    }
  }
}

// ==================== 权限管理器 ====================
type ManagedGroup = {
  id: number;
  title: string;
  kind: ChatKind;
  // bigint 序列化为字符串。channel 必填；basic group 不需要
  accessHash?: string;
};

/**
 * 把 ManagedGroup 转成可以直接喂给 Api.channels.* 的 channel 参数。
 * - channel 有 accessHash → 构造完整 InputChannel，直接走，不触发 GetChannels 兜底
 * - channel 无 accessHash（旧缓存或未填）→ 通过 getInputEntity 让 teleproto 自行解析
 * - basic group → 返回裸 id（调用方应通过 kind 分流到 messages.* 路径）
 */
async function resolveChannelInput(
  client: TelegramClient,
  group: ManagedGroup
): Promise<any> {
  if (group.kind !== 'channel') {
    return group.id;
  }
  if (group.accessHash) {
    return new Api.InputChannel({
      channelId: bigInt(group.id),
      accessHash: bigInt(group.accessHash),
    });
  }
  // 兜底：让 teleproto 走自己的 entity cache / dialogs 解析
  return await client.getInputEntity(group.id);
}

/**
 * 把 ManagedGroup 转成 PermissionManager 那一组方法能识别的 chatId。
 * - channel：返回 InputChannel（带 accessHash），走 Api.channels.GetParticipant
 * - basic group：返回 PeerChat-like 对象，让 getChatKind/getBasicGroupChatId 走 chat 路径
 */
async function resolvePermissionTarget(
  client: TelegramClient,
  group: ManagedGroup
): Promise<any> {
  if (group.kind === 'chat') {
    return { className: 'PeerChat', chatId: bigInt(group.id) };
  }
  return await resolveChannelInput(client, group);
}

class PermissionManager {
  private static getChatKind(chatId: any): ChatKind {
    const className = chatId?.className;
    if (className === 'PeerChat' || className === 'Chat') {
      return 'chat';
    }
    return 'channel';
  }

  private static getBasicGroupChatId(chatId: any): number {
    return Number(chatId?.chatId ?? chatId?.id ?? chatId);
  }

  private static async getBasicGroupParticipants(client: TelegramClient, chatId: any): Promise<any[] | null> {
    const full = await client.invoke(
      new Api.messages.GetFullChat({
        chatId: bigInt(this.getBasicGroupChatId(chatId)),
      })
    ) as any;

    const participants = full?.fullChat?.participants;
    if (!participants || participants instanceof Api.ChatParticipantsForbidden) {
      return null;
    }
    return participants.participants || null;
  }

  private static isBasicAdmin(participants: any[], userId: number): boolean {
    const p = participants.find((x: any) => Number(x?.userId) === userId);
    return p instanceof Api.ChatParticipantCreator || p instanceof Api.ChatParticipantAdmin;
  }

  /**
   * 我在此群是否有封禁权。true=有 false=确定没有 null=无法核实。
   * 频道/超群要求 banUsers（仅 deleteMessages 不够）；基础群管理员即可。
   */
  static async checkMyBanPermission(
    client: TelegramClient,
    chatId: any
  ): Promise<boolean | null> {
    try {
      const me = await safeGetMe(client);
      if (!me) return null;
      if (this.getChatKind(chatId) === 'chat') {
        const participants = await this.getBasicGroupParticipants(client, chatId);
        if (!participants) return null;
        return this.isBasicAdmin(participants, Number((me as any).id));
      }
      const res = await client.invoke(
        new Api.channels.GetParticipant({ channel: chatId, participant: me.id })
      );
      const p = res.participant;
      if (p instanceof Api.ChannelParticipantCreator) return true;
      if (p instanceof Api.ChannelParticipantAdmin) return !!p.adminRights?.banUsers;
      return false;
    } catch (error) {
      console.error(`[aban] 核查自身封禁权限失败: ${error instanceof Error ? error.message : error}`);
      return null;
    }
  }

  /** true=管理员 false=确定不是 null=无法核实（非未入群类错误） */
  static async isTargetAdminChecked(
    client: TelegramClient,
    chatId: any,
    userId: number,
    participant?: any
  ): Promise<boolean | null> {
    try {
      if (this.getChatKind(chatId) === 'chat') {
        const participants = await this.getBasicGroupParticipants(client, chatId);
        if (!participants) return null;
        return this.isBasicAdmin(participants, userId);
      }
      const res = await client.invoke(
        new Api.channels.GetParticipant({ channel: chatId, participant: participant ?? userId })
      );
      const p = res.participant;
      return p instanceof Api.ChannelParticipantCreator || p instanceof Api.ChannelParticipantAdmin;
    } catch (error: any) {
      const m = error?.message || String(error || "");
      if (/USER_NOT_PARTICIPANT|PARTICIPANT_ID_INVALID|USER_ID_INVALID/.test(m)) return false;
      return null;
    }
  }

  /**
   * 目标在频道/超群的 bannedRights；无限制/非被封禁成员返回 null，
   * 查询失败返回 undefined（调用方自行决定是否继续）。
   */
  static async getTargetBannedRights(
    client: TelegramClient,
    chatId: any,
    participant: any
  ): Promise<Api.ChatBannedRights | null | undefined> {
    try {
      const res: any = await client.invoke(
        new Api.channels.GetParticipant({ channel: chatId, participant })
      );
      const p = res?.participant;
      if (p instanceof Api.ChannelParticipantBanned) return p.bannedRights ?? null;
      return null;
    } catch (error: any) {
      const m = error?.message || String(error || "");
      if (/USER_NOT_PARTICIPANT|PARTICIPANT_ID_INVALID|USER_ID_INVALID/.test(m)) return null;
      console.error(`[aban] 查询目标封禁状态失败: ${m}`);
      return undefined;
    }
  }

  static async canDeleteMessages(
    client: TelegramClient,
    chatId: any
  ): Promise<boolean> {
    try {
      const me = await safeGetMe(client);
      if (!me) return false;
      if (this.getChatKind(chatId) === 'chat') {
        const participants = await this.getBasicGroupParticipants(client, chatId);
        if (!participants) return false;
        return this.isBasicAdmin(participants, Number((me as any).id));
      }
      const res = await client.invoke(
        new Api.channels.GetParticipant({ channel: chatId, participant: me.id })
      );
      const p = res.participant;
      if (p instanceof Api.ChannelParticipantCreator) return true;
      if (p instanceof Api.ChannelParticipantAdmin) return !!p.adminRights?.deleteMessages;
      return false;
    } catch {
      return false;
    }
  }
}

// ==================== 群组管理器 ====================
class GroupManager {
  private static cache = CacheManager.getInstance();
  // v6 起只收有 banUsers 的群（v5 含仅 deleteMessages 的群，批量封禁必失败）
  private static CACHE_KEY = "managed_groups_v6";
  private static LEGACY_CACHE_KEY = "managed_groups_v5";

  private static sanitizeGroups(raw: any): ManagedGroup[] {
    if (!Array.isArray(raw)) return [];
    return raw.filter((g: any) =>
      g && Number.isFinite(Number(g.id)) && Number(g.id) !== 0 &&
      (g.kind === "channel" || g.kind === "chat")
    ).map((g: any) => ({
      id: Number(g.id),
      title: String(g.title || "Unknown"),
      kind: g.kind,
      accessHash: g.accessHash != null ? String(g.accessHash) : undefined,
    }));
  }

  /**
   * teleproto Dialog.entity（Channel/Chat）自带 creator/adminRights，
   * 本地过滤零逐群 RPC。只收有封禁权的群：sb/unsb 的前提。
   */
  private static dialogHasBanRights(dialog: any): boolean {
    const entity = dialog?.entity;
    if (!entity) return false;
    if (entity.creator) return true;
    if (dialog.isGroup && !dialog.isChannel) {
      // 基础群管理员无细分权限，adminRights 存在即管理员
      return !!entity.adminRights;
    }
    return !!entity.adminRights?.banUsers;
  }

  /**
   * 有封禁权的群列表。缓存 24h；force 时强制重建（refresh）。
   * 拉取失败时回退到旧缓存（含旧格式），无旧缓存才抛错，
   * 不再把失败伪装成「无管理群组」。
   */
  static async getManagedGroups(
    client: TelegramClient,
    force = false
  ): Promise<ManagedGroup[]> {
    const cached = await this.cache.get(this.CACHE_KEY);
    const cachedGroups = cached && !Array.isArray(cached) ? this.sanitizeGroups(cached.groups) : [];
    const cacheFresh = !force && cached && !Array.isArray(cached) && Array.isArray(cached.groups)
      && typeof cached.ts === "number" && Date.now() - cached.ts < CONFIG.CACHE_TTL_MS;
    if (cacheFresh) return cachedGroups;

    try {
      // getDialogs({}) 默认拉全部对话（含归档）；旧代码传 folderId 是无效参数，
      // 第二次调用纯属重复拉取，已去掉。
      const dialogs = await client.getDialogs({});
      const groups: ManagedGroup[] = [];
      let skippedNoRights = 0;
      for (const dialog of dialogs || []) {
        if (!(dialog.isChannel || dialog.isGroup)) continue;
        if (!this.dialogHasBanRights(dialog)) {
          skippedNoRights++;
          continue;
        }
        const isChannel = !(dialog.isGroup && !dialog.isChannel);
        const rawHash = isChannel ? (dialog.entity as any)?.accessHash : undefined;
        // ⚠️ dialog.id 是 marked id；API 需要 entity 上的 raw 正数 id
        const rawId = Number(dialog.entity?.id ?? dialog.id);
        if (!Number.isFinite(rawId) || rawId === 0) continue;
        groups.push({
          id: Math.abs(rawId),
          title: dialog.title || "Unknown",
          kind: isChannel ? 'channel' as const : 'chat' as const,
          accessHash: rawHash != null ? String(rawHash) : undefined,
        });
      }
      console.log(
        `[GroupManager] 有封禁权群组 ${groups.length}（跳过无封禁权 ${skippedNoRights}）`
      );
      await this.cache.set(this.CACHE_KEY, { ts: Date.now(), groups });
      return groups;
    } catch (error) {
      console.error(`[GroupManager] 获取群组失败: ${error instanceof Error ? error.message : error}`);
      if (cachedGroups.length > 0) return cachedGroups;
      const legacy = await this.cache.get(this.LEGACY_CACHE_KEY);
      const legacyGroups = this.sanitizeGroups(Array.isArray(legacy) ? legacy : legacy?.groups);
      if (legacyGroups.length > 0) return legacyGroups;
      throw error;
    }
  }
}

// ==================== 封禁操作管理器 ====================
type BatchGroupFailure = {
  group: ManagedGroup;
  reason: string;
};

type ChatKind = "channel" | "chat";

type BatchBanResult = {
  success: number;
  failed: number;
  skipped: number;
  failedGroups: string[];
  failureDetails: BatchGroupFailure[];
  successGroupIds: number[];
  unresolved: boolean;
  unresolvedReason?: string;
};

type ActionResult = {
  ok: boolean;
  reason?: string; // Telegram RPC 错误码或内部原因，展示给用户
  partial?: string; // 部分成功说明（如踢出时已封禁但解封失败）
};

class BanManager {
  static async resolveParticipant(
    client: TelegramClient,
    userId: number,
    participant?: any
  ): Promise<any> {
    if (participant) return participant;
    return client.getInputEntity(userId);
  }

  static getErrorReason(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error || "UNKNOWN_ERROR");
    // 优先取 Telegram RPC 错误码；勿用 /[A-Z_]{3,}/ 以免命中 "Telegram API error" 里的 API
    const rpcCodes = message.match(/\b[A-Z][A-Z0-9_]{4,}\b/g) || [];
    const skip = new Set(["TELEGRAM", "ERROR", "UNKNOWN", "UNKNOWN_ERROR"]);
    for (const code of rpcCodes) {
      if (skip.has(code) || code === "API") continue;
      return code;
    }
    const textField = (error as any)?.text;
    if (typeof textField === "string" && /^[A-Z][A-Z0-9_]{3,}$/.test(textField)) {
      return textField;
    }
    return message.slice(0, 80) || "UNKNOWN_ERROR";
  }

  private static getChatKind(chatId: any): ChatKind {
    if (chatId?.kind === 'chat' || chatId?.kind === 'channel') return chatId.kind;
    const className = chatId?.className;
    if (className === 'PeerChat' || className === 'Chat') return 'chat';
    return 'channel';
  }

  private static getBasicGroupChatId(chatId: any): number {
    return Math.abs(Number(chatId?.chatId ?? chatId?.id ?? chatId));
  }

  /** FLOOD_WAIT ≤8s 时等完重试一次，其余错误原样抛出 */
  private static async invokeWithFloodRetry<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      const floodSecs = getFloodWaitSeconds(error);
      if (floodSecs === null || floodSecs > 8) throw error;
      await sleep((floodSecs + 1) * 1000);
      return await fn();
    }
  }

  // 封禁：全部限制（含新版细粒度 send* 字段，漏填会被绕过）
  private static banRights(until = 0): Api.ChatBannedRights {
    return new Api.ChatBannedRights({
      untilDate: until,
      viewMessages: true,
      sendMessages: true,
      sendMedia: true,
      sendStickers: true,
      sendGifs: true,
      sendGames: true,
      sendInline: true,
      embedLinks: true,
      sendPolls: true,
      changeInfo: true,
      inviteUsers: true,
      pinMessages: true,
      manageTopics: true,
      sendPhotos: true,
      sendVideos: true,
      sendRoundvideos: true,
      sendAudios: true,
      sendVoices: true,
      sendDocs: true,
      sendPlain: true,
      sendReactions: true,
    });
  }

  // 禁言：能看不能发（含投票/置顶/改群信息/邀请/话题/表情回应）
  private static muteRights(until: number): Api.ChatBannedRights {
    return new Api.ChatBannedRights({
      untilDate: until,
      sendMessages: true,
      sendMedia: true,
      sendStickers: true,
      sendGifs: true,
      sendGames: true,
      sendInline: true,
      embedLinks: true,
      sendPolls: true,
      changeInfo: true,
      inviteUsers: true,
      pinMessages: true,
      manageTopics: true,
      sendPhotos: true,
      sendVideos: true,
      sendRoundvideos: true,
      sendAudios: true,
      sendVoices: true,
      sendDocs: true,
      sendPlain: true,
      sendReactions: true,
    });
  }

  private static async applyBanLikeAction(
    client: TelegramClient,
    chatId: any,
    resolvedParticipant: any,
    bannedRights: Api.ChatBannedRights,
    action: 'ban' | 'unban' | 'mute'
  ): Promise<void> {
    if (this.getChatKind(chatId) === 'chat') {
      if (action !== 'ban') throw new Error('BASIC_GROUP_ACTION_UNSUPPORTED');
      await this.invokeWithFloodRetry(() => client.invoke(
        new Api.messages.DeleteChatUser({
          chatId: bigInt(this.getBasicGroupChatId(chatId)),
          userId: resolvedParticipant,
        })
      ));
      return;
    }
    await this.invokeWithFloodRetry(() => client.invoke(
      new Api.channels.EditBanned({
        channel: chatId,
        participant: resolvedParticipant,
        bannedRights,
      })
    ));
  }

  private static async runAction(
    label: string,
    fn: () => Promise<void>
  ): Promise<ActionResult> {
    try {
      await fn();
      return { ok: true };
    } catch (error) {
      const reason = this.getErrorReason(error);
      console.error(`[BanManager] ${label}失败: ${reason} (${error instanceof Error ? error.message : error})`);
      return { ok: false, reason };
    }
  }

  static async banUser(
    client: TelegramClient,
    chatId: any,
    userId: number,
    until: number = 0,
    participant?: any
  ): Promise<ActionResult> {
    return this.runAction('封禁', async () => {
      const resolved = await this.resolveParticipant(client, userId, participant);
      await this.applyBanLikeAction(client, chatId, resolved, this.banRights(until), 'ban');
    });
  }

  static async unbanUser(
    client: TelegramClient,
    chatId: any,
    userId: number,
    participant?: any
  ): Promise<ActionResult> {
    return this.runAction('解封', async () => {
      const resolved = await this.resolveParticipant(client, userId, participant);
      await this.applyBanLikeAction(
        client, chatId, resolved,
        new Api.ChatBannedRights({ untilDate: 0 }), 'unban'
      );
    });
  }

  static async muteUser(
    client: TelegramClient,
    chatId: any,
    userId: number,
    duration: number,
    participant?: any
  ): Promise<ActionResult> {
    return this.runAction('禁言', async () => {
      const resolved = await this.resolveParticipant(client, userId, participant);
      const until = duration === 0 ? 0 : Math.floor(Date.now() / 1000) + duration;
      await this.applyBanLikeAction(client, chatId, resolved, this.muteRights(until), 'mute');
    });
  }

  static async kickUser(
    client: TelegramClient,
    chatId: any,
    userId: number,
    participant?: any
  ): Promise<ActionResult> {
    if (this.getChatKind(chatId) === 'chat') {
      return this.banUser(client, chatId, userId, 0, participant);
    }
    const banned = await this.banUser(client, chatId, userId, 0, participant);
    if (!banned.ok) return banned;
    const unbanned = await this.unbanUser(client, chatId, userId, participant);
    if (!unbanned.ok) {
      // 已封禁但没解封：用户仍处于封禁状态，必须明说，不能只报「踢出失败」
      return { ok: false, reason: unbanned.reason, partial: '已封禁但解封失败，用户仍处于封禁状态，可手动 unban' };
    }
    return { ok: true };
  }

  // 删除用户在当前频道/超群的消息（基础群/私聊无此接口）
  static async deleteHistoryInCurrentChat(
    client: TelegramClient,
    chatId: any,
    userId: number,
    participant?: any
  ): Promise<boolean> {
    try {
      if (this.getChatKind(chatId) === 'chat' || chatId?.className === 'PeerUser') {
        return false;
      }
      const canDelete = await PermissionManager.canDeleteMessages(client, chatId);
      if (!canDelete) return false;
      const resolvedParticipant = participant || await client.getEntity(userId);
      await this.invokeWithFloodRetry(() => client.invoke(
        new Api.channels.DeleteParticipantHistory({
          channel: chatId,
          participant: resolvedParticipant,
        })
      ));
      return true;
    } catch (error: any) {
      if (!/CHANNEL_INVALID|CHAT_ADMIN_REQUIRED|USER_NOT_PARTICIPANT/.test(error?.message || "")) {
        console.error(`[BanManager] 删除消息失败: ${error?.message}`);
      }
      return false;
    }
  }

  /**
   * 批量封禁/解封共用逻辑。
   * 基础群：封禁=移出现有成员；解封无此语义，计 skipped 不计 failed。
   */
  static async batchApply(
    client: TelegramClient,
    groups: ManagedGroup[],
    userId: number,
    participant: any,
    mode: 'ban' | 'unban'
  ): Promise<BatchBanResult> {
    let resolvedParticipant: any;
    try {
      resolvedParticipant = await this.resolveParticipant(client, userId, participant);
    } catch (error) {
      return {
        success: 0,
        failed: groups.length,
        skipped: 0,
        failedGroups: groups.map((g) => g.title),
        failureDetails: [],
        successGroupIds: [],
        unresolved: true,
        unresolvedReason: this.getErrorReason(error),
      };
    }

    const rights = mode === 'ban'
      ? this.banRights(0)
      : new Api.ChatBannedRights({ untilDate: 0 });
    const limit = (await ensurePLimit())(CONFIG.BATCH_CONCURRENCY);

    type OneResult =
      | { status: 'success'; group: ManagedGroup }
      | { status: 'skipped'; group: ManagedGroup }
      | { status: 'failed'; group: ManagedGroup; reason: string };

    const runOne = async (group: ManagedGroup): Promise<OneResult> => {
      if (group.kind === 'chat' && mode === 'unban') {
        return { status: 'skipped', group };
      }
      try {
        await this.invokeWithFloodRetry(async () => {
          if (group.kind === 'chat') {
            return client.invoke(new Api.messages.DeleteChatUser({
              chatId: bigInt(this.getBasicGroupChatId(group.id)),
              userId: resolvedParticipant,
            }));
          }
          const channelInput = await resolveChannelInput(client, group);
          return client.invoke(new Api.channels.EditBanned({
            channel: channelInput,
            participant: resolvedParticipant,
            bannedRights: rights,
          }));
        });
        return { status: 'success', group };
      } catch (error) {
        return { status: 'failed', group, reason: this.getErrorReason(error) };
      }
    };

    const settled = await Promise.allSettled(groups.map((g) => limit(() => runOne(g))));
    const result: BatchBanResult = {
      success: 0, failed: 0, skipped: 0,
      failedGroups: [], failureDetails: [], successGroupIds: [],
      unresolved: false,
    };
    settled.forEach((item, index) => {
      const one: OneResult = item.status === 'fulfilled'
        ? item.value
        : { status: 'failed', group: groups[index], reason: this.getErrorReason(item.reason) };
      if (one.status === 'success') {
        result.success++;
        result.successGroupIds.push(one.group.id);
      } else if (one.status === 'skipped') {
        result.skipped++;
      } else {
        result.failed++;
        result.failedGroups.push(one.group.title);
        result.failureDetails.push({ group: one.group, reason: one.reason });
      }
    });
    return result;
  }
}

// ==================== 命令处理器 ====================
class CommandHandlers {
  private static getActionName(action: string): string {
    const names: Record<string, string> = {
      kick: '踢出', ban: '封禁', unban: '解封',
      mute: '禁言', unmute: '解除禁言'
    };
    return names[action] || action;
  }

  /** 目标校验共用：无目标/无法解析/对自己/系统账号。返回错误文案或 null */
  private static targetError(
    uid: number | null,
    participant: any,
    resolutionError: string | undefined,
    meId: number | null,
    allowWithoutParticipant: boolean
  ): string | null {
    if (!uid || uid <= 0) {
      return resolutionError === 'INVALID_TARGET'
        ? '❌ 目标无效，请用回复消息 / @用户名 / 用户ID'
        : '❌ 获取用户失败，请回复其消息或提供 @用户名 / 用户ID';
    }
    if (meId !== null && meId === uid) return '❌ 不能对自己执行该操作';
    if (uid === 777000 || uid === 42777) return '❌ 不能对 Telegram 系统账号执行该操作';
    if (!participant && !allowWithoutParticipant) {
      return resolutionError === 'TARGET_ENTITY_UNRESOLVABLE'
        ? '❌ 无法解析该用户ID（会话未见过且不在管理群中）。可先回复其一则消息，或确认 ID 正确'
        : '❌ 获取用户失败';
    }
    return null;
  }

  // 单群基础命令处理
  static async handleBasicCommand(
    client: TelegramClient,
    message: Api.Message,
    action: 'kick' | 'ban' | 'unban' | 'mute' | 'unmute'
  ): Promise<void> {
    try {
      const parsed = parseCommandArgs(splitArgs(message.message), action === 'mute');
      if (parsed.invalid) {
        await MessageManager.smartEdit(message, `❌ ${htmlEscape(parsed.invalid)}`);
        return;
      }
      const { user, uid, participant, resolutionError, chatType } =
        await UserResolver.resolveTarget(client, message, parsed.target);

      if (chatType === 'private' || chatType === 'unknown') {
        await MessageManager.smartEdit(message, '❌ 请在群组/频道中使用该命令');
        return;
      }
      if (chatType === 'chat' && action !== 'ban' && action !== 'kick') {
        await MessageManager.smartEdit(message, '❌ 基础群不支持禁言/解封语义，仅支持 kick/ban 移出');
        return;
      }

      const me = await safeGetMe(client);
      const meId = me ? Number((me as any).id) : null;
      const allowWithoutParticipant = chatType === 'chat'; // 基础群移出可凭 ID 尝试
      const err = this.targetError(uid, participant, resolutionError, meId, allowWithoutParticipant);
      if (err) {
        await MessageManager.smartEdit(message, err);
        return;
      }

      // 我是否有封禁权（确定没有才拦，无法核实则继续尝试并以结果为准）
      const myPerm = await PermissionManager.checkMyBanPermission(client, message.peerId);
      if (myPerm === false) {
        await MessageManager.smartEdit(message, '❌ 我在此群没有封禁权限（需管理员 banUsers 权限）');
        return;
      }

      // 目标管理员确认：仅破坏性动作需要；unban/unmute 是恢复性动作，不拦
      if (action === 'kick' || action === 'ban' || action === 'mute') {
        const adminChecked = await PermissionManager.isTargetAdminChecked(
          client, message.peerId, uid!, participant
        );
        if (adminChecked !== false && !parsed.confirm) {
          await MessageManager.smartEdit(message, adminChecked
            ? '⚠️ 目标是管理员，请在命令后加上 <code>true</code> 确认执行'
            : '⚠️ 无法核实目标是否为管理员，请在命令后加上 <code>true</code> 确认执行');
          return;
        }
      }

      // mute/unmute 前核查封禁状态：mute 不能把已封禁用户降级成禁言（等于解封），
      // unmute 不能顺手把封禁也解了。查询失败（undefined）时继续尝试。
      if ((action === 'mute' || action === 'unmute') && chatType === 'channel' && participant) {
        const rights = await PermissionManager.getTargetBannedRights(client, message.peerId, participant);
        if (rights?.viewMessages) {
          await MessageManager.smartEdit(message, action === 'mute'
            ? '❌ 目标已被封禁，禁言会解除封禁；如需调整请先 unban'
            : '❌ 目标处于封禁状态，解禁言不会解封；请用 unban');
          return;
        }
        if (action === 'unmute' && rights === null) {
          await MessageManager.smartEdit(message, 'ℹ️ 目标当前未被禁言');
          return;
        }
      }

      const display = UserResolver.formatUser(user, uid!);
      const status = await MessageManager.smartEdit(
        message,
        `⏳ ${this.getActionName(action)}${htmlEscape(display)}...`,
        0
      );

      let result: ActionResult;
      let resultText = '';
      switch (action) {
        case 'kick':
          result = await BanManager.kickUser(client, message.peerId, uid!, participant);
          resultText = `✅ 已踢出 ${htmlEscape(display)}`;
          break;
        case 'ban': {
          // 先封禁成功再删消息，避免封禁失败时消息已被不可逆删除
          result = await BanManager.banUser(client, message.peerId, uid!, 0, participant);
          const deleteSuccess = result.ok && chatType === 'channel'
            ? await BanManager.deleteHistoryInCurrentChat(client, message.peerId, uid!, participant)
            : false;
          resultText = chatType === 'chat'
            ? `✅ 已移出 ${htmlEscape(display)}`
            : `✅ 已封禁 ${htmlEscape(display)}${deleteSuccess ? '（已清理消息）' : ''}`;
          break;
        }
        case 'unban':
          result = await BanManager.unbanUser(client, message.peerId, uid!, participant);
          resultText = `✅ 已解封 ${htmlEscape(display)}`;
          break;
        case 'mute': {
          result = await BanManager.muteUser(client, message.peerId, uid!, parsed.duration, participant);
          const durationText = parsed.duration === 0 ? '永久' : formatDuration(parsed.duration);
          resultText = `✅ 已禁言 ${htmlEscape(display)} ${durationText}`;
          break;
        }
        case 'unmute':
          result = await BanManager.unbanUser(client, message.peerId, uid!, participant);
          resultText = `✅ 已解禁言 ${htmlEscape(display)}`;
          break;
      }

      if (result!.ok) {
        await MessageManager.smartEdit(status, resultText);
      } else {
        const reasonText = result!.reason ? `（${htmlEscape(result!.reason)}）` : '';
        const partialText = result!.partial ? `\n⚠️ ${htmlEscape(result!.partial)}` : '';
        await MessageManager.smartEdit(
          status,
          `❌ ${this.getActionName(action)}失败${reasonText}${partialText}`
        );
      }
    } catch (error: any) {
      console.error(`[aban] ${action} 异常: ${error?.stack || error}`);
      await MessageManager.smartEdit(message, `❌ 操作失败：${htmlEscape(error?.message || String(error))}`);
    }
  }

  /** 统计目标在多少管理群是管理员/无法核实（sb 用） */
  private static async countAdminGroups(
    client: TelegramClient,
    groups: ManagedGroup[],
    uid: number,
    participant: any
  ): Promise<number> {
    const limit = (await ensurePLimit())(CONFIG.BATCH_CONCURRENCY);
    const results = await Promise.allSettled(
      groups.map((group) =>
        limit(async () => {
          const target = await resolvePermissionTarget(client, group);
          const checked = await PermissionManager.isTargetAdminChecked(client, target, uid, participant);
          return checked !== false; // 无法核实按管理员计，要求确认
        })
      )
    );
    return results.filter((r) => r.status === 'fulfilled' && r.value).length;
  }

  private static summarizeReasons(details: BatchGroupFailure[]): string {
    const counts = new Map<string, number>();
    for (const item of details) {
      counts.set(item.reason, (counts.get(item.reason) || 0) + 1);
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([reason, count]) => `${htmlEscape(reason)}×${count}`)
      .join('、');
  }

  private static updateResultLater(status: Api.Message, result: string): void {
    const lc = getCurrentGenerationContext();
    if (lc) {
      lc.setTimeout(() => {
        MessageManager.smartEdit(status, result, 30).catch((e) => {
          console.error(`[aban] 更新结果消息失败: ${e instanceof Error ? e.message : e}`);
        });
      }, 100, { label: 'aban:batch-result-update' });
    } else {
      MessageManager.smartEdit(status, result, 30).catch(() => {});
    }
  }

  // sb / unsb 共用：解析目标 → 管理群 → （sb 查管理员确认）→ 后台批量执行
  private static async handleSuper(
    client: TelegramClient,
    message: Api.Message,
    mode: 'ban' | 'unban'
  ): Promise<void> {
    const label = mode === 'ban' ? '封禁' : '解封';
    try {
      const parsed = parseCommandArgs(splitArgs(message.message), false);
      const { user, uid, participant, resolutionError } =
        await UserResolver.resolveTarget(client, message, parsed.target);

      const me = await safeGetMe(client);
      const meId = me ? Number((me as any).id) : null;
      const err = this.targetError(uid, participant, resolutionError, meId, false);
      if (err) {
        await MessageManager.smartEdit(message, err.replace(
          '可先回复其一则消息，或确认 ID 正确',
          '可先 .refresh 后重试，或回复其一则消息'
        ));
        return;
      }

      const groups = await GroupManager.getManagedGroups(client);
      if (groups.length === 0) {
        await MessageManager.smartEdit(message, '❌ 无有封禁权的群组（刚获得管理权请先 .refresh）');
        return;
      }
      const hasBasicGroups = groups.some((g) => g.kind === 'chat');

      if (mode === 'ban' && !parsed.confirm) {
        const adminGroups = await this.countAdminGroups(client, groups, uid!, participant);
        if (adminGroups > 0) {
          await MessageManager.smartEdit(message,
            `⚠️ 目标在 ${adminGroups} 个管理群中是管理员或无法核实，请在命令后加上 <code>true</code> 确认执行`);
          return;
        }
      }

      const display = UserResolver.formatUser(user, uid!);
      const status = await MessageManager.smartEdit(
        message,
        `${mode === 'ban' ? '⚡' : '🔓'} 在${groups.length}个频道/群组中${label}该用户...`,
        0
      );

      const background = async () => {
        const startTime = Date.now();
        const banResult = await BanManager.batchApply(client, groups, uid!, participant, mode);

        // sb 删当前群消息：只在当前群封禁成功后删，避免封禁失败消息先没了
        let deleteSuccess = false;
        if (mode === 'ban' && (message as any).isChannel) {
          const currentId = Number((message.peerId as any)?.channelId ?? 0);
          if (currentId && banResult.successGroupIds.includes(currentId)) {
            deleteSuccess = await BanManager.deleteHistoryInCurrentChat(
              client, message.peerId, uid!, participant
            );
          }
        }

        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        if (banResult.failureDetails.length > 0) {
          console.warn(
            `[aban:${mode === 'ban' ? 'sb' : 'unsb'}] 失败 ${banResult.failed}/${groups.length}: ` +
            banResult.failureDetails.slice(0, 10).map((d) => `${d.group.title}=${d.reason}`).join(', ')
          );
        }
        const failureSummary = banResult.unresolved
          ? `\n⚠️ 目标实体无法解析：${htmlEscape(banResult.unresolvedReason || 'UNKNOWN_ERROR')}`
          : banResult.failed > 0
            ? `\n⚠️ 失败 ${banResult.failed} 个（${this.summarizeReasons(banResult.failureDetails)}）`
            : '';
        const skippedNote = banResult.skipped > 0
          ? `\nℹ️ 跳过 ${banResult.skipped} 个基础群（不支持跨群解封）`
          : hasBasicGroups && mode === 'ban'
            ? `\nℹ️ 基础群仅移出现有成员，不支持对未入群目标提前封禁`
            : '';
        const deleteNote = mode === 'ban' && (message as any).isChannel
          ? `\n🗑️当前群组消息: ${deleteSuccess ? '✓已清理' : '✗未清理'}`
          : '';
        const result =
          `✅ 在${banResult.success}个频道/群组中${label}该用户 ${htmlEscape(display)}` +
          `${failureSummary}${skippedNote}${deleteNote}\n⏱️${elapsed}s`;
        this.updateResultLater(status, result);
      };

      background().catch(async (error) => {
        console.error(`[aban:${mode}] 后台批量${label}异常: ${error?.stack || error}`);
        await MessageManager.smartEdit(
          status,
          `❌ 批量${label}异常：${htmlEscape(error?.message || String(error))}`,
          30
        ).catch(() => {});
      });
    } catch (error: any) {
      console.error(`[aban:${mode}] 异常: ${error?.stack || error}`);
      await MessageManager.smartEdit(message, `❌ ${htmlEscape(error?.message || String(error))}`);
    }
  }

  static async handleSuperBan(client: TelegramClient, message: Api.Message): Promise<void> {
    return this.handleSuper(client, message, 'ban');
  }

  static async handleSuperUnban(client: TelegramClient, message: Api.Message): Promise<void> {
    return this.handleSuper(client, message, 'unban');
  }
}

// ==================== 插件主类 ====================
class AbanPlugin extends Plugin {
  description: string = HELP_TEXT;

  cleanup(): void {
    // Lifecycle-aware timers are now managed by GenerationContext
    // and cleaned up automatically on reload. No manual cleanup needed.
  }

  private async withClient(
    msg: Api.Message,
    fn: (client: TelegramClient) => Promise<void>
  ): Promise<void> {
    const client = await getGlobalClient();
    if (!client) {
      await MessageManager.smartEdit(msg, "❌ 客户端未初始化");
      return;
    }
    await fn(client);
  }

  cmdHandlers: Record<string, (msg: Api.Message) => Promise<void>> = {
    aban: async (msg) => {
      await MessageManager.smartEdit(msg, HELP_TEXT, CONFIG.HELP_AUTO_DELETE);
    },
    kick: async (msg) => this.withClient(msg, (c) => CommandHandlers.handleBasicCommand(c, msg, 'kick')),
    ban: async (msg) => this.withClient(msg, (c) => CommandHandlers.handleBasicCommand(c, msg, 'ban')),
    unban: async (msg) => this.withClient(msg, (c) => CommandHandlers.handleBasicCommand(c, msg, 'unban')),
    mute: async (msg) => this.withClient(msg, (c) => CommandHandlers.handleBasicCommand(c, msg, 'mute')),
    unmute: async (msg) => this.withClient(msg, (c) => CommandHandlers.handleBasicCommand(c, msg, 'unmute')),
    sb: async (msg) => this.withClient(msg, (c) => CommandHandlers.handleSuperBan(c, msg)),
    unsb: async (msg) => this.withClient(msg, (c) => CommandHandlers.handleSuperUnban(c, msg)),
    refresh: async (msg) => this.withClient(msg, async (client) => {
      const status = await MessageManager.smartEdit(msg, "🔄 刷新中...", 0);
      try {
        // 强制重建；失败时 getManagedGroups 回退旧缓存并在无缓存时抛错，
        // 不再先清缓存导致刷新失败后管理群全丢。
        const groups = await GroupManager.getManagedGroups(client, true);
        await MessageManager.smartEdit(status, `✅ 已刷新 ${groups.length} 个有封禁权的群组`);
      } catch (error: any) {
        console.error(`[aban] refresh 失败: ${error?.stack || error}`);
        await MessageManager.smartEdit(
          status,
          `❌ 刷新失败：${htmlEscape(BanManager.getErrorReason(error))}`
        );
      }
    }),
  };
}

// 导出插件实例
export default new AbanPlugin();
