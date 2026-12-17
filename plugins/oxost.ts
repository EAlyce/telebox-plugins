
import axios from "axios";
// 不再需要 form-data 依赖，Axios 会自动序列化对象为 FormData
import { getPrefixes } from "@utils/pluginManager";
import { Plugin } from "@utils/pluginBase";
import { Api } from "teleproto";
import { getGlobalClient, tryGetCurrentGenerationContext } from "@utils/runtimeManager";
import { Buffer } from "buffer";
import { safeGetReplyMessage } from "@utils/safeGetMessages";

import { htmlEscape } from "@utils/htmlEscape";

// HTML转义
// 消息分割与发送
const MAX_MESSAGE_LENGTH = 4096;
function splitMessage(text: string): string[] {
  if (text.length <= MAX_MESSAGE_LENGTH) return [text];
  const parts: string[] = [];
  let currentPart = "";
  const lines = text.split("\n");
  for (const line of lines) {
    if (currentPart.length + line.length + 1 > MAX_MESSAGE_LENGTH) {
      parts.push(currentPart);
      currentPart = line;
    } else {
      currentPart += (currentPart ? "\n" : "") + line;
    }
  }
  if (currentPart) parts.push(currentPart);
  return parts;
}
async function sendLongMessage(msg: Api.Message, text: string) {
  const parts = splitMessage(text);
  if (parts.length === 1) {
    await msg.edit({ text: parts[0], parseMode: "html" });
  } else {
    await msg.edit({ text: parts[0] + "\n\n📄 (1/" + parts.length + ")", parseMode: "html" });
    for (let i = 1; i < parts.length; i++) {
      await msg.reply({ message: parts[i] + "\n\n📄 (" + (i + 1) + "/" + parts.length + ")", parseMode: "html" });
    }
  }
}

const timeout = 60000;
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 全内存缓冲，限制 100MB 防 OOM
const prefixes = getPrefixes();
const mainPrefix = prefixes[0];
const pluginName = "0x0";
const commandName = `${mainPrefix}${pluginName}`;

const help_text = `🗂️ <b>0x0.st 文件上传插件</b>\n\n<b>命令格式：</b>\n<code>${commandName} [expires=小时] [secret]</code>\n\n<b>用法：</b>\n• 回复一条带文件/视频/语音的消息，自动上传到 <a href='https://0x0.st/'>0x0.st</a> 并返回下载链接\n• <code>${commandName} expires=72 secret</code> 设置72小时有效期并启用难猜链接\n• <code>${commandName} help</code> 显示帮助\n• ⚠️ 上传后为公开链接，拿到链接的人均可下载，敏感文件慎传\n\n<b>参数说明：</b>\n• <code>expires=xx</code> 设置有效期（小时）\n• <code>secret</code> 生成更难猜的链接\n`;

class Ox0Plugin extends Plugin {

  description: string = `文件上传到 0x0.st\n\n${help_text}`;
  cmdHandlers: Record<string, (msg: Api.Message, trigger?: Api.Message) => Promise<void>> = {
    "0x0": async (msg: Api.Message) => {
      const lines = msg.text?.trim()?.split(/\r?\n/g) || [];
      const parts = lines?.[0]?.split(/\s+/) || [];
      const [, ...args] = parts;
      const sub = (args[0] || "").toLowerCase();

      // 仅当明确输入 help/h 时显示帮助
      if (sub === "help" || sub === "h") {
        await sendLongMessage(msg, help_text);
        return;
      }
      if (args[1] && (args[1].toLowerCase() === "help" || args[1].toLowerCase() === "h")) {
        await sendLongMessage(msg, help_text);
        return;
      }

      let expires: string | undefined;
      let secret = false;
      for (const arg of args) {
        if (/^expires=\d+$/.test(arg)) {
          const hours = parseInt(arg.split("=")[1], 10);
          if (hours < 1 || hours > 24 * 365) {
            await sendLongMessage(msg, `❌ <b>错误:</b> expires 须在 1~${24 * 365} 小时之间`);
            return;
          }
          expires = String(hours);
        } else if (arg === "secret") {
          secret = true;
        } else {
          await sendLongMessage(msg, `❌ <b>错误:</b> 未知参数 <code>${htmlEscape(arg)}</code>，用法见 <code>${commandName} help</code>`);
          return;
        }
      }

      let replied: Api.Message | undefined;
      try {
        replied = await safeGetReplyMessage(msg);
      } catch (e: any) {
        await sendLongMessage(msg, `❌ <b>错误:</b> ${htmlEscape(e.message)}`);
        return;
      }
      if (!replied || !replied.media) {
        await sendLongMessage(msg, `❌ <b>错误:</b> 请回复一条带文件、视频、语音、图片等消息`);
        return;
      }

      // 下载前先按声明大小拦截，避免大文件全量进内存
      const declaredSize = Number((replied.document as any)?.size ?? 0);
      if (declaredSize > MAX_UPLOAD_BYTES) {
        await sendLongMessage(msg, `❌ <b>错误:</b> 文件过大 (${(declaredSize / 1024 / 1024).toFixed(1)}MB)，上限 100MB`);
        return;
      }

      await msg.edit({ text: "⏳ 正在下载并上传到 0x0.st（公开链接，拿到链接的人可下载）..." });
      try {
        const buffer = await replied.downloadMedia();
        if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
          await sendLongMessage(msg, `❌ <b>错误:</b> 媒体下载失败或为空`);
          return;
        }
        if (buffer.length > MAX_UPLOAD_BYTES) {
          await sendLongMessage(msg, `❌ <b>错误:</b> 文件过大，上限 100MB`);
          return;
        }

        // 文件名只保留英文、数字、下划线和扩展名，最长32位
        let filename = "file";
        if (replied.document && replied.document.attributes) {
          const attr = replied.document.attributes.find(
            (a: any) => a instanceof Api.DocumentAttributeFilename
          );
          if (attr && attr.fileName) filename = attr.fileName;
        } else if (replied.message) {
          filename = replied.message.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 32) || filename;
        } else if (replied.video) {
          filename = "video.mp4";
        } else if (replied.audio) {
          filename = "audio.ogg";
        } else if (replied.voice) {
          filename = "voice.ogg";
        } else if (replied.photo) {
          // 自动识别图片类型
          const head = buffer.slice(0, 8).toString('hex').toLowerCase();
          if (head.startsWith('ffd8ff')) {
            filename = "photo.jpg";
          } else if (head.startsWith('89504e47')) {
            filename = "photo.png";
          } else if (head.startsWith('47494638')) {
            filename = "photo.gif";
          } else if (head.startsWith('52494646')) {
            filename = "photo.webp";
          } else {
            filename = "photo.bin";
          }
        }
        // 文件名消毒：去路径分隔与控制字符，限长
        filename = filename.replace(/[\\/\u0000-\u001f]/g, "_").slice(0, 128);
        if (!filename || filename.length < 3) filename = "file";

        // 使用 Node.js 原生 FormData（无需 form-data 依赖）
        const form = new globalThis.FormData();
        form.append("file", new Blob([new Uint8Array(buffer)], { type: "application/octet-stream" }), filename);
        if (expires) form.append("expires", expires);
        if (secret) form.append("secret", "1");
        const headers = { 'User-Agent': 'curl/8.0.1' };

        try {
          const response = await axios.post("https://0x0.st", form, {
            headers,
            timeout,
            maxContentLength: 64 * 1024,
            maxBodyLength: MAX_UPLOAD_BYTES + 1024 * 1024,
          });
          const url = response.data?.toString().trim();
          if (!url || !url.startsWith("https://0x0.st/")) {
            await sendLongMessage(msg, `❌ <b>错误:</b> 上传失败或未获取到链接`);
            return;
          }
          await sendLongMessage(msg, `<code>${htmlEscape(url)}</code>`);
        } catch (err: any) {
          await sendLongMessage(msg, `❌ <b>错误:</b> 上传失败 — ${htmlEscape(err?.message || String(err))}`);
        }
      } catch (error: any) {
        // FLOOD_WAIT 只提示等待秒数，不再无上限挂起后仍报错
        if (error.message?.includes("FLOOD_WAIT")) {
          const waitTime = Math.min(parseInt(error.message.match(/\d+/)?.[0] || "60", 10) || 60, 86400);
          await sendLongMessage(msg, `❌ <b>错误:</b> Telegram 限流，请 ${waitTime} 秒后重试`);
          return;
        }
        await sendLongMessage(msg, `❌ <b>错误:</b> ${htmlEscape(error.message)}`);
      }
    },
  };
}

export default new Ox0Plugin();
