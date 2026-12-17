import { Plugin } from "@utils/pluginBase";
import { Api } from "teleproto";
import { getGlobalClient } from "@utils/runtimeManager";
import * as fs from "fs/promises";
import * as path from "path";

const BOT_ID = process.env.COLLECTBOT_BOT_ID || "";
const BASE = process.env.COLLECTBOT_BASE_DIR || "/root/Openlist";
const CAT: Record<string, string> = {
  ".apk": "安卓APK", ".exe": "安装包", ".msi": "安装包",
  ".zip": "压缩包", ".7z": "压缩包", ".rar": "压缩包", ".tar": "压缩包", ".gz": "压缩包",
  ".jpg": "图片", ".jpeg": "图片", ".png": "图片", ".gif": "图片", ".webp": "图片",
  ".mp4": "视频", ".mkv": "视频", ".ts": "视频", ".mov": "视频", ".webm": "视频",
  ".mp3": "音频", ".flac": "音频", ".ogg": "音频",
  ".pdf": "文档", ".txt": "文档", ".md": "文档",
};

const OWNER = Number(process.env.COLLECTBOT_OWNER_ID || 0);
let _token = process.env.COLLECTBOT_BOT_TOKEN || "";
async function botApi(method: string, body: any): Promise<any> {
  if (!_token) {
    const src = await fs.readFile(process.env.COLLECTBOT_TOKEN_SOURCE || "/opt/tg-collect/bot.py", "utf8");
    _token = (src.match(/TOKEN\s*=\s*["']([^"']+)["']/) || [])[1] || "";
  }
  let lastErr: any = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${_token}/${method}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      const j: any = await r.json().catch(() => ({}));
      if (j?.ok) return j;
      lastErr = new Error(`${method} ${r.status} ${j?.description || ""}`);
      const retryAfter = Number(j?.parameters?.retry_after || 0);
      if (retryAfter) await new Promise((res) => setTimeout(res, retryAfter * 1000));
    } catch (e: any) { lastErr = e; }
    if (attempt < 3) await new Promise((res) => setTimeout(res, attempt * 2000));
  }
  console.error(`[collectbot] botApi ${method} failed after retries:`, lastErr?.message || lastErr);
  return {};
}
const fmt = (n: number) => n >= 1048576 ? `${(n/1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n/1024))} KB`;
const esc = (s: string) => s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");

class CollectBotPlugin extends Plugin {
  description = "收藏bot接管：所有媒体用MTProto下载归类到OpenList，一条消息编辑进度";
  cmdHandlers = {};
  listenMessageHandler = async (msg: Api.Message): Promise<void> => {
    const peer: any = msg.peerId as any;
    const peerId = String(peer?.userId ?? peer?.channelId ?? peer?.chatId ?? "");
    if (peerId !== BOT_ID || !msg.out || !msg.media) return;
    const doc: any = (msg.media as any).document;
    if (!doc && !(msg.media as any).photo) return;
    let fileName = "";
    for (const attr of doc?.attributes || [])
      if (attr.className === "DocumentAttributeFilename") fileName = attr.fileName;
    if (!fileName) {
      const mime = String(doc?.mimeType || ((msg.media as any).photo ? "image/jpeg" : ""));
      const ext0 = mime.startsWith("video/") ? ".mp4" : mime.startsWith("audio/") ? ".mp3" : mime.startsWith("image/") ? ".jpg" : "";
      fileName = `file_${Date.now()}${ext0}`;
    }
    fileName = path.posix.basename(fileName.replace(/\\/g, "/"));
    if (!fileName || fileName === "." || fileName === "..") fileName = `file_${Date.now()}`;
    const ext = path.posix.extname(fileName).toLowerCase();
    const cat = CAT[ext] || "其他";
    const dir = path.join(BASE, cat);
    await fs.mkdir(dir, { recursive: true });
    let dest = path.join(dir, fileName);
    try { await fs.access(dest); dest = path.join(dir, `${path.posix.basename(fileName, ext)}_${Date.now()}${ext}`); } catch {}
    const rel = path.relative(BASE, dest);
    const link = (process.env.COLLECTBOT_PUBLIC_BASE_URL || "https://example.com/") + rel.split(path.sep).map(encodeURIComponent).join("/");
    const client = await getGlobalClient();
    const total = Number(doc?.size ?? 0);
    const short = fileName.length > 40 ? fileName.slice(0, 40) + "…" : fileName;
    let noteId = 0;
    try {
      const r = await botApi("sendMessage", {
        chat_id: OWNER, parse_mode: "HTML",
        text: `⏳ 下载中 0% · ${esc(short)}${total ? ` (${fmt(total)})` : ""}`,
      });
      noteId = r?.result?.message_id || 0;
    } catch {}
    let lastEdit = 0, lastPct = -1;
    const onProgress = async (downloaded: any, tot: any) => {
      const d = Number(downloaded?.toString?.() ?? downloaded ?? 0);
      const t = Number(tot?.toString?.() ?? tot ?? total ?? 0);
      if (!t || !noteId) return;
      const pct = Math.min(100, Math.floor(d / t * 100));
      const now = Date.now();
      if (pct === lastPct || now - lastEdit < 3000) return;
      lastPct = pct; lastEdit = now;
      try {
        await botApi("editMessageText", {
          chat_id: OWNER, message_id: noteId, parse_mode: "HTML",
          text: `⏳ 下载中 ${pct}% · ${esc(short)} (${fmt(d)} / ${fmt(t)})`,
        });
      } catch {}
    };
    const MAX_BYTES = 4 * 1024 * 1024 * 1024;
    const partDest = dest + ".part";
    try {
      if (total > MAX_BYTES) throw new Error(`文件过大 (${fmt(total)})，超过上限 4 GB，已跳过`);
      // 流式落盘，避免大文件整包进内存
      await (client as any).downloadMedia(msg.media, { outputFile: partDest, progressCallback: onProgress });
      const st = await fs.stat(partDest).catch(() => null);
      if (!st || st.size === 0) throw new Error("下载为空");
      if (st.size > MAX_BYTES) { await fs.unlink(partDest).catch(() => {}); throw new Error(`文件过大 (${fmt(st.size)})，超过上限 4 GB，已删除`); }
      await fs.rename(partDest, dest);
      const text = `✅ <a href="${link}">${esc(cat + "/" + path.basename(dest))}</a> (${fmt(st.size)})`;
      const edited = noteId ? await botApi("editMessageText", { chat_id: OWNER, message_id: noteId, parse_mode: "HTML", text }) : {};
      if (!edited?.ok) await botApi("sendMessage", { chat_id: OWNER, parse_mode: "HTML", text });
      console.log(`[collectbot] saved ${dest} ${st.size}`);
    } catch (e: any) {
      await fs.unlink(partDest).catch(() => {});
      console.error("[collectbot] error", e);
      const errText = `❌ 保存失败: ${esc(short)} · ${esc(String(e?.message || e))}`;
      const errEdited = noteId ? await botApi("editMessageText", { chat_id: OWNER, message_id: noteId, parse_mode: "HTML", text: errText }) : {};
      if (!errEdited?.ok) await botApi("sendMessage", { chat_id: OWNER, parse_mode: "HTML", text: errText });
    }
  };
}
export default new CollectBotPlugin();
