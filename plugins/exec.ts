import { execFile } from "child_process";
import { Plugin, type PluginRuntimeContext } from "@utils/pluginBase";
import type { GenerationContext } from "@utils/generationContext";
import { tryGetCurrentGenerationContext } from "@utils/runtimeManager";


function truncate(text: string, max = 3500) {
  if (text.length <= max) return text;
  return text.slice(0, max) + "\n\n…(输出过长，已截断)";
}

type ExecResult = {
  stdout: string;
  stderr: string;
};

function abortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  if (typeof reason === "string") return new Error(reason);
  return new Error("Command aborted");
}

function parseCommand(command: string): { file: string; args: string[] } | null {
  // Simple shell-like parsing: split by spaces, respecting quoted strings
  const tokens: string[] = [];
  let current = "";
  let inQuotes = false;
  let quoteChar = "";
  
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    
    if ((char === '"' || char === "'") && !inQuotes) {
      inQuotes = true;
      quoteChar = char;
    } else if (char === quoteChar && inQuotes) {
      inQuotes = false;
      quoteChar = "";
    } else if (char === " " && !inQuotes) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += char;
    }
  }
  if (current) tokens.push(current);
  
  if (tokens.length === 0) return null;
  return { file: tokens[0], args: tokens.slice(1) };
}

function runOwnedExec(command: string, lifecycle: GenerationContext): Promise<ExecResult> {
  const parsed = parseCommand(command);
  if (!parsed) {
    return Promise.reject(new Error("Empty command"));
  }
  const { file, args } = parsed;

  return lifecycle.runTask(
    async (signal) =>
      await new Promise<ExecResult>((resolve, reject) => {
        let settled = false;

        const finish = (callback: () => void): void => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          callback();
        };

        const child = lifecycle.trackChildProcess(execFile(file, args, { timeout: 30 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
          if (error) {
            finish(() => reject(error));
            return;
          }
          finish(() => resolve({ stdout, stderr }));
        }), {
          label: "exec:command",
        });

        const onAbort = (): void => {
          if (!child.killed && child.exitCode === null) {
            child.kill();
          }
          finish(() => reject(abortError(signal.reason)));
        };

        signal.addEventListener("abort", onAbort, { once: true });
        child.once("error", (error) => finish(() => reject(error)));

        if (signal.aborted) {
          onAbort();
        }
      }),
    { label: "exec:command" }
  );
}

async function handleExec(params: { msg: any; command: string; lifecycle: GenerationContext }) {
  const { msg, command, lifecycle } = params;

  const start = Date.now();

  await msg.edit({
    text:
      `✅ 已开始执行命令…\n` +
      `命令：\`${command}\`\n` +
      `状态：运行中 0s`,
    parseMode: "markdown",
  });

  let stopped = false;

  const timer = lifecycle.setInterval(() => {
    if (stopped) return;
    const cost = ((Date.now() - start) / 1000).toFixed(0);
    void msg.edit({
      text:
        `✅ 已开始执行命令…\n` +
        `命令：\`${command}\`\n` +
        `状态：运行中 ${cost}s`,
      parseMode: "markdown",
    }).catch(() => undefined);
  }, 2000, { label: "exec:status-interval" });

  try {
    const { stdout, stderr } = await runOwnedExec(command, lifecycle);
    stopped = true;
    clearInterval(timer);

    const costMs = Date.now() - start;

    let text =
      `✅ 执行完成（${(costMs / 1000).toFixed(2)}s）\n` +
      `命令：\`${command}\`\n\n` +
      `输出：\n${stdout || "(无输出)"}`;

    if (stderr) {
      text += `\n\n错误：\n${stderr}`;
    }

    await msg.edit({
      text: truncate(text),
      parseMode: "markdown",
    });
  } catch (error) {
    stopped = true;
    clearInterval(timer);

    const costMs = Date.now() - start;

    await msg.edit({
      text: truncate(
        `❌ 执行失败（${(costMs / 1000).toFixed(2)}s）\n` +
          `命令：\`${command}\`\n\n` +
          `错误：${String(error)}`
      ),
      parseMode: "markdown",
    });
  }
}

class ExecPlugin extends Plugin {
  private lifecycle: GenerationContext | null = null;

  setup(context: PluginRuntimeContext): void {
    this.lifecycle = context.lifecycle;
  }

  cleanup(): void {
    this.lifecycle = null;
  }

  // Resolve the lifecycle for the current command invocation. Prefers the
  // setup()-injected context but falls back to the live runtime context.
  // This guards against a race where setup() failed for an earlier plugin
  // in the load order, leaving this plugin's cmdHandlers registered but
  // its `lifecycle` field still null. Since cmdHandlers only fire from the
  // currently-installed root message handler, the active runtime context
  // is always the correct one to use.
  private resolveLifecycle(): GenerationContext {
    if (this.lifecycle && !this.lifecycle.signal.aborted) {
      return this.lifecycle;
    }
    const fallback = tryGetCurrentGenerationContext();
    if (fallback && !fallback.signal.aborted) {
      this.lifecycle = fallback;
      return fallback;
    }
    throw new Error("Exec plugin lifecycle is not initialized");
  }

  description: string = `运行命令（仅主人本人，sudo/代触发一律拒绝；命令以服务进程权限执行）`;
  cmdHandlers: Record<string, (msg: any) => Promise<void>> = {
    exec: async (msg: any, trigger?: any) => {
      // sudo/kitt/sure 代触发时 trigger 为原始消息：拒绝，避免 sudo 名单=服务器任意命令
      if (trigger) {
        await msg.edit({ text: "⛔ exec 仅主人本人可直接使用，sudo/代触发已拒绝。" }).catch(() => undefined);
        return;
      }
      const command = (msg.text || "").replace(/^\S+\s*/, "").trim();
      if (!command) {
        await msg.edit({ text: "用法：.exec <命令>（以服务进程权限执行，仅主人可用）" }).catch(() => undefined);
        return;
      }
      if (command.length > 4000) {
        await msg.edit({ text: "⛔ 命令过长（上限 4000 字符）" }).catch(() => undefined);
        return;
      }
      const lifecycle = this.resolveLifecycle();
      await handleExec({ msg, command, lifecycle });
    },
  };
}

export default new ExecPlugin();
