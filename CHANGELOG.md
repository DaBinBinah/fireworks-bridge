# Changelog

## 0.1.4 — 2026-12-27

- 所在地区被 Fireworks 拦截时，会说明是网络原因，不再误报「Key 失效，请重新登录」；体检命令也能查出来 / Region blocks are now reported as such instead of as an invalid key; the doctor command detects them too
- 说明里加入国内网络的安装方法 / README now covers installing from mainland China
- 开发用的 `npm run check` 可以在 Windows 上运行 / `npm run check` now works on Windows

## 0.1.3 — 2026-12-23

- 试用链接注明邀请链接与收费条件，功能无变化 / Trial link now states it is a referral and its billing terms; no functional changes

## 0.1.2 — 2026-12-23

- 介绍里加入 Nexus Pro 7 天免费试用链接，功能无变化 / Added a Nexus Pro 7-day free trial link; no functional changes

## 0.1.1 — 2026-12-23

- 介绍文案写明这是 nexus.fireworks.ai 的反代插件，功能无变化 / Descriptions now say this is a reverse proxy plugin for nexus.fireworks.ai; no functional changes

## 0.1.0 — 2026-12-23

首个版本 / First release

- 三种登录：浏览器授权（PKCE）、粘贴授权码（SSH / 无桌面）、API Key
- 实时模型目录，Chat Completions / Responses / Anthropic Messages 三种协议直连
- 用量卡片：本期额度、5 小时窗口、Ultra-fast 加速、余额状态、登录到期提醒
- 同时支持 Nexus 订阅与按量付费账号
- `fireworks-bridge-doctor` 体检命令

> 已验证：自动化测试、Magpie 真实宿主加载、Fireworks 线上接口对错误凭据的响应。尚未用真实账号验证登录成功后的对话与用量。
> Verified: automated tests, loading in the real Magpie host, live rejection of bad credentials. Chat and usage after a successful sign-in have not been tested with a real account yet.
