import { Plugin } from "@utils/pluginBase";
import { Api, TelegramClient } from "teleproto";
import { getGlobalClient } from "@utils/runtimeManager";
import { getPrefixes } from "@utils/pluginManager";
import { createDirectoryInAssets } from "@utils/pathHelpers";
import * as fs from "fs";
import * as path from "path";
import { promisify } from "util";

import { htmlEscape } from "@utils/htmlEscape";

const sleep = promisify(setTimeout);
const CACHE_DIR = createDirectoryInAssets("clean_member", ["clean_member_cache"]);

const prefixes = getPrefixes();
const mainPrefix = prefixes[0];

interface UserInfo {
  id: number;
  username: string;
  first_name: string;
  last_name: string;
  is_deleted: boolean;
  last_online: string | null;
}

interface FailedUserInfo extends UserInfo {
  error_message: string;
}

interface CacheData {
  chat_id: number;
  chat_title: string;
  mode: string;
  day: number;
  search_time: string;
  total_found: number;
  users: UserInfo[];
}

async function ensureDirectories(): Promise<void> {
  try {
    if (!fs.existsSync(CACHE_DIR)) {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
    }
  } catch (error) {
    console.error('Failed to create cache directory:', error);
    throw error;
  }
}

function csvEscape(v: string): string {
  let out = v;
  if (/^[=+\-@\t\r]/.test(out)) out = "'" + out;
  if (/[",\n\r]/.test(out)) out = '"' + out.replace(/"/g, '""') + '"';
  return out;
}

async function generateReport(cacheData: CacheData): Promise<string> {
  await ensureDirectories();
  const timestamp = new Date().toISOString().replace(/[:.]/g, "") + "_" + Math.random().toString(36).slice(2, 8);
  const reportFile = path.join(CACHE_DIR, `report_${cacheData.chat_id}_${cacheData.mode}_${cacheData.day}_${timestamp}.csv`);
  const modeNames: { [key: string]: string } = {
    "1": `未上线超过${cacheData.day}天`,
    "2": `未发言超过${cacheData.day}天`,
    "3": `发言少于${cacheData.day}条`,
    "4": "已注销账户",
    "5": "所有普通成员",
  };
  const csvContent = [
    ["群组清理报告"],
    ["群组名称", cacheData.chat_title],
    ["群组ID", cacheData.chat_id.toString()],
    ["清理条件", modeNames[cacheData.mode] || "未知"],
    ["搜索时间", cacheData.search_time.slice(0, 19)],
    ["符合条件用户数量", cacheData.total_found.toString()],
    [],
    ["用户ID", "用户名", "姓名", "最后上线时间", "是否注销"],
  ];
  for (const user of cacheData.users) {
    const fullName = `${user.first_name} ${user.last_name}`.trim();
    csvContent.push([
      user.id.toString(),
      user.username,
      fullName,
      user.last_online || "未知",
      user.is_deleted ? "是" : "否",
    ]);
  }
  const csvString = csvContent.map((row) => row.map((c) => csvEscape(String(c))).join(",")).join("\n");
  try {
    fs.writeFileSync(reportFile, "\ufeff" + csvString, "utf8");
    console.log(`Report generated: ${reportFile}`);
  } catch (error) {
    console.error('Failed to write report file:', error);
    await sleep(1000);
    fs.writeFileSync(reportFile, "\ufeff" + csvString, "utf8");
  }
  return reportFile;
}

async function generateFailedReport(failedUsers: FailedUserInfo[], chatTitle: string, chatId: number): Promise<string> {
  await ensureDirectories();
  const timestamp = new Date().toISOString().replace(/[:.]/g, "") + "_" + Math.random().toString(36).slice(2, 8);
  const reportFile = path.join(CACHE_DIR, `failed_${chatId}_${timestamp}.csv`);
  const csvContent = [
    ["群组清理失败用户报告"],
    ["群组名称", chatTitle],
    ["群组ID", chatId.toString()],
    ["失败时间", new Date().toISOString().slice(0, 19)],
    ["失败用户数量", failedUsers.length.toString()],
    [],
    ["用户ID", "用户名", "姓名", "最后上线时间", "是否注销", "失败原因"],
  ];
  for (const user of failedUsers) {
    const fullName = `${user.first_name} ${user.last_name}`.trim();
    csvContent.push([
      user.id.toString(),
      user.username,
      fullName,
      user.last_online || "未知",
      user.is_deleted ? "是" : "否",
      user.error_message
    ]);
  }
  const csvString = csvContent.map((row) => row.map((c) => csvEscape(String(c))).join(",")).join("\n");
  try {
    fs.writeFileSync(reportFile, "\ufeff" + csvString, "utf8");
    console.log(`Failed report generated: ${reportFile}`);
  } catch (error) {
    console.error('Failed to write failed report file:', error);
    await sleep(1000);
    fs.writeFileSync(reportFile, "\ufeff" + csvString, "utf8");
  }
  return reportFile;
}

async function checkAdminPermissions(client: TelegramClient, channelEntity: any, needBan: boolean): Promise<boolean> {
  try {
    const me = await client.getMe();
    const result = await client.invoke(new Api.channels.GetParticipant({
      channel: channelEntity,
      participant: me.id
    }));
    const p = result.participant;
    if (p instanceof Api.ChannelParticipantCreator) return true;
    if (p instanceof Api.ChannelParticipantAdmin) {
      return needBan ? !!p.adminRights?.banUsers : true;
    }
    return false;
  } catch (error: any) {
    console.error('Permission check failed:', error?.message || error);
    return false;
  }
}

async function resolveParticipantEntity(client: TelegramClient, user: Api.User | number): Promise<any> {
  // 已注销账号只能用完整 User 上的 accessHash；裸 id 会 getInputEntity 失败
  if (typeof user === "number") {
    return await client.getInputEntity(user);
  }
  try {
    return await client.getInputEntity(user);
  } catch {
    return new Api.InputPeerUser({
      userId: user.id,
      accessHash: user.accessHash ?? (0 as any),
    });
  }
}

async function removeChatMember(client: TelegramClient, channelEntity: any, user: Api.User | number, floodRetries: number = 0): Promise<void> {
  const userId = typeof user === "number" ? user : Number(user.id);
  try {
    const userEntity = await resolveParticipantEntity(client, user);
    console.log(`正在移出用户: ${userId}`);
    await client.invoke(new Api.channels.EditBanned({
      channel: channelEntity,
      participant: userEntity,
      bannedRights: new Api.ChatBannedRights({
        untilDate: Math.floor(Date.now() / 1000) + 60,
        viewMessages: true,
        sendMessages: true,
        sendMedia: true,
        sendStickers: true,
        sendGifs: true,
        sendGames: true,
        sendInline: true,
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
        embedLinks: true,
      }),
    }));
    await sleep(2000 + Math.random() * 1000);
    await client.invoke(new Api.channels.EditBanned({
      channel: channelEntity,
      participant: userEntity,
      bannedRights: new Api.ChatBannedRights({
        untilDate: 0,
        viewMessages: false,
        sendMessages: false,
        sendMedia: false,
        sendStickers: false,
        sendGifs: false,
        sendGames: false,
        sendInline: false,
        sendPolls: false,
        changeInfo: false,
        inviteUsers: false,
        pinMessages: false,
        manageTopics: false,
        sendPhotos: false,
        sendVideos: false,
        sendRoundvideos: false,
        sendAudios: false,
        sendVoices: false,
        sendDocs: false,
        sendPlain: false,
        sendReactions: false,
        embedLinks: false,
      }),
    }));
    console.log(`用户 ${userId} 已移出并解封，可重新加入`);
  } catch (error: any) {
    console.error(`移出用户 ${userId} 失败:`, error);
    if (error.errorMessage && error.errorMessage.includes("FLOOD_WAIT") && floodRetries < 3) {
      const seconds = Number(error.seconds) || parseInt(error.errorMessage.match(/\d+/)?.[0] || "60");
      if (seconds > 120) throw error; // 等太久不挂死任务，记为失败
      console.log(`遇到频率限制，等待 ${seconds} 秒后重试`);
      await sleep(seconds * 1000);
      await removeChatMember(client, channelEntity, user, floodRetries + 1);
    } else if (error.errorMessage && error.errorMessage.includes("USER_NOT_PARTICIPANT")) {
      console.log(`用户 ${userId} 已不在群组中`);
      return;
    } else if (error.errorMessage && error.errorMessage.includes("CHAT_ADMIN_REQUIRED")) {
      console.log(`无权限移出用户 ${userId}（可能是管理员）`);
      throw error;
    } else {
      throw error;
    }
  }
}

function getLastOnlineDays(user: Api.User): number | null {
  if (!user.status) return null;
  if (user.status instanceof Api.UserStatusOnline || user.status instanceof Api.UserStatusRecently) {
    return 0;
  } else if (user.status instanceof Api.UserStatusOffline) {
    if (user.status.wasOnline) {
      const days = Math.floor((Date.now() - Number(user.status.wasOnline) * 1000) / (1000 * 60 * 60 * 24));
      return days;
    }
  } else if (user.status instanceof Api.UserStatusLastWeek) {
    return 3; // 隐私状态是区间：LastWeek 只保证超过约3天，不能当7天
  } else if (user.status instanceof Api.UserStatusLastMonth) {
    return 7; // LastMonth 只保证超过约7天，不能当30天误踢
  }
  return null;
}

interface StreamProcessOptions {
  client: TelegramClient;
  chatEntity: any;
  mode: string;
  day: number;
  adminIds: Set<number>;
  onlySearch: boolean;
  maxRemove?: number;
  statusCallback?: (message: string, forceUpdate?: boolean) => Promise<void>;
  modeNames: { [key: string]: string };
}

interface StreamProcessResult {
  totalScanned: number;
  totalFound: number;
  totalRemoved: number;
  users: UserInfo[];
  failedUsers: FailedUserInfo[];
  skippedProtected: number;
  skippedErrors: number;
}

async function streamProcessMembers(options: StreamProcessOptions): Promise<StreamProcessResult> {
  const { client, chatEntity, mode, day, adminIds, onlySearch, maxRemove, statusCallback, modeNames } = options;
  const result: StreamProcessResult = {
    totalScanned: 0,
    totalFound: 0,
    totalRemoved: 0,
    users: [],
    failedUsers: [],
    skippedProtected: 0,
    skippedErrors: 0
  };
  // 先收集目标再统一移出：边删边 offset 分页会跳过成员
  const targets: { user: Api.User; info: UserInfo }[] = [];
  const seenIds = new Set<number>();
  let offset = 0;
  const limit = 200;
  let hasMore = true;
  let batchNumber = 0;
  try {
    while (hasMore) {
      batchNumber++;
      if (statusCallback) {
        await statusCallback(
          `🔍 扫描第 ${batchNumber} 批 (${modeNames[mode]}) | 已扫描: ${result.totalScanned} | 已找到: ${result.totalFound}${!onlySearch ? ` | 已移出: ${result.totalRemoved}` : ''}`,
          true
        );
      }
      const participantsResult = await client.invoke(new Api.channels.GetParticipants({
        channel: chatEntity,
        filter: new Api.ChannelParticipantsRecent(),
        offset: offset,
        limit: limit,
        hash: 0 as any,
      }));
      if ("users" in participantsResult && participantsResult.users.length > 0) {
        const users = participantsResult.users as Api.User[];
        const joinDate = new Map<number, number>();
        const leftIds = new Set<number>();
        for (const part of ((participantsResult as any).participants || [])) {
          const pid = Number(part.userId);
          if (part.date) joinDate.set(pid, Number(part.date));
          if (part.left) leftIds.add(pid);
        }
        result.totalScanned += users.length;
        for (const user of users) {
          const uid = Number(user.id);
          if (seenIds.has(uid)) continue;
          seenIds.add(uid);
          if (adminIds.has(uid) || user.bot || leftIds.has(uid)) { result.skippedProtected++; continue; }
          const joinedAt = joinDate.get(uid);
          const joinedDaysAgo = joinedAt ? (Date.now() / 1000 - joinedAt) / 86400 : null;
          let shouldProcess = false;
          if (mode === "1") {
            const lastOnlineDays = getLastOnlineDays(user);
            if (lastOnlineDays !== null && lastOnlineDays > day) {
              shouldProcess = true;
            }
          } else if (mode === "2") {
            if (joinedDaysAgo !== null && joinedDaysAgo <= day) { result.skippedProtected++; continue; }
            try {
              const userEntity = await client.getInputEntity(uid);
              const minDate = Math.floor(Date.now() / 1000) - day * 24 * 60 * 60;
              const res = await client.invoke(new Api.messages.Search({
                peer: chatEntity,
                q: "",
                filter: new Api.InputMessagesFilterEmpty(),
                minDate,
                maxDate: undefined as any,
                offsetId: 0,
                addOffset: 0,
                limit: 1,
                maxId: 0,
                minId: 0,
                hash: 0 as any,
                fromId: userEntity,
              }));
              const cnt = ("count" in (res as any)) ? (res as any).count : ((res as any).messages?.length || 0);
              if (cnt === 0) {
                shouldProcess = true;
              }
            } catch (error) {
              result.skippedErrors++;
              continue;
            }
          } else if (mode === "3") {
            if (joinedDaysAgo !== null && joinedDaysAgo < 7) { result.skippedProtected++; continue; }
            try {
              const userEntity = await client.getInputEntity(uid);
              const res = await client.invoke(new Api.messages.Search({
                peer: chatEntity,
                q: "",
                filter: new Api.InputMessagesFilterEmpty(),
                minDate: undefined as any,
                maxDate: undefined as any,
                offsetId: 0,
                addOffset: 0,
                limit: 1,
                maxId: 0,
                minId: 0,
                hash: 0 as any,
                fromId: userEntity,
              }));
              const cnt = ("count" in (res as any)) ? (res as any).count : ((res as any).messages?.length || 0);
              if (cnt < day) {
                shouldProcess = true;
              }
            } catch (error) {
              result.skippedErrors++;
              continue;
            }
          } else if (mode === "4") {
            // 已注销账号：deleted 标志（部分环境字段名可能不同）
            if (user.deleted || (user as any).isDeleted) {
              shouldProcess = true;
            }
          } else if (mode === "5") {
            shouldProcess = true;
          }
          if (shouldProcess) {
            result.totalFound++;
            const userInfo: UserInfo = {
              id: uid,
              username: user.username || "",
              first_name: user.firstName || "",
              last_name: user.lastName || "",
              is_deleted: user.deleted || false,
              last_online: null,
            };
            if (user.status) {
              if (user.status instanceof Api.UserStatusOffline && user.status.wasOnline) {
                userInfo.last_online = new Date(Number(user.status.wasOnline) * 1000).toISOString();
              } else if (user.status instanceof Api.UserStatusOnline) {
                userInfo.last_online = "online";
              } else if (user.status instanceof Api.UserStatusRecently) {
                userInfo.last_online = "recently";
              } else if (user.status instanceof Api.UserStatusLastWeek) {
                userInfo.last_online = "last_week";
              } else if (user.status instanceof Api.UserStatusLastMonth) {
                userInfo.last_online = "last_month";
              }
            }
            result.users.push(userInfo);
            if (!onlySearch) {
              targets.push({ user, info: userInfo });
              if (maxRemove && targets.length >= maxRemove) {
                console.log(`已收集到移除上限 ${maxRemove} 人，停止扫描`);
                hasMore = false;
                break;
              }
            }
          }
        }
        if (users.length < limit) {
          hasMore = false;
          console.log(`批次 ${batchNumber}: 获取 ${users.length} 人，少于限制 ${limit}，结束扫描`);
        } else {
          offset += limit;
          await sleep(100);
        }
      } else {
        hasMore = false;
      }
      if (offset > 50000) {
        console.warn("达到最大扫描限制 50000 人");
        break;
      }
    }
    if (!onlySearch && targets.length > 0) {
      for (const t of targets) {
        try {
          await removeChatMember(client, chatEntity, t.user);
          result.totalRemoved++;
          if (result.totalRemoved % 5 === 0 && statusCallback) {
            const limitInfo = maxRemove ? ` / 上限: ${maxRemove}` : '';
            await statusCallback(
              `⚡ 移出中 (${modeNames[mode]}) | 扫描: ${result.totalScanned} | 找到: ${result.totalFound} | 已移出: ${result.totalRemoved}${limitInfo}`,
              false
            );
          }
          await sleep(1000 + Math.random() * 500);
        } catch (error: any) {
          console.error(`Failed to remove user ${t.info.id}:`, error);
          result.failedUsers.push({ ...t.info, error_message: error.message || error.toString() });
        }
      }
    }
    if (statusCallback) {
      if (onlySearch) {
        await statusCallback(
          `✅ 搜索完成 (${modeNames[mode]}) | 扫描: ${result.totalScanned} 人 | 找到: ${result.totalFound} 人`,
          true
        );
      } else {
        await statusCallback(
          `✅ 清理完成 (${modeNames[mode]}) | 扫描: ${result.totalScanned} 人 | 移出: ${result.totalRemoved}/${result.totalFound} 人`,
          true
        );
      }
    }
    return result;
  } catch (error) {
    console.error("Stream process error:", error);
    if (statusCallback) {
      await statusCallback(`❌ 处理失败: ${htmlEscape(String((error as any)?.message || error))}`, true);
    }
    throw error;
  }
}

async function getAdminIds(client: TelegramClient, chatEntity: any): Promise<Set<number>> {
  const adminIds = new Set<number>();
  let offset = 0;
  while (true) {
    const result = await client.invoke(new Api.channels.GetParticipants({
      channel: chatEntity,
      filter: new Api.ChannelParticipantsAdmins(),
      offset,
      limit: 200,
      hash: 0 as any,
    }));
    if (!("users" in result) || result.users.length === 0) break;
    for (const admin of result.users as Api.User[]) adminIds.add(Number(admin.id));
    if (result.users.length < 200) break;
    offset += 200;
  }
  if (adminIds.size === 0) throw new Error("管理员名单为空，已中止以防误踢");
  return adminIds;
}

function getHelpText(): string {
  return `<b>🧹 群成员清理工具 Pro</b>

<b>🔧 使用格式:</b>
<code>${mainPrefix}clean_member ＜模式＞ ＜参数＞ [chat:-100xxx] [limit:数量] [search]</code>

<b>📋 清理模式:</b>
┌─────────────────────────
│ <b>1</b> ＜天数＞ → 未上线超过N天
│ <b>2</b> ＜天数＞ → 未发言超过N天  
│ <b>3</b> ＜数量＞ → 发言少于N条
│ <b>4</b> → 已注销账户
│ <b>5</b> → 所有普通成员 ⚠️
└─────────────────────────

<b>⚙️ 可选参数:</b>
• <code>chat:-100xxx</code> - 指定群组ID(跨群查询)
• <code>limit:100</code> - 限制最多移出100人
• <code>search</code> - 仅搜索不移出（预览模式）
• 管理员/机器人自动跳过；模式2入群未满天数、模式3入群未满7天自动跳过
• 模式1/2 天数最少7天；参数写错直接报错，不会执行

<b>💡 使用示例:</b>
• <code>${mainPrefix}clean_member 1 30 search</code>
  └ 搜索30天未上线的用户（预览）
• <code>${mainPrefix}clean_member 2 60 limit:50</code>
  └ 移出60天未发言，最多50人
• <code>${mainPrefix}clean_member 4 chat:-1001234567890</code>
  └ 移出指定群组的注销账户
• <code>${mainPrefix}clean_member 1 7 limit:10</code>
  └ 移出7天未上线，最多10人
`;
}

const runningChats = new Set<string>();

const clean_member = async (msg: Api.Message) => {
  const lines = msg.text?.trim()?.split(/\r?\n/g) || [];
  const parts = lines?.[0]?.split(/\s+/) || [];
  const [, ...args] = parts;
  const mode = (args[0] || "").toLowerCase();
  if (!mode || mode === "help" || mode === "h") {
    await msg.edit({ text: getHelpText(), parseMode: "html" });
    return;
  }
  if (!["1", "2", "3", "4", "5"].includes(mode)) {
    await msg.edit({ text: `❌ <b>未知模式</b>\n\n支持模式: 1-5\n\n${getHelpText()}`, parseMode: "html" });
    return;
  }
  const client = await getGlobalClient();
  if (!client) {
    await msg.edit({ text: "❌ 客户端未初始化", parseMode: "html" });
    return;
  }

  // 严格参数校验：拼错/写错直接报错，绝不静默降级成无限制真删
  let day = 0;
  let onlySearch = false;
  let maxRemove: number | undefined = undefined;
  let targetChatId: number | undefined = undefined;
  const rest = args.slice(1);
  const positional: string[] = [];
  for (const arg of rest) {
    const lower = arg.toLowerCase();
    if (lower === "search") {
      onlySearch = true;
    } else if (lower.startsWith("limit:")) {
      const v = arg.slice(6);
      if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 10000) {
        await msg.edit({ text: "❌ <b>参数错误</b>\n\nlimit 必须是 1-10000 的整数，如 <code>limit:50</code>", parseMode: "html" });
        return;
      }
      maxRemove = Number(v);
    } else if (lower.startsWith("chat:")) {
      const v = arg.slice(5);
      if (!/^-?\d+$/.test(v)) {
        await msg.edit({ text: "❌ <b>参数错误</b>\n\nchat 必须是数字群组ID，如 <code>chat:-1001234567890</code>", parseMode: "html" });
        return;
      }
      targetChatId = Number(v);
    } else if (/^\d+$/.test(arg)) {
      positional.push(arg);
    } else {
      await msg.edit({ text: `❌ <b>未知参数</b>: <code>${htmlEscape(arg)}</code>\n\n只支持数字参数、<code>search</code>、<code>limit:数量</code>、<code>chat:群组ID</code>。拼错不会执行清理。`, parseMode: "html" });
      return;
    }
  }
  if (mode === "1" || mode === "2" || mode === "3") {
    if (positional.length !== 1) {
      await msg.edit({ text: `❌ <b>参数不足</b>\n\n模式${mode}需要一个数字参数\n💡 示例: <code>${mainPrefix}clean_member ${mode} ${mode === "3" ? "5" : "30"} search</code>`, parseMode: "html" });
      return;
    }
    day = Number(positional[0]);
    if (day < 1 || day > 3650) {
      await msg.edit({ text: "❌ <b>参数错误</b>\n\n参数必须在 1-3650 之间", parseMode: "html" });
      return;
    }
    if ((mode === "1" || mode === "2") && day < 7) {
      await msg.edit({ text: "❌ <b>参数错误</b>\n\n模式1/2 天数最少 7 天（上线状态精度有限，太小会误踢）", parseMode: "html" });
      return;
    }
  } else if (positional.length > 0) {
    await msg.edit({ text: `❌ <b>参数错误</b>\n\n模式${mode}不需要数字参数`, parseMode: "html" });
    return;
  }

  const modeNames: { [key: string]: string } = {
    "1": `未上线超过${day}天的用户`,
    "2": `未发言超过${day}天的用户`,
    "3": `发言少于${day}条的用户`,
    "4": "已注销的账户",
    "5": "所有普通成员",
  };

  // 解析目标群并校验类型（只支持超级群）
  let channelEntity: any;
  try {
    channelEntity = targetChatId !== undefined
      ? await client.getEntity(targetChatId as any)
      : await client.getEntity(msg.peerId as any);
  } catch (error: any) {
    await msg.edit({
      text: `❌ <b>错误：</b>无法访问目标群组\n\n请确认群组ID正确且您是该群组成员\n错误: ${htmlEscape(error.message || error.toString())}`,
      parseMode: "html",
    });
    return;
  }
  if (!(channelEntity instanceof Api.Channel) || !channelEntity.megagroup) {
    await msg.edit({ text: "❌ 只支持超级群（普通群/私聊/频道不支持成员清理）", parseMode: "html" });
    return;
  }
  const chatTitle = channelEntity.title || "目标群组";
  const numericChatId = Number(channelEntity.id);

  if (!(await checkAdminPermissions(client, channelEntity, !onlySearch))) {
    await msg.edit({
      text: onlySearch ? "❌ 权限不足，需要目标群管理员权限" : "❌ 权限不足，需要目标群管理员且有封禁用户权限",
      parseMode: "html",
    });
    return;
  }

  const lockKey = String(numericChatId);
  if (runningChats.has(lockKey)) {
    await msg.edit({ text: "❌ 该群已有清理任务在运行，等它结束再发", parseMode: "html" });
    return;
  }
  runningChats.add(lockKey);

  try {
    await msg.edit({
      text: `📋 <b>群组清理任务启动</b>\n\n🏷️ 群组: <b>${htmlEscape(chatTitle)}</b>\n🎯 ${onlySearch ? "🔍 开始搜索" : "🧹 开始清理"}: ${modeNames[mode]}\n\n⏳ 正在初始化...`,
      parseMode: "html",
    });
    let savedMessageId: number | null = null;
    let useOriginalMessage = true;
    let lastUpdateTime = Date.now();
    const statusCallback = async (message: string, forceUpdate: boolean = false) => {
      try {
        const now = Date.now();
        if (!forceUpdate && now - lastUpdateTime < 2000) return;
        lastUpdateTime = now;
        const progressMessage = `📋 <b>群组清理进度</b>\n\n🏷️ 群组: <b>${htmlEscape(chatTitle)}</b>\n📊 ${message}\n\n⏰ 更新时间: ${new Date().toLocaleTimeString('zh-CN')}`;
        if (useOriginalMessage) {
          try {
            await msg.edit({ text: progressMessage, parseMode: "html" });
          } catch {
            useOriginalMessage = false;
            const savedMsg = await client.sendMessage("me", {
              message: `⚠️ <b>原消息已被删除，进度转移到收藏夹</b>\n\n${progressMessage}`,
              parseMode: "html",
            });
            if (savedMsg && typeof savedMsg.id === 'number') savedMessageId = savedMsg.id;
          }
        } else if (savedMessageId) {
          try {
            await client.editMessage("me", { message: savedMessageId, text: progressMessage, parseMode: "html" });
          } catch {
            const newMsg = await client.sendMessage("me", { message: progressMessage, parseMode: "html" });
            if (newMsg && typeof newMsg.id === 'number') savedMessageId = newMsg.id;
          }
        } else {
          const newMsg = await client.sendMessage("me", { message: progressMessage, parseMode: "html" });
          if (newMsg && typeof newMsg.id === 'number') savedMessageId = newMsg.id;
        }
      } catch (error) {
        console.log("Status update failed:", error);
      }
    };

    await statusCallback(`👤 获取管理员名单...`, true);
    const adminIds = await getAdminIds(client, channelEntity);
    const me = await client.getMe();
    if (!adminIds.has(Number(me.id))) {
      throw new Error("管理员名单里没有自己，已中止以防误踢");
    }
    await statusCallback(
      `🎯 准备${onlySearch ? "搜索" : "清理"}: ${modeNames[mode]} | 管理员: ${adminIds.size}（管理员/机器人/新成员自动跳过）`,
      true
    );
    const result = await streamProcessMembers({
      client,
      chatEntity: channelEntity,
      mode,
      day,
      adminIds,
      onlySearch,
      maxRemove,
      statusCallback,
      modeNames
    });

    // 报告每次都生成（旧版只有走缓存时才生成，提示的报告其实不存在）
    let reportPath = "";
    try {
      reportPath = await generateReport({
        chat_id: numericChatId,
        chat_title: chatTitle,
        mode,
        day,
        search_time: new Date().toISOString(),
        total_found: result.totalFound,
        users: result.users,
      });
    } catch (error) {
      console.error("Failed to generate report:", error);
    }

    let finalMessage = "";
    if (onlySearch) {
      finalMessage = `✅ <b>搜索完成</b> - ${modeNames[mode]}\n\n` +
        `📊 扫描人数: <code>${result.totalScanned}</code> 人\n` +
        `🎯 符合条件: <code>${result.totalFound}</code> 人\n` +
        `🛡️ 跳过保护: <code>${result.skippedProtected}</code> 人（管理员/机器人/新成员）\n` +
        (result.skippedErrors ? `⚠️ 查询失败跳过: <code>${result.skippedErrors}</code> 人\n` : "") +
        (reportPath ? `📁 报告: <code>${path.basename(reportPath)}</code>\n` : "") +
        `\n💡 <b>执行清理命令:</b>\n` +
        `<code>${mainPrefix}clean_member ${mode}${day > 0 ? " " + day : ""}${targetChatId !== undefined ? " chat:" + targetChatId : ""}</code>`;
    } else {
      const successRate = result.totalFound > 0
        ? ((result.totalRemoved / result.totalFound) * 100).toFixed(1)
        : "0";
      const limitReached = maxRemove && result.totalRemoved >= maxRemove;
      finalMessage = `🎉 <b>清理完成</b> - ${modeNames[mode]}${limitReached ? " (已达上限)" : ""}\n\n` +
        `📊 扫描人数: <code>${result.totalScanned}</code> 人\n` +
        `🎯 符合条件: <code>${result.totalFound}</code> 人\n` +
        `✅ 成功移出: <code>${result.totalRemoved}</code> 人` +
        (maxRemove ? ` / 上限 <code>${maxRemove}</code>` : "") + `\n` +
        `❌ 失败: <code>${result.failedUsers.length}</code> 人\n` +
        `🛡️ 跳过保护: <code>${result.skippedProtected}</code> 人\n` +
        (result.skippedErrors ? `⚠️ 查询失败跳过: <code>${result.skippedErrors}</code> 人\n` : "") +
        `📈 成功率: <code>${successRate}%</code>\n` +
        (reportPath ? `📁 报告: <code>${path.basename(reportPath)}</code>` : "");
    }
    try {
      if (useOriginalMessage) {
        await msg.edit({ text: finalMessage, parseMode: "html" });
      } else if (savedMessageId) {
        await client.editMessage("me", { message: savedMessageId, text: finalMessage, parseMode: "html" });
      } else {
        await client.sendMessage("me", { message: finalMessage, parseMode: "html" });
      }
    } catch (error) {
      console.error("显示最终结果失败:", error);
      await client.sendMessage("me", { message: finalMessage, parseMode: "html" });
    }

    if (!onlySearch && result.failedUsers.length > 0) {
      try {
        const failedReportPath = await generateFailedReport(result.failedUsers, chatTitle, numericChatId);
        await client.sendMessage("me", {
          message: `⚠️ <b>清理失败用户报告</b>\n\n` +
            `🏷️ 群组: <b>${htmlEscape(chatTitle)}</b>\n` +
            `❌ 失败数量: <code>${result.failedUsers.length}</code> 人\n` +
            `📁 报告文件: <code>${path.basename(failedReportPath)}</code>`,
          parseMode: "html",
          file: failedReportPath
        });
      } catch (error) {
        console.error("生成或发送失败报告失败:", error);
      }
    }
  } catch (error: any) {
    console.error("clean_member failed:", error);
    try {
      await msg.edit({ text: `❌ <b>清理失败</b>\n\n${htmlEscape(error.message || error.toString())}`, parseMode: "html" });
    } catch {
      await client.sendMessage("me", { message: `❌ clean_member 失败: ${htmlEscape(error.message || error.toString())}`, parseMode: "html" }).catch(() => {});
    }
  } finally {
    runningChats.delete(lockKey);
  }
};

class CleanMemberPlugin extends Plugin {

  description: string = getHelpText();


  cmdHandlers: Record<string, (msg: Api.Message) => Promise<void>> = {
    clean_member
  };
}

export default new CleanMemberPlugin();
