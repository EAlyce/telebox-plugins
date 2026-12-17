// 插件系统
import { Plugin } from "@utils/pluginBase";
import { getPrefixes } from "@utils/pluginManager";

// Telegram API
import { Api } from "teleproto";

// 内置依赖库
import axios from "axios";
import { exec, execFile, spawn } from "child_process";
import * as fs from "fs";
import { generateKeyPairSync } from "crypto";
import { promisify } from "util";

import { htmlEscape } from "@utils/htmlEscape";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

type WarpAccount = { privateKey: string; address6: string; address4?: string; peerPublicKey?: string; endpoint?: string };

// 写文件走 stdin（sudo tee），内容不进 shell 命令行/argv，避免私钥等出现在 ps 里
async function writeFileViaStdin(filePath: string, content: string, mode: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("sudo", ["tee", filePath], { stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("writeFileViaStdin timeout")); }, 30000);
    child.stderr.on("data", (d) => { err += d.toString(); });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(err || ("tee exit " + code))); });
    child.stdin.end(content);
  });
  await execFileAsync("sudo", ["chmod", mode, filePath], { timeout: 30000 });
}

// 获取命令前缀
const prefixes = getPrefixes();
const mainPrefix = prefixes[0] || ".";
// 命令执行统一封装
class SystemExecutor {
   static async run(cmd: string): Promise<{ success: boolean; output: string; error?: string }> {
     try {
       const { stdout, stderr } = await execAsync(cmd, { timeout: 600000, maxBuffer: 16 * 1024 * 1024 });
       return { success: true, output: String(stdout ?? "").trim(), error: String(stderr ?? "").trim() };
     } catch (e: any) {
       return {
         success: false,
         output: String(e?.stdout ?? "").trim(),
         error: String(e?.stderr ?? e?.message ?? e ?? "").trim(),
       };
     }
   }

   static async runSudo(cmd: string): Promise<{ success: boolean; output: string; error?: string }> {
     return this.run(`sudo ${cmd}`);
   }
 }

// HTML转义（每个插件必须实现）
// 常量配置
const DEFAULT_PORT = 40000;
const WARP_CONFIG_FILE = "/etc/wireguard/warp-account.conf";
const WIREPROXY_CONFIG_FILE = "/etc/wireguard/proxy.conf";
const WIREPROXY_SERVICE_FILE = "/lib/systemd/system/wireproxy.service";
const WIREPROXY_BINARY = "/usr/bin/wireproxy";

// 账户管理
class AccountManager {
  static async getOrCreate(): Promise<WarpAccount> {
    const localAccount = await this.readLocal();
    if (localAccount) return localAccount;
    return await this.register();
  }

  private static async readLocal(): Promise<WarpAccount | null> {
    try {
      const { stdout: raw } = await execFileAsync("sudo", ["cat", WARP_CONFIG_FILE], { timeout: 30000, maxBuffer: 1024 * 1024 });
      const data = JSON.parse(raw);
      if (data.private_key && data.v6) {
        return { privateKey: String(data.private_key), address6: String(data.v6), address4: data.v4 ? String(data.v4) : undefined, peerPublicKey: data.peer_public_key ? String(data.peer_public_key) : undefined, endpoint: data.endpoint ? String(data.endpoint) : undefined };
      }
    } catch {}
    return null;
  }

  // 私钥本地生成（X25519，等同 wg genkey），只把公钥发给 Cloudflare 官方注册接口；
  // 不再用第三方网站生成/下发私钥。
  private static async register(): Promise<WarpAccount> {
    try {
      const { publicKey, privateKey } = generateKeyPairSync("x25519");
      const privRaw = Buffer.from(privateKey.export({ type: "pkcs8", format: "der" }).subarray(-32));
      privRaw[0] &= 248; privRaw[31] = (privRaw[31] & 127) | 64; // WireGuard clamp
      const privateKeyB64 = privRaw.toString("base64");
      const publicKeyB64 = Buffer.from(publicKey.export({ type: "spki", format: "der" }).subarray(-32)).toString("base64");

      const headers = { "Content-Type": "application/json", "CF-Client-Version": "a-6.11-2223", "User-Agent": "okhttp/3.12.1" };
      const reg = await axios.post("https://api.cloudflareclient.com/v0a2223/reg", {
        key: publicKeyB64, install_id: "", fcm_token: "",
        tos: new Date().toISOString(), model: "PC", serial_number: "", locale: "en_US",
      }, { headers, timeout: 15000, maxContentLength: 1024 * 1024 });
      const data = reg.data?.result ?? reg.data;
      if (!data?.id || !data?.token) throw new Error("注册响应缺少 id/token");

      // 新设备默认 warp_enabled=false，需带 token 启用后才应答握手
      const patch = await axios.patch(`https://api.cloudflareclient.com/v0a2223/reg/${encodeURIComponent(data.id)}`,
        { warp_enabled: true },
        { headers: { ...headers, Authorization: `Bearer ${data.token}` }, timeout: 15000, maxContentLength: 1024 * 1024 });
      const cfg = (patch.data?.result ?? patch.data)?.config ?? data.config;
      const address6 = String(cfg?.interface?.addresses?.v6 || "");
      const address4 = String(cfg?.interface?.addresses?.v4 || "");
      const peerPublicKey = String(cfg?.peers?.[0]?.public_key || "");
      const endpoint = String(cfg?.peers?.[0]?.endpoint?.host || "");
      // 字段要写进 wireproxy 配置，先严格校验防配置注入
      if (!/^[0-9a-fA-F:]+$/.test(address6)) throw new Error("注册响应 v6 地址无效");
      if (address4 && !/^[0-9.]+$/.test(address4)) throw new Error("注册响应 v4 地址无效");
      if (peerPublicKey && !/^[A-Za-z0-9+/]{43}=$/.test(peerPublicKey)) throw new Error("注册响应 peer 公钥无效");
      if (endpoint && !/^[A-Za-z0-9.-]+:\d+$/.test(endpoint)) throw new Error("注册响应 endpoint 无效");

      const account: WarpAccount = { privateKey: privateKeyB64, address6, address4: address4 || undefined, peerPublicKey: peerPublicKey || undefined, endpoint: endpoint || undefined };
      const accountData = JSON.stringify({ type: "free", private_key: privateKeyB64, v6: address6, v4: address4 || undefined, peer_public_key: peerPublicKey || undefined, endpoint: endpoint || undefined }, null, 2);
      await execFileAsync("sudo", ["mkdir", "-p", "/etc/wireguard"], { timeout: 30000 });
      await writeFileViaStdin(WARP_CONFIG_FILE, accountData, "600");
      return account;
    } catch (error: any) {
      throw new Error(`账户注册失败: ${error?.response?.status ? `HTTP ${error.response.status}` : error.message}`);
    }
  }
}

// wireproxy 管理
class WireproxyManager {
  private static async _getOrCreateAccount(): Promise<WarpAccount> {
    return AccountManager.getOrCreate();
  }

  static async getStatus(): Promise<string> {
    try {
      const [svc, socks, cfg, bin, acc, dns, ipt, ips, kmod] = await Promise.all([
        SystemExecutor.run("systemctl is-active wireproxy"),
        SystemExecutor.run("ss -tlnp | grep -i wireproxy | head -1"),
        SystemExecutor.run(`test -f ${WIREPROXY_CONFIG_FILE}`),
        SystemExecutor.run(`test -f ${WIREPROXY_BINARY}`),
        SystemExecutor.run(`test -f ${WARP_CONFIG_FILE}`),
        SystemExecutor.run("systemctl is-active dnsmasq"),
        SystemExecutor.run("command -v iptables"),
        SystemExecutor.run("command -v ipset"),
        SystemExecutor.run("lsmod | grep -w wireguard"),
      ]);

      const svcStatus = svc.success ? svc.output : "inactive";
      const portMatch = socks.success ? socks.output.match(/:(\d+)\b/) : null;
      const port = portMatch ? parseInt(portMatch[1], 10) : 0;

      // 检查代理配置状态
      let proxyInfo = "";
      if (svcStatus === "active" && port) {
        const pwdResult = await SystemExecutor.run("pwd");
        if (pwdResult.success) {
          const programDir = pwdResult.output.trim();
          let tgProxyStatus = "❌ 未配置";
          let musicProxyStatus = "❌ 未配置";

          // 检查 Telegram 代理
          const tgConfigPath = `${programDir}/config.json`;
          const tgConfigCheck = await SystemExecutor.run(`test -f ${tgConfigPath}`);
          if (tgConfigCheck.success) {
            const readResult = await SystemExecutor.run(`cat ${tgConfigPath}`);
            if (readResult.success) {
              try {
                const config = JSON.parse(readResult.output);
                if (config.proxy && config.proxy.port === port) {
                  tgProxyStatus = `✅ 已配置 (端口: ${port})`;
                }
              } catch {
                tgProxyStatus = "❓ 配置文件解析失败";
              }
            }
          }

          // 检查 Music 代理
          const musicConfigPath = `${programDir}/assets/music/music_config.json`;
          const musicConfigCheck = await SystemExecutor.run(`test -f ${musicConfigPath}`);
          if (musicConfigCheck.success) {
            const readResult = await SystemExecutor.run(`cat ${musicConfigPath}`);
            if (readResult.success) {
              try {
                const musicConfig = JSON.parse(readResult.output);
                const musicProxy = musicConfig["music_ytdlp_proxy"];
                if (musicProxy && musicProxy.includes(`:${port}`)) {
                  musicProxyStatus = `✅ 已配置 (端口: ${port})`;
                }
              } catch {
                musicProxyStatus = "❓ 配置文件解析失败";
              }
            }
          }
          
          proxyInfo = `\n<b>代理状态</b>\n- Telegram 代理: ${tgProxyStatus}\n- Music 代理: ${musicProxyStatus}`;
        }
      }

      let wireproxyStatusLine = "";
      if (svcStatus === "active") {
        wireproxyStatusLine = `WireProxy: ✅ 运行中${port ? ` (端口: ${port})` : ""}`;
      } else if (bin.success) {
        wireproxyStatusLine = "WireProxy: ⚠️ 已安装但未运行";
      } else {
        wireproxyStatusLine = "WireProxy: ❌ 未安装";
      }

      const text = `📊 <b>WARP 综合状态</b>\n\n<b>WireProxy</b>\n- ${htmlEscape(wireproxyStatusLine)}\n- 配置文件: ${cfg.success ? "存在" : "不存在"}\n- 可执行文件: ${bin.success ? "存在" : "不存在"}\n- 账户文件: ${acc.success ? "存在" : "不存在"}${proxyInfo}\n\n<b>Iptables 方案</b>\n- dnsmasq: ${dns.success && dns.output === "active" ? "✅ 运行中" : "❌ 未运行"}\n- iptables: ${ipt.success ? "✅ 已安装" : "❌ 未安装"}\n- ipset: ${ips.success ? "✅ 已安装" : "❌ 未安装"}\n\n<b>内核</b>\n- WireGuard 模块: ${kmod.success ? "✅ 已加载" : "⚠️ 未加载"}`;

      return text;
    } catch (e: any) {
      return `❌ 查询状态失败: ${htmlEscape(e?.message || e)}`;
    }
  }

  private static async _getCurrentIpInfo(port: number): Promise<{ ipv4: string; ipv6: string }> {
    const fetchIp = async (version: 4 | 6): Promise<string> => {
      const maxRetries = 5;
      const retryDelay = 2000; // 2 seconds
      for (let i = 0; i < maxRetries; i++) {
        const cmd = `curl -${version} --socks5-hostname 127.0.0.1:${port} -s -m 8 ip.gs/json`;
        const result = await SystemExecutor.run(cmd);
        if (result.success && result.output.includes('"ip"')) {
          try {
            const data = JSON.parse(result.output);
            return `${data.ip} ${data.country} ${data.organisation}`.trim();
          } catch {
            // JSON parsing failed, continue to retry
          }
        }
        if (i < maxRetries - 1) {
          await new Promise(resolve => setTimeout(resolve, retryDelay));
        }
      }
      return "查询失败 (多次尝试后)";
    };

    const [ipv4, ipv6] = await Promise.all([fetchIp(4), fetchIp(6)]);
    return { ipv4, ipv6 };
  }

  private static async findAvailablePort(start = DEFAULT_PORT, end = 50000): Promise<number> {
    for (let port = start; port <= end; port++) {
      const result = await SystemExecutor.run(`ss -tln | grep :${port}`);
      if (!result.success || !result.output) return port;
    }
    return DEFAULT_PORT;
  }

  private static async installBinary(): Promise<void> {
    const archResult = await SystemExecutor.run("uname -m");
    const arch = archResult.output;
    
    let archName = "amd64";
    if (arch === "aarch64" || arch === "arm64") archName = "arm64";
    else if (arch === "x86_64") archName = "amd64";
    else if (arch === "armv7l" || arch === "armhf") archName = "arm";
    else if (arch === "i386" || arch === "i686") archName = "386";
    else throw new Error(`不支持的架构: ${arch}`);

    const version = "1.0.9";
    const url = `https://github.com/pufferffish/wireproxy/releases/download/v${version}/wireproxy_linux_${archName}.tar.gz`;
    
    // 固定版本下载；解压前校验包内路径，拒绝绝对路径/.. 穿越，只取 wireproxy 一个文件
    const installCmd = `set -e; d=$(mktemp -d); trap 'rm -rf "$d"' EXIT; (wget -T 30 -q -O "$d/w.tar.gz" ${url} || curl -fL --connect-timeout 30 -s -o "$d/w.tar.gz" ${url}); if tar tzf "$d/w.tar.gz" | grep -Eq '(^/|\.\./)'; then echo unsafe-tar; exit 1; fi; tar xzf "$d/w.tar.gz" -C "$d" wireproxy; install -m 0755 "$d/wireproxy" ${WIREPROXY_BINARY}`;
    
    const result = await execFileAsync("sudo", ["bash", "-c", installCmd], { timeout: 180000 }).then(r => ({ success: true, output: String(r.stdout || ""), error: String(r.stderr || "") })).catch((e: any) => ({ success: false, output: String(e?.stdout || ""), error: String(e?.stderr || e?.message || e) }));
    if (!result.success) {
      throw new Error(`安装失败: ${result.error}`);
    }
  }

  static async setupAndStart(port?: number): Promise<string> {
    try {
      const targetPort = port || (await this.findAvailablePort());
      
      if (targetPort < 1 || targetPort > 65535 || isNaN(targetPort)) {
        return `❌ 无效端口: ${targetPort}`;
      }

      // 检查并安装二进制文件
      const binCheck = await SystemExecutor.run(`test -f ${WIREPROXY_BINARY} && echo exists || echo missing`);
      if (binCheck.output.trim() !== "exists") {
        await this.installBinary();
      }

      // 获取账户信息
      const account = await AccountManager.getOrCreate();
      
      // 生成配置文件
      const config = this.generateConfig(account, targetPort);
      await execFileAsync("sudo", ["mkdir", "-p", "/etc/wireguard"], { timeout: 30000 });
      await writeFileViaStdin(WIREPROXY_CONFIG_FILE, config, "600"); // 含私钥，600 且不进 argv

      // 创建系统服务
      const service = this.generateService();
      await writeFileViaStdin(WIREPROXY_SERVICE_FILE, service, "644");

      // 启动服务
      const startResult = await SystemExecutor.runSudo("systemctl daemon-reload && systemctl enable wireproxy && systemctl restart wireproxy");
      if (!startResult.success) {
        throw new Error(`服务启动失败: ${startResult.error}`);
      }

      return `✅ WireProxy 已启动，SOCKS5 代理: 127.0.0.1:${targetPort}`;
    } catch (error: any) {
      return `❌ 启动失败: ${htmlEscape(error.message)}`;
    }
  }

  private static generateConfig(account: WarpAccount, port: number): string {
    const address4 = `${account.address4 || "172.16.0.2"}/32`;
    const address6 = `${account.address6}/128`;
    const dns = "1.1.1.1,8.8.8.8,8.8.4.4,2606:4700:4700::1111,2001:4860:4860::8888,2001:4860:4860::8844";
    
    return `[Interface]
PrivateKey = ${account.privateKey}
Address = ${address4}
Address = ${address6}
DNS = ${dns}
MTU = 1280

[Peer]
PublicKey = ${account.peerPublicKey || "bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo="}
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = ${account.endpoint || "engage.cloudflareclient.com:2408"}
PersistentKeepalive = 25

[Socks5]
BindAddress = 127.0.0.1:${port}`;
  }

  private static generateService(): string {
    return `[Unit]
Description=WireProxy for WARP
Wants=network-online.target
After=network-online.target
Documentation=https://github.com/fscarmen/warp-sh
Documentation=https://github.com/pufferffish/wireproxy

[Service]
ExecStart=${WIREPROXY_BINARY} -c ${WIREPROXY_CONFIG_FILE}
RemainAfterExit=yes
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target`;
  }

  static async stop(): Promise<string> {
    try {
      await execAsync("sudo systemctl stop wireproxy || true");
      await execAsync("sudo systemctl disable wireproxy || true");
      return "✅ wireproxy 已停止";
    } catch (e: any) {
      return `❌ wireproxy 停止失败: ${htmlEscape(e?.message || e)}`;
    }
  }

  static async restart(): Promise<string> {
    const binCheck = await SystemExecutor.run(`test -f ${WIREPROXY_BINARY}`);
    if (!binCheck.success) {
      return `❌ WireProxy 未安装，无法重启。请先使用 <code>${htmlEscape(mainPrefix)}warp w</code> 安装。`;
    }

    try {
      const restartResult = await SystemExecutor.runSudo("systemctl restart wireproxy");
      if (!restartResult.success) {
        if (restartResult.error?.includes("not found")) {
          return `❌ WireProxy 服务未找到。可能安装不完整，请尝试重新安装: <code>${htmlEscape(mainPrefix)}warp w</code>`;
        }
        throw new Error(restartResult.error);
      }

      return "✅ WireProxy 已重启，IP 已更换";
    } catch (e: any) {
      return `❌ 重启失败: ${htmlEscape(e?.message || e)}`;
    }
  }

  static async setPort(port: number): Promise<string> {
    if (!Number.isFinite(port) || port < 1 || port > 65535) {
      return "❌ 端口无效";
    }
    
    try {
      const updateResult = await SystemExecutor.runSudo(`sed -i 's/BindAddress.*/BindAddress = 127.0.0.1:${port}/g' ${WIREPROXY_CONFIG_FILE}`);
      if (!updateResult.success) {
        throw new Error(`配置更新失败: ${updateResult.error}`);
      }
      
      const restartResult = await SystemExecutor.runSudo("systemctl restart wireproxy");
      if (!restartResult.success) {
        throw new Error(`服务重启失败: ${restartResult.error}`);
      }
      
      return `✅ 端口已更新为 ${port} 并重启服务`;
    } catch (error: any) {
      return `❌ 端口更新失败: ${htmlEscape(error.message)}`;
    }
  }

  // 仅卸载 WireProxy 自身：停服务、删自身配置/二进制；不动 dnsmasq/iptables/ipset/软件包//etc/wireguard 目录
  static async uninstall(): Promise<string> {
    try {
      await SystemExecutor.runSudo("systemctl stop wireproxy 2>/dev/null || true");
      await SystemExecutor.runSudo("systemctl disable wireproxy 2>/dev/null || true");
      await SystemExecutor.runSudo(`rm -f ${WIREPROXY_SERVICE_FILE} /etc/systemd/system/wireproxy.service ${WIREPROXY_BINARY} ${WIREPROXY_CONFIG_FILE} ${WARP_CONFIG_FILE}`);
      await SystemExecutor.runSudo("systemctl daemon-reload 2>/dev/null || true");
      return "✅ WireProxy 已卸载（仅自身服务/配置/二进制；dnsmasq、iptables、软件包未动）。彻底清理用 uninstall_all 确认彻底卸载。";
    } catch (e: any) {
      return `❌ 卸载失败: ${htmlEscape(e?.message || e)}`;
    }
  }

  // 彻底卸载：清 iptables/ipset、purge dnsmasq/ipset/wireguard-tools、删 /etc/wireguard。
  // 仅在命令带确认词时调用（见 handleWarp）。
  static async uninstallAll(): Promise<string> {
    try {
      // 第一步：停止所有服务（忽略错误）
      await SystemExecutor.runSudo("systemctl stop wireproxy 2>/dev/null || true");
      await SystemExecutor.runSudo("systemctl stop dnsmasq 2>/dev/null || true");
      await SystemExecutor.runSudo("wg-quick down warp 2>/dev/null || true");
      
      // 第二步：禁用服务（忽略错误）
      await SystemExecutor.runSudo("systemctl disable wireproxy 2>/dev/null || true");
      await SystemExecutor.runSudo("systemctl disable dnsmasq 2>/dev/null || true");
      await SystemExecutor.runSudo("systemctl disable wg-quick@warp 2>/dev/null || true");

      // 第三步：强制终止进程（等待一秒让进程完全退出）
      await SystemExecutor.runSudo("pkill -9 wireproxy 2>/dev/null || true");
      await SystemExecutor.runSudo("pkill -9 dnsmasq 2>/dev/null || true");
      await SystemExecutor.runSudo("pkill -9 -f 'wg-quick' 2>/dev/null || true");
      await new Promise(resolve => setTimeout(resolve, 1000));

      // 第四步：清理网络配置
      await SystemExecutor.runSudo("chattr -i /etc/resolv.conf 2>/dev/null || true");
      await SystemExecutor.runSudo("[ -f /etc/resolv.conf.bak ] && mv /etc/resolv.conf.bak /etc/resolv.conf 2>/dev/null || true");
      await SystemExecutor.runSudo("iptables -F 2>/dev/null || true");
      await SystemExecutor.runSudo("iptables -X 2>/dev/null || true");
      await SystemExecutor.runSudo("ipset flush warp 2>/dev/null || true");
      await SystemExecutor.runSudo("ipset destroy warp 2>/dev/null || true");

      // 第五步：删除服务文件
      await SystemExecutor.runSudo("rm -f /etc/systemd/system/wireproxy.service 2>/dev/null || true");
      await SystemExecutor.runSudo("rm -f /lib/systemd/system/wireproxy.service 2>/dev/null || true");
      await SystemExecutor.runSudo("rm -f /etc/systemd/system/dnsmasq.service 2>/dev/null || true");
      await SystemExecutor.runSudo("systemctl daemon-reload 2>/dev/null || true");

      // 第六步：删除二进制文件和配置目录
      await SystemExecutor.runSudo("rm -f /usr/bin/wireproxy 2>/dev/null || true");
      await SystemExecutor.runSudo("rm -rf /etc/wireguard 2>/dev/null || true");
      
      // 第七步：尝试卸载软件包（忽略所有错误）
      await SystemExecutor.runSudo("apt-get remove -y --purge dnsmasq ipset wireguard-tools 2>/dev/null || yum remove -y dnsmasq ipset wireguard-tools 2>/dev/null || true");
      await SystemExecutor.runSudo("apt-get autoremove -y 2>/dev/null || true");

      // 等待文件系统同步
      await new Promise(resolve => setTimeout(resolve, 500));

      // 最终校验（更宽松的检查）
      const [wpSvc, dnsSvc, wgDir, wpBin] = await Promise.all([
        SystemExecutor.run("systemctl is-active wireproxy 2>/dev/null"),
        SystemExecutor.run("systemctl is-active dnsmasq 2>/dev/null"),
        SystemExecutor.run("[ -d /etc/wireguard ] && echo 'exists' || echo 'deleted'"),
        SystemExecutor.run("[ -f /usr/bin/wireproxy ] && echo 'exists' || echo 'deleted'"),
      ]);
      
      // 只有在关键组件仍然存在时才报告残留
      const criticalRemains = wpSvc.output === "active" || wgDir.output === 'exists' || wpBin.output === 'exists';
      
      if (criticalRemains) {
        return "⚠️ 卸载完成，但检测到部分关键文件残留。建议重启系统后重试，或手动删除 /etc/wireguard 目录。";
      } else {
        return "✅ 所有 WARP 相关组件已彻底卸载。";
      }
    } catch (e: any) {
      return `❌ 卸载过程中出现错误: ${htmlEscape(e?.message || e)}。建议重启后重试。`;
    }
  }
}

// 帮助文本
const helpText = `⚡ <b>WARP 管理面板</b>

<b>主要方案 (二选一)</b>
  <b>1. WireProxy (Socks5 代理)</b>
    <code>${htmlEscape(mainPrefix)}warp w [端口]</code> - 安装并启动 (与 Iptables 方案互斥)

  <b>2. Iptables (透明代理)</b>
    <code>${htmlEscape(mainPrefix)}warp e</code> - 安装 Iptables + dnsmasq + ipset (与 WireProxy 方案互斥)

<b>辅助命令</b>
<code>${htmlEscape(mainPrefix)}warp status</code> - 查看 WARP 综合状态
<code>${htmlEscape(mainPrefix)}warp y</code> - 切换 WireProxy 开/关
<code>${htmlEscape(mainPrefix)}warp ip</code> - 重启 WireProxy (更换 WARP IP)
<code>${htmlEscape(mainPrefix)}warp port &lt;端口&gt;</code> - 修改 WireProxy 监听端口
<code>${htmlEscape(mainPrefix)}warp proxy</code> - 配置 Telegram 代理设置 (需要 WireProxy 运行)
<code>${htmlEscape(mainPrefix)}warp unproxy</code> - 关闭 Telegram 代理设置
<code>${htmlEscape(mainPrefix)}warp music</code> - 配置 Music 插件代理设置
<code>${htmlEscape(mainPrefix)}warp unmusic</code> - 关闭 Music 插件代理设置

<b>系统</b>
<code>${htmlEscape(mainPrefix)}warp uninstall</code> - 仅卸载 WireProxy 自身
<code>${htmlEscape(mainPrefix)}warp uninstall_all 确认彻底卸载</code> - 彻底卸载所有组件（清 iptables、purge 软件包、删 /etc/wireguard，需确认词）`;

// 插件实现
class WarpPlugin extends Plugin {

  description: string = `Cloudflare WARP 管理\n\n${helpText}`;

  cmdHandlers = {
    warp: async (msg: Api.Message) => {
      await this.handleWarp(msg);
    },
  };

  // 子命令帮助
  private async showSubCommandHelp(subCmd: string, msg: Api.Message): Promise<void> {
    const cmd = `${mainPrefix}warp`;
    const safeCmd = htmlEscape(cmd);
    let text = "";
    switch (subCmd) {
      case "status":
        text = `📖 <b>状态查询</b>\n\n<code>${safeCmd} status</code> - 查看 WARP 综合状态 (WireProxy、账户文件、iptables 方案、WireGuard 模块)`;
        break;
      case "w":
        text = `📖 <b>启动</b>\n\n<code>${safeCmd} w [端口]</code> - 安装/更新 wireproxy 并启动`;
        break;
      case "stop":
        text = `📖 <b>停止</b>\n\n<code>${safeCmd} stop</code> - 停止并禁用 wireproxy`;
        break;
      case "ip":
        text = `📖 <b>重启/换IP</b>\n\n<code>${safeCmd} ip</code> - 重启 wireproxy 以更换 IP`;
        break;
      case "port":
        text = `📖 <b>端口</b>\n\n<code>${safeCmd} port &lt;端口&gt;</code> - 修改监听端口并重启`;
        break;
      case "uninstall":
      case "uninstall_all":
        text = `📖 <b>卸载</b>\n\n<code>${safeCmd} uninstall</code> - 仅卸载 WireProxy 自身（停服务、删自身配置/二进制）\n<code>${safeCmd} uninstall_all 确认彻底卸载</code> - 彻底卸载：清 iptables/ipset、purge dnsmasq/ipset/wireguard-tools、删 /etc/wireguard，必须带确认词`;
        break;
      case "y":
        text = `📖 <b>WireProxy 开关</b>\n\n<code>${safeCmd} y</code> - 连接或断开 WireProxy socks5`;
        break;
      case "e":
        text = `📖 <b>Iptables 方案</b>\n\n<code>${safeCmd} e</code> - 安装 Iptables 透明代理方案 (与 WireProxy 互斥)`;
        break;
      case "proxy":
        text = `📖 <b>代理设置</b>\n\n<code>${safeCmd} proxy</code> - 配置 Telegram 使用 WireProxy 代理 (默认端口 40000)`;
        break;
      case "unproxy":
        text = `📖 <b>关闭代理</b>\n\n<code>${safeCmd} unproxy</code> - 从 config.json 中移除 Telegram 代理配置`;
        break;
      case "music":
        text = `📖 <b>Music 代理</b>\n\n<code>${safeCmd} music</code> - 配置 Music 插件使用 WireProxy 代理 (需要 WireProxy 运行)`;
        break;
      case "unmusic":
        text = `📖 <b>关闭 Music 代理</b>\n\n<code>${safeCmd} unmusic</code> - 从 Music 配置中移除代理设置`;
        break;
      default:
        text = helpText;
        break;
    }
    await msg.edit({ text, parseMode: "html" });
  }

  // 配置代理设置
  private async configureProxy(): Promise<string> {
    try {
      // 检查 WireProxy 是否运行
      const svcCheck = await SystemExecutor.run("systemctl is-active wireproxy");
      if (!svcCheck.success || svcCheck.output !== "active") {
        return `❌ WireProxy 未运行。请先使用 <code>${htmlEscape(mainPrefix)}warp w</code> 启动 WireProxy。`;
      }

      // 获取当前端口
      const socksCheck = await SystemExecutor.run("ss -tlnp | grep -i wireproxy | head -1");
      const portMatch = socksCheck.success ? socksCheck.output.match(/:(\d+)\b/) : null;
      const port = portMatch ? parseInt(portMatch[1], 10) : 40000;

      // 获取程序目录并构建配置文件路径
      const pwdResult = await SystemExecutor.run("pwd");
      if (!pwdResult.success) {
        return "❌ 无法获取当前工作目录。";
      }
      
      const programDir = pwdResult.output.trim();
      const configPath = `${programDir}/config.json`;
      
      // 检查配置文件是否存在
      const configCheck = await SystemExecutor.run(`test -f ${configPath}`);
      if (!configCheck.success) {
        return `❌ 找不到配置文件: ${htmlEscape(configPath)}`;
      }

      // 读取配置文件
      const readResult = await SystemExecutor.run(`cat ${configPath}`);
      if (!readResult.success) {
        return "❌ 无法读取 config.json 文件。";
      }

      let config;
      try {
        config = JSON.parse(readResult.output);
      } catch {
        return "❌ config.json 文件格式错误。";
      }

      // 设置代理配置
      config.proxy = {
        ip: "127.0.0.1",
        port: port,
        socksType: 5
      };

      // 写回配置文件
      const configJson = JSON.stringify(config, null, 2);
      let writeOk = true;
      try { await fs.promises.writeFile(configPath, configJson, { mode: 0o600 }); await fs.promises.chmod(configPath, 0o600); } catch { writeOk = false; }
      if (!writeOk) {
        return "❌ 无法写入配置文件。";
      }

      return `✅ 代理配置已更新\n\n📋 <b>配置详情</b>\n- 代理类型: SOCKS5\n- 地址: 127.0.0.1\n- 端口: ${port}\n\n⚠️ <b>注意</b>: 需要重启 TeleBox 生效`;
    } catch (e: any) {
      return `❌ 配置代理失败: ${htmlEscape(e?.message || e)}`;
    }
  }

  // 关闭代理设置
  private async removeProxy(): Promise<string> {
    try {
      // 获取程序目录并构建配置文件路径
      const pwdResult = await SystemExecutor.run("pwd");
      if (!pwdResult.success) {
        return "❌ 无法获取当前工作目录。";
      }
      
      const programDir = pwdResult.output.trim();
      const configPath = `${programDir}/config.json`;
      
      // 检查配置文件是否存在
      const configCheck = await SystemExecutor.run(`test -f ${configPath}`);
      if (!configCheck.success) {
        return `❌ 找不到配置文件: ${htmlEscape(configPath)}`;
      }

      // 读取配置文件
      const readResult = await SystemExecutor.run(`cat ${configPath}`);
      if (!readResult.success) {
        return "❌ 无法读取 config.json 文件。";
      }

      let config;
      try {
        config = JSON.parse(readResult.output);
      } catch {
        return "❌ config.json 文件格式错误。";
      }

      // 检查是否已配置代理
      if (!config.proxy) {
        return "ℹ️ Telegram 代理未配置，无需关闭。";
      }

      // 移除代理配置
      delete config.proxy;

      // 写回配置文件
      const configJson = JSON.stringify(config, null, 2);
      let writeOk = true;
      try { await fs.promises.writeFile(configPath, configJson, { mode: 0o600 }); await fs.promises.chmod(configPath, 0o600); } catch { writeOk = false; }
      if (!writeOk) {
        return "❌ 无法写入配置文件。";
      }

      return `✅ Telegram 代理配置已关闭\n\n⚠️ <b>注意</b>: 需要重启 TeleBox 生效`;
    } catch (e: any) {
      return `❌ 关闭代理失败: ${htmlEscape(e?.message || e)}`;
    }
  }

  // 配置 Music 插件代理
  private async configureMusicProxy(): Promise<string> {
    try {
      // 检查 WireProxy 是否运行
      const svcCheck = await SystemExecutor.run("systemctl is-active wireproxy");
      if (!svcCheck.success || svcCheck.output !== "active") {
        return `❌ WireProxy 未运行。请先使用 <code>${htmlEscape(mainPrefix)}warp w</code> 启动 WireProxy。`;
      }

      // 获取当前端口
      const socksCheck = await SystemExecutor.run("ss -tlnp | grep -i wireproxy | head -1");
      const portMatch = socksCheck.success ? socksCheck.output.match(/:(\d+)\b/) : null;
      const port = portMatch ? parseInt(portMatch[1], 10) : 40000;

      // 获取程序目录并构建配置文件路径
      const pwdResult = await SystemExecutor.run("pwd");
      if (!pwdResult.success) {
        return "❌ 无法获取当前工作目录。";
      }
      
      const programDir = pwdResult.output.trim();
      const configPath = `${programDir}/assets/music/music_config.json`;
      
      // 检查 Music 配置文件是否存在
      const configCheck = await SystemExecutor.run(`test -f ${configPath}`);
      if (!configCheck.success) {
        // 创建目录和配置文件
        const createDirResult = await SystemExecutor.run(`mkdir -p ${programDir}/assets/music`);
        if (!createDirResult.success) {
          return "❌ 无法创建 Music 配置目录。";
        }
        
        // 创建默认配置文件
        const defaultConfig = {
          "music_ytdlp_proxy": `socks5://127.0.0.1:${port}`
        };
        const configJson = JSON.stringify(defaultConfig, null, 2);
        let writeOk = true;
        try { await fs.promises.writeFile(configPath, configJson, { mode: 0o600 }); await fs.promises.chmod(configPath, 0o600); } catch { writeOk = false; }
        if (!writeOk) {
          return "❌ 无法创建 Music 配置文件。";
        }
      } else {
        // 读取现有配置文件
        const readResult = await SystemExecutor.run(`cat ${configPath}`);
        if (!readResult.success) {
          return "❌ 无法读取 Music 配置文件。";
        }

        let config;
        try {
          config = JSON.parse(readResult.output);
        } catch {
          return "❌ Music 配置文件格式错误。";
        }

        // 设置代理配置
        config["music_ytdlp_proxy"] = `socks5://127.0.0.1:${port}`;

        // 写回配置文件
        const configJson = JSON.stringify(config, null, 2);
        let writeOk = true;
        try { await fs.promises.writeFile(configPath, configJson, { mode: 0o600 }); await fs.promises.chmod(configPath, 0o600); } catch { writeOk = false; }
        if (!writeOk) {
          return "❌ 无法更新 Music 配置文件。";
        }
      }

      return `✅ Music 插件代理配置已更新\n\n📋 <b>配置详情</b>\n- 代理类型: SOCKS5\n- 地址: 127.0.0.1\n- 端口: ${port}\n\n💡 <b>提示</b>: Music 插件现在可以通过 WARP 访问 YouTube`;
    } catch (e: any) {
      return `❌ 配置 Music 代理失败: ${htmlEscape(e?.message || e)}`;
    }
  }

  // 关闭 Music 插件代理
  private async removeMusicProxy(): Promise<string> {
    try {
      // 获取程序目录并构建配置文件路径
      const pwdResult = await SystemExecutor.run("pwd");
      if (!pwdResult.success) {
        return "❌ 无法获取当前工作目录。";
      }
      
      const programDir = pwdResult.output.trim();
      const configPath = `${programDir}/assets/music/music_config.json`;
      
      // 检查配置文件是否存在
      const configCheck = await SystemExecutor.run(`test -f ${configPath}`);
      if (!configCheck.success) {
        return "ℹ️ Music 插件配置文件不存在，无需关闭代理。";
      }

      // 读取配置文件
      const readResult = await SystemExecutor.run(`cat ${configPath}`);
      if (!readResult.success) {
        return "❌ 无法读取 Music 配置文件。";
      }

      let config;
      try {
        config = JSON.parse(readResult.output);
      } catch {
        return "❌ Music 配置文件格式错误。";
      }

      // 检查是否已配置代理
      if (!config["music_ytdlp_proxy"]) {
        return "ℹ️ Music 插件代理未配置，无需关闭。";
      }

      // 移除代理配置
      delete config["music_ytdlp_proxy"];

      // 写回配置文件
      const configJson = JSON.stringify(config, null, 2);
      let writeOk = true;
      try { await fs.promises.writeFile(configPath, configJson, { mode: 0o600 }); await fs.promises.chmod(configPath, 0o600); } catch { writeOk = false; }
      if (!writeOk) {
        return "❌ 无法更新 Music 配置文件。";
      }

      return `✅ Music 插件代理配置已关闭\n\n💡 <b>提示</b>: Music 插件现在将直接访问 YouTube`;
    } catch (e: any) {
      return `❌ 关闭 Music 代理失败: ${htmlEscape(e?.message || e)}`;
    }
  }

  // 主处理
  private async handleWarp(msg: Api.Message): Promise<void> {
    // 标准参数解析模式（参考规范）
    const lines = msg.text?.trim()?.split(/\r?\n/g) || [];
    const parts = lines?.[0]?.split(/\s+/) || [];
    const [, ...args] = parts; // 跳过命令本身
    const sub = (args[0] || "").toLowerCase();

    try {
      // 无参数时显示帮助
      if (!sub) {
        await msg.edit({ text: helpText, parseMode: "html" });
        return;
      }

      // 处理 help 在前的情况：${mainPrefix}help warp [subcommand]
      if (sub === "help" || sub === "h") {
        if (args[1]) {
          // 显示特定子命令的帮助
          const subCmd = args[1].toLowerCase();
          await this.showSubCommandHelp(subCmd, msg);
        } else {
          // 显示总帮助
          await msg.edit({ text: helpText, parseMode: "html" });
        }
        return;
      }

      // 处理 help 在后的情况：.warp [subcommand] help
      if (args[1] && (args[1].toLowerCase() === "help" || args[1].toLowerCase() === "h")) {
        await this.showSubCommandHelp(sub, msg);
        return;
      }

      switch (sub) {
        case "help":
        case "h":
          await msg.edit({ text: helpText, parseMode: "html" });
          return;

        case "status": {
          await msg.edit({ text: "🔄 正在获取状态...", parseMode: "html" });
          const statusText = await WireproxyManager.getStatus();
          await msg.edit({ text: statusText, parseMode: "html" });
          return;
        }

        case "w": {
          await msg.edit({ text: "🔄 正在检查环境...", parseMode: "html" });
          try {
            const { stdout } = await execAsync("systemctl is-active dnsmasq 2>/dev/null || echo 'inactive'");
            if (stdout.trim() === 'active') {
              await msg.edit({ text: "❌ Iptables/dnsmasq 方案似乎正在运行。请先禁用它，然后再启动 WireProxy。", parseMode: "html" });
              return;
            }
          } catch {}

          const port = args[1] ? parseInt(args[1], 10) : undefined;
          await msg.edit({ text: "🔄 正在启动 wireproxy...", parseMode: "html" });
          const ret = await WireproxyManager.setupAndStart(port);
          await msg.edit({ text: ret, parseMode: "html" });
          return;
        }

        case "stop": {
          await msg.edit({ text: "🔄 正在停止 wireproxy...", parseMode: "html" });
          const ret = await WireproxyManager.stop();
          await msg.edit({ text: ret, parseMode: "html" });
          return;
        }

        case "ip": {
          await msg.edit({ text: "🔄 正在重启 wireproxy (更换IP)...", parseMode: "html" });
          const ret = await WireproxyManager.restart();
          await msg.edit({ text: ret, parseMode: "html" });
          return;
        }

        case "port": {
          const p = parseInt(args[1] || "", 10);
          if (!p) {
            await msg.edit({ text: `❌ 请提供端口号\n\n用法: <code>${htmlEscape(mainPrefix)}warp port 40000</code>`, parseMode: "html" });
            return;
          }
          await msg.edit({ text: `🔄 正在修改端口为 ${p}...`, parseMode: "html" });
          const ret = await WireproxyManager.setPort(p);
          await msg.edit({ text: ret, parseMode: "html" });
          return;
        }

        case "uninstall": {
          await msg.edit({ text: "⚠️ 正在卸载 wireproxy（仅自身）...", parseMode: "html" });
          const ret = await WireproxyManager.uninstall();
          await msg.edit({ text: ret, parseMode: "html" });
          return;
        }

        case "uninstall_all": {
          if (args[1] !== "确认彻底卸载") {
            await msg.edit({ text: `⚠️ <b>彻底卸载会</b>：清 iptables/ipset、purge dnsmasq/ipset/wireguard-tools、删除 /etc/wireguard，可能影响其他服务。\n确认请发：<code>${htmlEscape(mainPrefix)}warp uninstall_all 确认彻底卸载</code>\n只卸 WireProxy 请用 <code>${htmlEscape(mainPrefix)}warp uninstall</code>`, parseMode: "html" });
            return;
          }
          await msg.edit({ text: "⚠️ 正在彻底卸载所有 WARP 组件...", parseMode: "html" });
          const ret = await WireproxyManager.uninstallAll();
          await msg.edit({ text: ret, parseMode: "html" });
          return;
        }

        case "y": {
          await msg.edit({ text: "🔄 正在切换 WireProxy 状态...", parseMode: "html" });
          const status = await WireproxyManager.getStatus();
          let result;
          if (status.includes("✅ 运行中")) {
            result = await WireproxyManager.stop();
          } else {
            result = await WireproxyManager.setupAndStart();
          }
          await msg.edit({ text: result, parseMode: "html" });
          return;
        }

        case "e": {
          await msg.edit({ text: "🔄 正在检查环境...", parseMode: "html" });
          const wpStatus = await WireproxyManager.getStatus();
          if (wpStatus.includes("✅ 运行中")) {
            await msg.edit({ text: `❌ WireProxy 正在运行。请先使用 <code>${htmlEscape(mainPrefix)}warp stop</code> 停止它，然后再安装 Iptables 方案。`, parseMode: "html" });
            return;
          }

          if (args[1] !== "确认安装") {
            await msg.edit({ text: `⚠️ 将通过 apt/yum 安装 iptables、dnsmasq、ipset 系统软件包。确认请发：<code>${htmlEscape(mainPrefix)}warp e 确认安装</code>`, parseMode: "html" });
            return;
          }
          await msg.edit({ text: "🔄 正在安装 Iptables + dnsmasq + ipset 方案...", parseMode: "html" });
          try {
            await execAsync("sudo apt-get update && sudo apt-get install -y iptables dnsmasq ipset || sudo yum install -y iptables dnsmasq ipset");
            await msg.edit({ text: "✅ Iptables + dnsmasq + ipset 方案已安装", parseMode: "html" });
          } catch (e: any) {
            await msg.edit({ text: `❌ 安装失败: ${htmlEscape(e.message)}`, parseMode: "html" });
          }
          return;
        }

        case "proxy": {
          await msg.edit({ text: "🔄 正在配置代理设置...", parseMode: "html" });
          const result = await this.configureProxy();
          await msg.edit({ text: result, parseMode: "html" });
          return;
        }

        case "unproxy": {
          await msg.edit({ text: "🔄 正在关闭代理设置...", parseMode: "html" });
          const result = await this.removeProxy();
          await msg.edit({ text: result, parseMode: "html" });
          return;
        }

        case "music": {
          await msg.edit({ text: "🔄 正在配置 Music 插件代理...", parseMode: "html" });
          const result = await this.configureMusicProxy();
          await msg.edit({ text: result, parseMode: "html" });
          return;
        }

        case "unmusic": {
          await msg.edit({ text: "🔄 正在关闭 Music 插件代理...", parseMode: "html" });
          const result = await this.removeMusicProxy();
          await msg.edit({ text: result, parseMode: "html" });
          return;
        }

        default:
          // 未知命令
          await msg.edit({
            text: `❌ <b>未知命令:</b> <code>${htmlEscape(sub)}</code>\n\n${helpText}`,
            parseMode: "html"
          });
      }
    } catch (error: any) {
      console.error("[warp] 插件执行失败:", error);
      
      // 处理特定错误类型
      if (error.message?.includes("FLOOD_WAIT")) {
        const waitTime = parseInt(error.message.match(/\d+/)?.[0] || "60");
        await msg.edit({
          text: `⏳ <b>请求过于频繁</b>\n\n需要等待 ${waitTime} 秒后重试`,
          parseMode: "html"
        });
        return;
      }
      
      if (error.message?.includes("MESSAGE_TOO_LONG")) {
        await msg.edit({
          text: "❌ <b>消息过长</b>\n\n请减少内容长度或使用文件发送",
          parseMode: "html"
        });
        return;
      }
      
      // 通用错误处理
      await msg.edit({
        text: `❌ <b>操作失败:</b> ${htmlEscape(error.message || "未知错误")}`,
        parseMode: "html"
      });
    }
  }
}

export default new WarpPlugin();
