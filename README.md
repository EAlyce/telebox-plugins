# TeleBox Plugins

个人维护的 TeleBox 插件集合，共 128 个插件，与核心仓库
[EAlyce/telebox](https://github.com/EAlyce/telebox) 配套。

## 安装方式

把需要的插件 `.ts` 文件拷贝到 telebox 的 `plugins/` 目录，然后在 Telegram
里发送 `.reload` 热重载（或重启 telebox）：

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

## 插件清单（128）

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

## 安全说明

本仓库不含任何密钥、token、session 与运行时数据；`assets/`、日志、缓存、
备份文件已被 `.gitignore` 排除。
