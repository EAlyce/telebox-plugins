# TeleBox Plugins

个人维护的 TeleBox 插件集合，共 <!-- PLUGIN_COUNT -->129<!-- /PLUGIN_COUNT --> 个插件，与核心仓库
[EAlyce/telebox](https://github.com/EAlyce/telebox) 配套。

## 安装方式

把需要的插件 `.ts` 文件拷贝到 telebox 的 `plugins/` 目录，然后在 Telegram
里发送 `.reload` 热重载（或重启 telebox）：

一键安装全部插件（在 telebox 目录下运行，远程拉取最新版）：

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/EAlyce/telebox-plugins/main/install-plugins.sh)
```

指定 telebox 目录：

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/EAlyce/telebox-plugins/main/install-plugins.sh) /path/to/telebox
```

手动安装：

```bash
git clone https://github.com/EAlyce/telebox-plugins.git
cp telebox-plugins/plugins/*.ts /path/to/telebox/plugins/
```

只装单个插件就只拷贝那一个文件。插件运行时数据写在 telebox 的
`assets/<插件名>/` 下，不在本仓库。

## 说明

- 插件基于 telebox 的 `@utils/pluginBase` 等核心接口，需与核心仓库版本配套。
- 部分插件需要额外配置（apiKey、环境变量等），见各插件内的帮助文本
  （`.help <插件名>`）或源码注释；密钥只填在自己的运行环境，不要提交回仓库。
- 部分插件依赖原生模块（better-sqlite3 / sharp / canvas），换 Node 大版本
  时需在 telebox 目录重装依赖。

## 插件清单（<!-- PLUGIN_COUNT -->129<!-- /PLUGIN_COUNT -->）

<!-- PLUGIN_LIST -->
- `aban`
- `acron`
- `admin_board`
- `aff`
- `ai`
- `aitc`
- `annualreport`
- `atadmins`
- `atall`
- `audio_to_voice`
- `autochangename`
- `autodel`
- `autodelcmd`
- `autorepeat`
- `banana`
- `bgp`
- `biko`
- `bin`
- `bizhi`
- `botmzt`
- `bs`
- `bulk_delete`
- `calc`
- `checkapi`
- `checkin`
- `clean`
- `clean_member`
- `clear_sticker`
- `codex_image`
- `collectbot`
- `convert`
- `copy_sticker_set`
- `cosplay`
- `crazy4`
- `cy`
- `da`
- `dbdj`
- `dc`
- `deepwiki`
- `dig`
- `diss`
- `dme`
- `duckduckgo`
- `eat`
- `eatgif`
- `encode`
- `epic`
- `exec`
- `fadian`
- `fbi`
- `getstickers`
- `gif`
- `git_PR`
- `goodnight`
- `google`
- `gt`
- `his`
- `hitokoto`
- `httpcat`
- `ids`
- `im`
- `ip`
- `isalive`
- `javdb`
- `jupai`
- `keep_online`
- `keyword`
- `kkp`
- `komari`
- `listusernames`
- `lottery`
- `lu_bs`
- `manage_admin`
- `mode`
- `moyu`
- `music`
- `music_bot`
- `music_hub`
- `netease`
- `news`
- `nezha`
- `nodeseek`
- `ntp`
- `openlist`
- `oxost`
- `pangu`
- `paolu`
- `parsehub`
- `pic_to_sticker`
- `pmcaptcha`
- `portball`
- `premium`
- `qr`
- `quote`
- `rate`
- `restore_pin`
- `rev`
- `save`
- `say`
- `search`
- `sendat`
- `service`
- `shift`
- `soutu`
- `speedlink`
- `speedtest`
- `ssh`
- `sticker`
- `sticker_to_pic`
- `sub`
- `subinfo`
- `sum`
- `sunremove`
- `t`
- `teletype`
- `theme`
- `tmp_admin`
- `trace`
- `tts`
- `uai`
- `warp`
- `weather`
- `whois`
- `xmsl`
- `yinglish`
- `yt-dlp`
- `yvlu`
- `zhijiao`
- `zpr`
<!-- /PLUGIN_LIST -->

## 安全说明

本仓库不含任何密钥、token、session 与运行时数据；`assets/`、日志、缓存、
备份文件已被 `.gitignore` 排除。

## 维护方式

本仓库按以下流程维护（人 + AI 协作）：

1. **发现问题**：在 VPS 上运行 telebox 时出现报错或功能异常，先看日志定位。
2. **改代码**：由 AI 助手（或维护者）修改源码，改前备份，只做确定安全的修复。
3. **自检**：改完跑 `npx tsc --noEmit` 类型检查，重启 telebox 查日志确认
   0 ERROR、插件正常加载。
4. **确认后提交**：自检通过后由维护者确认，才提交推送到本公开仓库。
5. **提交前脱敏**：逐行检查不含密钥、token、session、个人信息、服务器
   IP/域名；缓存与运行时产物（node_modules、assets、logs、temp 等）不入库。
