
import { Plugin , type PanelSettingsAdapter, type PanelSettingField } from "@utils/pluginBase";
import { Api } from "teleproto";
import { getPrefixes } from "@utils/pluginManager";
import { openStore as JSONFilePreset } from "@utils/lowdbStore";
import * as path from "path";
import { resolvePluginAssetFile, createDirectoryInAssets } from "@utils/pathHelpers";
import axios from "axios";
import * as fs from "fs";

import { htmlEscape } from "@utils/htmlEscape";

// HTML转义函数
// Telegram 长消息处理
const MAX_MESSAGE_LENGTH = 4096;
function splitMessage(text: string): string[] {
  if ((text || "").length <= MAX_MESSAGE_LENGTH) return [text];
  const parts: string[] = [];
  let current = "";
  for (const line of (text || "").split("\n")) {
    if ((current + (current ? "\n" : "") + line).length > MAX_MESSAGE_LENGTH) {
      parts.push(current);
      current = line;
    } else {
      current += (current ? "\n" : "") + line;
    }
  }
  if (current) parts.push(current);
  return parts.length ? parts : [text];
}
async function sendLongMessage(msg: Api.Message, text: string) {
  const parts = splitMessage(text);
  if (parts.length === 1) {
    await msg.edit({ text: parts[0], parseMode: "html" });
    return;
  }
  await msg.edit({ text: parts[0] + `\n\n📄 (1/${parts.length})`, parseMode: "html" });
  for (let i = 1; i < parts.length; i++) {
    await msg.reply({ message: parts[i] + `\n\n📄 (${i + 1}/${parts.length})`, parseMode: "html" });
  }
}

const prefixes = getPrefixes();
const mainPrefix = prefixes[0];
const pluginName = "git";

const help_text = `⚙️ <b>Git PR 管理插件</b>

<b>命令:</b>
• <code>${mainPrefix}${pluginName} login &lt;邮箱&gt; &lt;用户名&gt; &lt;Token&gt;</code> - 登录Git
• <code>${mainPrefix}${pluginName} repos</code> - 列出有编辑权限的仓库
• <code>${mainPrefix}${pluginName} prs &lt;仓库名&gt;</code> - 列出仓库的PR
• <code>${mainPrefix}${pluginName} merge &lt;仓库名&gt; &lt;PR编号&gt;</code> - 合并PR
• <code>${mainPrefix}${pluginName} mergeall &lt;仓库名&gt; confirm</code> - 按序号合并所有可合并的PR（需 confirm 二次确认）
• <code>${mainPrefix}${pluginName} help</code> - 显示此帮助消息`;

// 配置键
const CONFIG_KEYS = {
  EMAIL: "git_email",
  USERNAME: "git_username",
  TOKEN: "git_token",
  API_BASE_URL: "git_api_base_url",
};

// 默认配置
const DEFAULT_CONFIG: Record<string, string> = {
  [CONFIG_KEYS.EMAIL]: "",
  [CONFIG_KEYS.USERNAME]: "",
  [CONFIG_KEYS.TOKEN]: "",
  [CONFIG_KEYS.API_BASE_URL]: "https://api.github.com",
};

// 配置管理器
function chmod600(file: string) {
  try { fs.chmodSync(path.dirname(file), 0o700); } catch {}
  try { fs.chmodSync(file, 0o600); } catch {}
}
function validBaseUrl(u: string): boolean {
  try { const x = new URL(u); return x.protocol === "https:" && !x.username && !x.password && !x.search; } catch { return false; }
}

class ConfigManager {
  private static db: any = null;
  private static initialized = false;
  private static configPath = "";
  private static initPromise: Promise<void> | null = null;

  private static async init(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.doInit().finally(() => { this.initPromise = null; });
    return this.initPromise;
  }

  private static async doInit(): Promise<void> {
    try {
      const configPath = resolvePluginAssetFile({
        plugin: "git_PR",
        fileName: "config.json",
        legacyDirs: ["git_manager", "git"],
        legacyFiles: [
          { dir: "git_manager", fileName: "config.json" },
          { dir: "git", fileName: "config.json" },
        ],
      });
      this.configPath = configPath;
      this.db = await JSONFilePreset<Record<string, any>>(
        configPath,
        { ...DEFAULT_CONFIG }
      );
      chmod600(configPath); // token 明文存储，收紧权限
      this.initialized = true;
    } catch (error) {
      console.error("[git] 初始化配置失败:", error);
    }
  }

  static async get(key: string): Promise<string> {
    await this.init();
    return this.db?.data[key] ?? DEFAULT_CONFIG[key] ?? "";
  }

  static async set(key: string, value: string): Promise<boolean> {
    await this.init();
    if (!this.db) return false;
    try {
      this.db.data[key] = value;
      await this.db.write();
      chmod600(this.configPath);
      return true;
    } catch (error) {
      console.error(`[git] 设置配置失败 ${key}:`, error);
      return false;
    }
  }
  static async setMany(patch: Record<string, string>): Promise<boolean> {
    await this.init();
    if (!this.db) return false;
    Object.assign(this.db.data, patch);
    await this.db.write();
    chmod600(this.configPath);
    return true;
  }
  static async all(): Promise<Record<string, any>> { await this.init(); return this.db?.data || {}; }
}

// 统一创建 GitHub API 客户端
async function getApi() {
  const baseURL = await ConfigManager.get(CONFIG_KEYS.API_BASE_URL);
  if (!validBaseUrl(baseURL)) throw new Error("API 地址无效（须为 https 且无凭据/查询串），已拒绝发送 Token");
  const token = await ConfigManager.get(CONFIG_KEYS.TOKEN);
  if (!token) throw new Error("请先使用 `login` 命令登录");

  return axios.create({
    timeout: 30000,
    baseURL,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "telebox-git-plugin",
      "X-GitHub-Api-Version": "2022-11-28"
    }
  });
}

class GitManagerPlugin extends Plugin {
  description: string = `通过Git API管理PR\n\n${help_text}`;

  cmdHandlers = {
    [pluginName]: async (msg: Api.Message, trigger?: Api.Message) => {
      const lines = msg.text?.trim()?.split(/\r?\n/g) || [];
      const parts = lines?.[0]?.trim()?.split(/\s+/g) || [];
      const [, ...args] = parts;
      const sub = (args[0] || "").toLowerCase();

      try {
        // 无参数：显示帮助
        if (!sub) {
          await sendLongMessage(msg, help_text);
          return;
        }

        // help 在前：.git help [sub]
        if (sub === "help" || sub === "h") {
          await sendLongMessage(msg, help_text);
          return;
        }

        // help 在后：.git [sub] help
        if (args[1] && (args[1].toLowerCase() === "help" || args[1].toLowerCase() === "h")) {
          await sendLongMessage(msg, help_text);
          return;
        }

        if (trigger && ["login", "merge", "mergeall"].includes(sub)) {
          await msg.edit({ text: "⛔ login/merge/mergeall 仅主人本人可直接使用，sudo/代触发已拒绝。", parseMode: "html" });
          return;
        }
        switch (sub) {
          case "login":
            await this.handleLogin(msg, args.slice(1));
            break;
          case "repos":
            await this.handleRepos(msg);
            break;
          case "prs":
            await this.handlePRs(msg, args.slice(1));
            break;
          case "merge":
            await this.handleMerge(msg, args.slice(1));
            break;
          case "mergeall":
            await this.handleMergeAll(msg, args.slice(1));
            break;
          default:
            await msg.edit({ text: `❌ <b>未知子命令:</b> <code>${htmlEscape(sub)}</code>\n\n${help_text}`, parseMode: "html" });
        }
      } catch (error: any) {
        console.error('[git] 插件执行失败:', error?.response?.status || '', error?.message || error);
        await msg.edit({ text: `❌ <b>操作失败:</b> ${htmlEscape(error.message)}`, parseMode: "html" });
      }
    },
  };

  private async handleLogin(msg: Api.Message, args: string[]) {
    if (args.length < 3) {
        await msg.edit({ text: `❌ <b>参数不足</b>\n\n<b>格式:</b> <code>${mainPrefix}${pluginName} login &lt;邮箱&gt; &lt;用户名&gt; &lt;Token&gt;</code>`, parseMode: "html" });
      return;
    }

    const [email, username, token] = args;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^[A-Za-z0-9-]{1,39}$/.test(username) || token.length < 10 || token.length > 512) {
      await msg.edit({ text: "❌ 邮箱/用户名/Token 格式无效", parseMode: "html" });
      return;
    }
    await ConfigManager.setMany({ [CONFIG_KEYS.EMAIL]: email, [CONFIG_KEYS.USERNAME]: username, [CONFIG_KEYS.TOKEN]: token });
    await msg.edit({ text: "✅ <b>登录信息已保存</b>（配置文件已设 600；Token 曾出现在聊天中，建议用细粒度、最小权限 Token）", parseMode: "html" });
  }

  private async handleRepos(msg: Api.Message) {
    await msg.edit({ text: "🔄 正在获取仓库列表...", parseMode: "html" });
    const api = await getApi();
    const response = await api.get(`/user/repos`, { params: { per_page: 100 } });

    const repos = (response.data as any[])
      .filter((r: any) => r?.permissions?.push || r?.permissions?.admin || r?.permissions?.maintain)
      .map((r: any) => r.full_name);
    if (!repos.length) {
      await msg.edit({ text: "ℹ️ 未找到有编辑权限的仓库。", parseMode: "html" });
      return;
    }

    const repoList = repos.map((repo: string) => `• <code>${htmlEscape(repo)}</code>`).join("\n");
    await sendLongMessage(msg, `🗂️ <b>有编辑权限的仓库:</b>\n\n${repoList}`);
  }

  private async handlePRs(msg: Api.Message, args: string[]) {
    if (args.length < 1) {
      throw new Error("参数不足，需要提供仓库名");
    }
    const repoName = args[0];
    await msg.edit({ text: `🔄 正在获取 <code>${htmlEscape(repoName)}</code> 的PR列表...`, parseMode: "html" });

    const parts = repoName.split("/");
    if (parts.length !== 2 || !/^[A-Za-z0-9_.-]+$/.test(parts[0]) || !/^[A-Za-z0-9_.-]+$/.test(parts[1])) {
      throw new Error("仓库名格式应为 owner/repo，例如 octocat/Hello-World");
    }
    const [owner, repo] = parts;

    const api = await getApi();
    const response = await api.get(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`, {
      params: { state: "open", per_page: 30 }
    });

    const list: any[] = response.data || [];
    if (!list.length) {
      await msg.edit({ text: `ℹ️ 仓库 <code>${htmlEscape(repoName)}</code> 中没有待处理的PR。`, parseMode: "html" });
      return;
    }

    // 获取可合并状态（可能为 null），尽量标注
    const details = [] as { number: number; title: string; user: string; mergeable?: boolean; state?: string }[];
    for (const item of list) {
      try {
        const pr = await api.get(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${item.number}`);
        details.push({
          number: item.number,
          title: item.title || "",
          user: item?.user?.login || "",
          mergeable: pr.data?.mergeable,
          state: pr.data?.mergeable_state
        });
      } catch {
        details.push({ number: item.number, title: item.title || "", user: item?.user?.login || "" });
      }
    }

    const prList = details.map((pr) => {
      const flag = pr.mergeable === true ? "✅ 可合并" : pr.mergeable === false ? `⛔ 不可合并(${pr.state || "unknown"})` : "❓ 未知";
      return `• <b>#${pr.number}</b>: ${htmlEscape(pr.title)}\n  作者: <code>${htmlEscape(pr.user)}</code> | 状态: ${flag}`;
    }).join("\n\n");

    await sendLongMessage(msg, `📬 <b>待处理的PR:</b>\n\n${prList}`);
  }

  private async handleMerge(msg: Api.Message, args: string[]) {
    if (args.length < 2) {
      throw new Error("参数不足，需要提供仓库名和PR编号");
    }
    const [repoName, prNumberStr] = args;
    const prNumber = Number(prNumberStr);
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
      throw new Error("PR编号必须是数字");
    }

    await msg.edit({ text: `🔄 正在合并 <code>${htmlEscape(repoName)}</code> 中的 PR #${prNumber}...`, parseMode: "html" });

    const parts = repoName.split("/");
    if (parts.length !== 2 || !/^[A-Za-z0-9_.-]+$/.test(parts[0]) || !/^[A-Za-z0-9_.-]+$/.test(parts[1])) {
      throw new Error("仓库名格式应为 owner/repo，例如 octocat/Hello-World");
    }
    const [owner, repo] = parts;

    const api = await getApi();
    try {
      await api.put(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}/merge`);
      await msg.edit({ text: `✅ 成功合并 PR #${prNumber}`, parseMode: "html" });
    } catch (error: any) {
      const errorMsg = error.response?.data?.message || error.message;
      throw new Error(`合并失败: ${errorMsg}`);
    }
  }

  private async handleMergeAll(msg: Api.Message, args: string[]) {
    if (args.length < 1) {
      throw new Error("参数不足，需要提供仓库名");
    }
    if (args[1] !== "confirm") {
      await msg.edit({ text: `⚠️ 批量合并不可撤销。确认请发送 <code>${mainPrefix}${pluginName} mergeall ${htmlEscape(args[0])} confirm</code>`, parseMode: "html" });
      return;
    }
    const repoName = args[0];
    await msg.edit({ text: `🔄 正在准备批量合并 <code>${htmlEscape(repoName)}</code> 的PR...`, parseMode: "html" });

    const parts = repoName.split("/");
    if (parts.length !== 2 || !/^[A-Za-z0-9_.-]+$/.test(parts[0]) || !/^[A-Za-z0-9_.-]+$/.test(parts[1])) {
      throw new Error("仓库名格式应为 owner/repo，例如 octocat/Hello-World");
    }
    const [owner, repo] = parts;

    const api = await getApi();

    // 1. 获取所有PR的详细信息
    const prsResponse = await api.get(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`, {
      params: { state: "open", per_page: 50 }
    });

    const prsList: any[] = prsResponse.data || [];
    if (!prsList.length) {
      await msg.edit({ text: `ℹ️ 仓库 <code>${htmlEscape(repoName)}</code> 中没有待处理的PR。`, parseMode: "html" });
      return;
    }

    // 2. 筛选可合并的PR
    const mergeablePRs = [];
    for (const item of prsList) {
        try {
            const pr = await api.get(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${item.number}`);
            if (pr.data?.mergeable) {
                mergeablePRs.push(item);
            }
        } catch (e) {
            // 忽略获取详情失败的PR
        }
    }

    if (mergeablePRs.length === 0) {
      await msg.edit({ text: `ℹ️ 仓库 <code>${htmlEscape(repoName)}</code> 中没有可自动合并的PR。`, parseMode: "html" });
      return;
    }

    // 按PR编号升序排序
    mergeablePRs.sort((a, b) => a.number - b.number);

    // 3. 依次合并
    let report = `🔀 <b>批量合并报告 for <code>${htmlEscape(repoName)}</code>:</b>\n\n`;
    let successCount = 0;
    let failCount = 0;

    for (const pr of mergeablePRs) {
      try {
        await api.put(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pr.number}/merge`);
        report += `✅ <b>#${pr.number}</b>: ${htmlEscape(pr.title)} - <b>成功</b>\n`;
        successCount++;
      } catch (error: any) {
        const errorMsg = error.response?.data?.message || error.message;
        report += `❌ <b>#${pr.number}</b>: ${htmlEscape(pr.title)} - <b>失败:</b> ${htmlEscape(errorMsg)}\n`;
        failCount++;
      }
      // 编辑消息以显示进度
      await sendLongMessage(msg, report + `\n🔄 进度: ${successCount + failCount}/${mergeablePRs.length}...`);
    }

    report += `\n🎉 <b>操作完成:</b> ${successCount}个成功, ${failCount}个失败。`;
    await sendLongMessage(msg, report);
  }

  // Panel Settings Adapter
  panelAdapter: PanelSettingsAdapter = {
    id: "git_PR",
    title: "git_PR",
    description: "GitHub/GitLab PR 管理配置",
    category: "插件配置",
    icon: "🔀",
    getSchema: (): PanelSettingField[] => [
      {
            "key": "token",
            "label": "Access Token",
            "type": "password",
            "secret": true,
            "description": "GitHub/GitLab 个人访问令牌"
      },
      {
            "key": "baseUrl",
            "label": "Git 实例地址",
            "type": "string",
            "default": "https://api.github.com",
            "placeholder": "https://api.github.com",
            "description": "Git API 地址，GitHub 用 https://api.github.com"
      }
],
    getValues: async (): Promise<Record<string, unknown>> => {
      const d = await ConfigManager.all();
      return { token: d[CONFIG_KEYS.TOKEN] ? "********" : "", baseUrl: d[CONFIG_KEYS.API_BASE_URL] || "https://api.github.com" };
    },
    setValues: async (patch: Record<string, unknown>): Promise<void> => {
      const out: Record<string, string> = {};
      if (typeof patch.token === "string" && patch.token && !patch.token.startsWith("*")) out[CONFIG_KEYS.TOKEN] = patch.token;
      if (typeof patch.baseUrl === "string" && patch.baseUrl) {
        if (!validBaseUrl(patch.baseUrl)) throw new Error("API 地址须为 https 且无凭据/查询串");
        out[CONFIG_KEYS.API_BASE_URL] = patch.baseUrl.replace(/\/$/, "");
      }
      if (Object.keys(out).length) await ConfigManager.setMany(out);
    },
  };
}

export default new GitManagerPlugin();
