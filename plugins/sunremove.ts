import { Plugin } from "@utils/pluginBase";
import { getPrefixes } from "@utils/pluginManager";
import { Api } from "teleproto";
import { getGlobalClient } from "@utils/runtimeManager";
import { safeGetMe } from "@utils/authGuards";

const prefixes = getPrefixes();
const mainPrefix = prefixes[0];

// 从 PagerMaid-Modify 的 sunremove 转写：解除本群中被自己踢掉（封禁）的用户
class SunRemovePlugin extends Plugin {
  description = `一键解除被自己做掉的用户\n用法: ${mainPrefix}sunremove（在群里发送）`;
  cmdHandlers = {
    sunremove: async (msg: Api.Message) => {
      const client = await getGlobalClient();
      const me = await safeGetMe(client);
      if (!me) return;
      const myId = Number(me.id);
      let count = 0;
      let failed = 0;
      const limit = 200;
      const MAX_COLLECT = 10000;
      try {
        // 先分页收集全部目标再逐个解除：边解除边分页会让列表收缩、offset 跳过用户
        const targets: any[] = [];
        const seen = new Set<string>();
        let offset = 0;
        while (targets.length < MAX_COLLECT) {
          const result: any = await client.invoke(
            new Api.channels.GetParticipants({
              channel: msg.peerId as any,
              filter: new Api.ChannelParticipantsKicked({ q: "" }),
              offset,
              limit,
              hash: 0 as any,
            })
          );
          const participants = result.participants || [];
          if (!participants.length) break;
          const users = new Map<string, any>((result.users || []).map((u: any) => [String(u.id), u]));
          for (const p of participants) {
            if (Number(p.kickedBy ?? 0) !== myId) continue;
            const userId = p.peer?.userId ?? p.userId;
            if (userId == null || seen.has(String(userId))) continue;
            seen.add(String(userId));
            const user = users.get(String(userId));
            targets.push(user
              ? new Api.InputPeerUser({ userId: user.id, accessHash: user.accessHash })
              : userId);
          }
          offset += participants.length;
          if (participants.length < limit) break;
        }
        for (const participant of targets) {
          try {
            await client.invoke(
              new Api.channels.EditBanned({
                channel: msg.peerId as any,
                participant: participant as any,
                bannedRights: new Api.ChatBannedRights({ untilDate: 0 }),
              })
            );
            count++;
          } catch (e) {
            failed++;
            console.error("[sunremove]", e);
          }
        }
        await msg.edit({ text: `搞定，解除了 ${count} 个${failed ? `，失败 ${failed} 个` : ""}` });
        await new Promise((r) => setTimeout(r, 2000));
        await msg.delete({ revoke: true });
      } catch (e: any) {
        await msg.edit({ text: `sunremove 失败: ${e?.message || e}` });
      }
    },
  };
}
export default new SunRemovePlugin();
