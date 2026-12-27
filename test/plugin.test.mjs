import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { afterEach, beforeEach, test } from "node:test"
import * as v1 from "../opencode.mjs"
import { buildUsage, formatLeft, limitedToAuto, planFields, readUsage, resetCaches, userIdFromParent } from "../src/account.mjs"
import { apiKeySignIn, authorizeUrl, browserSignIn, OOB_REDIRECT, pasteCodeSignIn, pkcePair, tokenFailure } from "../src/auth.mjs"
import { buildCatalog, configModel, DEFAULT_MODELS, effortsFor, outputFor } from "../src/catalog.mjs"
import { redact } from "../src/http.mjs"
import { PROVIDER_ID } from "../src/manifest.mjs"
import { runDoctor } from "../bin/fireworks-bridge-doctor.mjs"

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")).data
const coding = fixture("coding")
const all = fixture("all")
const model = (id) => `accounts/fireworks/models/${id}`
const router = (id) => `accounts/fireworks/routers/${id}`
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const PLAN = { tier: "PRO", state: "ACTIVE", allowModelChoice: true, currentPeriodEndTime: "2027-01-01T00:00:00Z" }
const USAGE = {
  monthly: { usedPercent: 2, startTime: "2026-12-22T00:00:00Z", endTime: "2026-12-30T00:00:00Z" },
  rollingWindow: { usedPercent: 40, startTime: "2026-12-22T12:00:00Z", endTime: "2026-12-22T17:00:00Z" },
}

const realFetch = globalThis.fetch
let calls
// 模拟 Fireworks；本机回环请求走真实 fetch，用来测登录回调。
function mock(routes = {}) {
  calls = []
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.startsWith("http://127.0.0.1")) return realFetch(input, init)
    calls.push({ url, init })
    const table = {
      "/verifyApiKey": () => new Response("", { headers: { "x-fireworks-account-id": "acct", "x-fireworks-developer-email": "a@example.com" } }),
      "/nexusPlans": () => json({ nexusPlans: [PLAN] }),
      "/nexusPlanUsage": () => json(USAGE),
      "/nexusUltrafastStatus": () => json({}, 404),
      "/users?": () => json({ users: [{ email: "a@example.com", name: "accounts/acct/users/me" }] }),
      "/v1/serverless/models?use_cases": () => json({ data: coding }),
      "/v1/serverless/models?": () => json({ data: all }),
      "/v1/accounts/acct": () => json({ suspendState: "UNSUSPENDED" }),
      ...routes,
    }
    const hit = Object.keys(table).sort((a, b) => b.length - a.length).find((k) => (k === "/v1/accounts/acct" ? url.endsWith(k) : url.includes(k)))
    if (!hit) throw new Error(`unexpected request ${url}`)
    return table[hit](url, init)
  }
}
beforeEach(() => { resetCaches(); mock() })
afterEach(() => { globalThis.fetch = realFetch })
const plugin = (options, input = {}) => v1.FireworksBridgePlugin(input, options)
const auth = { type: "api", key: "fw_test", metadata: {} }

// ---- 模型目录 ----

test("默认目录：Auto 在前，只含编程模型，不含 Spot / 美国区 / 向量模型", () => {
  const models = buildCatalog(coding, all)
  const ids = Object.keys(models)
  assert.equal(ids[0], "auto")
  for (const id of ids) assert.doesNotMatch(id, /spot|-us\b|embedding|reranker|gpt-oss|firerouter/)
  assert.equal(models[router("deepseek-v4p1-flash-1214-ultrafast")].tag, "Ultra-fast")
  assert.match(models[router("deepseek-v4p1-flash-1214-flex")].name, /Flex$/)
  assert.ok(models[router("glm-5p3-fast")] && models[model("minimax-m4")])
})

test("Priority 并入标准模型；价格、上限、推理档位正确", () => {
  const m = buildCatalog(coding, all)[model("deepseek-v4p1-flash-1214")]
  assert.deepEqual(m.serviceTiers, ["priority"])
  assert.deepEqual(m.cost, { input: 0.15, output: 0.6, cache: { read: 0.003, write: 0 } })
  assert.equal(m.output, 384_000)
  assert.deepEqual(m.efforts, ["low", "medium", "high", "max"])
  assert.deepEqual(effortsFor(model("kimi-k3")), ["low", "medium", "high"])
  assert.equal(outputFor(model("minimax-m3")), 512_000)
  assert.equal(outputFor(model("minimax-m3p1-flash")), 131_072)
})

test("目录选项：Flex、美国区、全部模型", () => {
  const ids = (o) => Object.keys(buildCatalog(coding, all, o))
  assert.ok(!ids({ show_flex: false }).some((id) => id.endsWith("-flex")))
  assert.ok(ids({ show_us: true }).some((id) => id.endsWith("-1214-us")))
  const every = ids({ all_models: true })
  assert.ok(every.includes(model("gpt-oss-120b")) && every.includes(model("qwen4-max")))
  assert.ok(!every.some((id) => /embedding|reranker|spot/.test(id)))
  assert.throws(() => buildCatalog([], []), /没有返回可用模型/)
})

test("没有自己 id 的 Flex 线路不会冒充标准模型", () => {
  const row = { id: "m", serverless_mode: "flex", use_cases: ["coding"] }
  assert.throws(() => buildCatalog([row], []))
})

test("config 模型用 models.dev 价格字段", () => {
  const c = configModel(DEFAULT_MODELS[1])
  assert.deepEqual(c.cost, { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: 0 })
  assert.deepEqual(c.also, ["@ai-sdk/anthropic", "@ai-sdk/openai"])
})

// ---- 套餐与用量 ----

test("Pro / Team 没有 allowModelChoice 时只给 Auto", () => {
  assert.equal(limitedToAuto([{ tier: "PRO", state: "ACTIVE" }]), true)
  assert.equal(limitedToAuto([{ tier: "TEAMS", state: "ACTIVE" }]), true)
  assert.equal(limitedToAuto([{ ...PLAN, state: "PENDING_PAYMENT" }]), true)
  assert.equal(limitedToAuto([PLAN]), false)
  assert.equal(limitedToAuto([{ tier: "ENTERPRISE", state: "ACTIVE" }]), false)
  assert.equal(limitedToAuto([]), false)
})

test("套餐字段：续费、取消、待付款", () => {
  assert.deepEqual(planFields([PLAN]), { plan: "Pro", until: "2027-01-01T00:00:00Z", renew: "auto" })
  assert.equal(planFields([{ ...PLAN, state: "CANCELING" }]).renew, "off")
  assert.deepEqual(planFields([{ ...PLAN, state: "PENDING_PAYMENT" }]), { plan: "Pro" })
})

test("用量窗口：额度、会话、Ultra-fast（校正时钟）、登录到期", () => {
  const now = Date.parse("2026-12-22T15:15:00Z")
  const out = buildUsage({
    plans: [PLAN], usage: USAGE, now, expiresAt: "2026-12-23T15:15:00Z",
    ultra: { featureAvailable: true, readTime: "2026-12-22T15:10:00Z", activeWindow: { endTime: "2026-12-22T17:10:00Z" } },
  })
  assert.deepEqual(out.windows.map((w) => w.name), ["本期额度", "5 小时窗口", "Ultra-fast 加速", "登录即将到期"])
  assert.equal(out.windows[0].span, 8 * 86400)
  assert.equal(out.windows[1].span, 5 * 3600)
  assert.equal(out.windows[2].display, "进行中 · 剩 2 小时")
  assert.equal(out.windows[3].display, "剩 1 天，到期后需重新登录")
  assert.equal(formatLeft(45 * 60_000), "45 分钟")
})

test("按量付费账号：不报错，显示余额状态", async () => {
  mock({ "/nexusPlans": () => json({ nexusPlans: [] }), "/nexusPlanUsage": () => json({}, 404), "/v1/accounts/acct": () => json({ suspendState: "CREDIT_DEPLETED" }) })
  const out = await readUsage("fw_payg")
  assert.equal(out.error, undefined)
  assert.equal(out.plan, "按量付费")
  assert.deepEqual(out.windows, [{ name: "余额", display: "已用完，请充值", aside: true }])
})

test("订阅账号用量 403 保留登录和套餐；401 才算退出", async () => {
  mock({ "/nexusPlanUsage": () => json({ message: "no" }, 403) })
  const kept = await readUsage("fw_403")
  assert.equal(kept.signIn, "kept")
  assert.equal(kept.plan, "Pro")
  assert.match(kept.error, /403/)
  mock({ "/nexusPlanUsage": () => json({}, 401) })
  await assert.rejects(readUsage("fw_401"), { signIn: "expired" })
})

test("userId 解析", () => {
  assert.equal(userIdFromParent("accounts/a/users/b"), "b")
  assert.equal(userIdFromParent("accounts/a/users/"), "")
})

// ---- 登录 ----

test("PKCE 与授权链接", () => {
  const { verifier, challenge, state } = pkcePair()
  assert.equal(challenge, createHash("sha256").update(verifier).digest("base64url"))
  const url = new URL(authorizeUrl({ redirectUri: "http://127.0.0.1:5000/callback", challenge, state, host: "h" }))
  assert.equal(url.origin + url.pathname, "https://app.fireworks.ai/nexus/cli/authorize")
  assert.equal(url.searchParams.get("code_challenge_method"), "S256")
})

const TOKEN = { api_key: "fw_minted", key_id: "k1", parent: "accounts/acct/users/me", expire_time: "2026-12-30T00:00:00Z" }

test("浏览器登录全流程：错误 state 被拒且不影响登录，正确回调换到 key", async () => {
  mock({ "/api/v2/nexus/cli/token": (_u, init) => {
    const body = JSON.parse(init.body)
    assert.equal(body.code, "good")
    assert.ok(body.code_verifier && body.redirect_uri.startsWith("http://127.0.0.1:"))
    return json(TOKEN)
  } })
  const flow = await browserSignIn()
  const q = new URL(flow.url).searchParams
  const back = q.get("redirect_uri")
  assert.equal((await realFetch(`${back}?code=evil&state=wrong`)).status, 403)
  const pending = flow.callback()
  const page = await realFetch(`${back}?code=good&state=${q.get("state")}`)
  assert.equal(page.status, 200)
  assert.doesNotMatch(await page.text(), /fw_minted/)
  const result = await pending
  assert.equal(result.type, "success")
  assert.equal(result.key, "fw_minted")
  assert.equal(result.accountId, "a@example.com")
  assert.equal(result.metadata.userId, "me")
  assert.equal(result.metadata.expiresAt, TOKEN.expire_time)
  assert.ok(!JSON.stringify(result.metadata).includes("fw_minted"))
})

test("浏览器登录：拒绝授权、取消、超时都会正常结束", async () => {
  const denied = await browserSignIn()
  const q = new URL(denied.url).searchParams
  await realFetch(`${q.get("redirect_uri")}?error=access_denied&state=${q.get("state")}`)
  assert.match((await denied.callback()).error, /拒绝/)
  const ctl = new AbortController()
  const canceled = await browserSignIn({}, { signal: ctl.signal })
  ctl.abort()
  assert.match((await canceled.callback()).error, /取消/)
  const slow = await browserSignIn({}, { timeoutMs: 20 })
  const keep = setTimeout(() => {}, 1000)
  assert.match((await slow.callback()).error, /超时/)
  clearTimeout(keep)
})

test("粘贴授权码登录", async () => {
  let sent
  mock({ "/api/v2/nexus/cli/token": (_u, init) => { sent = JSON.parse(init.body); return json(TOKEN) } })
  const flow = await pasteCodeSignIn()
  assert.equal(new URL(flow.url).searchParams.get("redirect_uri"), OOB_REDIRECT)
  assert.equal(flow.method, "code")
  assert.equal((await flow.callback("  ")).type, "failed")
  assert.equal((await flow.callback(" abc ")).type, "success")
  assert.equal(sent.code, "abc")
  assert.equal(sent.redirect_uri, OOB_REDIRECT)
})

test("API Key 登录：格式校验、被拒、成功", async () => {
  assert.match((await apiKeySignIn({ apiKey: "sk-1" })).error, /fw_/)
  assert.equal(calls.length, 0)
  assert.equal((await apiKeySignIn({ apiKey: " fw_ok " })).key, "fw_ok")
  mock({ "/verifyApiKey": () => json({}, 403) })
  assert.match((await apiKeySignIn({ apiKey: "fw_bad" })).error, /不接受/)
})

test("登录错误提示可操作，且不泄露 key", () => {
  assert.match(tokenFailure(400, { error: "invalid_grant" }), /SSO/)
  assert.match(tokenFailure(403, { error: "key_limit_reached" }), /上限/)
  assert.match(tokenFailure(503, null), /暂时不可用/)
  assert.equal(redact("bad key fw_abc123 x"), "bad key fw_*** x")
})

// ---- 插件外壳 ----

test("只导出插件函数；2.x 入口形状正确", async () => {
  assert.deepEqual(Object.keys(v1), ["FireworksBridgePlugin"])
  const v2 = (await import("../opencode2.mjs")).default
  assert.equal(v2.id, "fireworks-bridge")
  assert.equal(typeof v2.setup, "function")
})

test("models() 返回以 id 为键的对象；失败时回退并标记；401 上抛", async () => {
  const hooks = await plugin()
  const cfg = {}
  await hooks.config(cfg)
  const provider = { models: cfg.provider[PROVIDER_ID].models }
  assert.equal(await hooks.provider.models(provider, {}), provider.models)
  const live = await hooks.provider.models(provider, { auth })
  for (const [id, m] of Object.entries(live)) assert.equal(m.id, id)
  assert.ok(Object.keys(live).length > 15)
  mock({ "/v1/serverless/models?use_cases": () => json({}, 500) })
  const back = await hooks.provider.models(provider, { auth })
  assert.equal(back[Symbol.for("magpie.fellBack")], true)
  mock({ "/nexusPlans": () => json({}, 401) })
  await assert.rejects(hooks.provider.models(provider, { auth }), { signIn: "expired" })
})

test("套餐不允许选模型时只返回 Auto", async () => {
  mock({ "/nexusPlans": () => json({ nexusPlans: [{ tier: "PRO", state: "ACTIVE" }] }) })
  const hooks = await plugin()
  assert.deepEqual(Object.keys(await hooks.provider.models({ models: {} }, { auth })), ["auto"])
})

test("插件选项来自 Magpie 或插件参数", async () => {
  const ids = async (hooks) => Object.keys(await hooks.provider.models({ models: {} }, { auth }))
  const viaMagpie = await plugin({}, { magpie: { option: (_p, key) => (key === "all_models" ? true : undefined) } })
  assert.ok((await ids(viaMagpie)).includes(model("gpt-oss-120b")))
  assert.ok(!(await ids(await plugin({ show_flex: false }))).some((id) => id.endsWith("-flex")))
})

test("请求带上当前 key、保留其它请求头，且只发往 Fireworks", async () => {
  let key = "fw_one"
  const hooks = await plugin()
  const opts = await hooks.auth.loader(async () => (key ? { type: "api", key } : undefined))
  mock({ "/inference/v1/": () => json({ ok: true }) })
  key = "fw_two"
  await opts.fetch(`${opts.baseURL}/messages`, { method: "POST", headers: { "x-anthropic-api-key": "mine", "x-api-key": "old" } })
  const sent = calls[0].init.headers
  assert.equal(sent.get("authorization"), "Bearer fw_two")
  assert.equal(sent.get("x-api-key"), "fw_two")
  assert.equal(sent.get("x-anthropic-api-key"), "mine")
  assert.equal((await opts.fetch("https://api.fireworks.ai.evil.test/x")).status, 400)
  assert.equal(calls.length, 1)
  key = ""
  assert.equal((await opts.fetch(`${opts.baseURL}/messages`)).status, 401)
})

test("用量卡片带账单按钮", async () => {
  const hooks = await plugin({}, { magpie: { cardActions: true } })
  const out = await hooks.auth.usage(async () => auth)
  assert.deepEqual(out.actions.map((a) => a.id), ["billing", "api-keys"])
  assert.match((await hooks.auth.action(null, null, { id: "billing" })).url, /billing/)
})

test("体检：未登录要报出来，正常则通过", async () => {
  const run = (quota) => runDoctor({
    log() {},
    fetchImpl: async (url) => String(url).endsWith("/v1/models") ? json({ data: [{ id: `${PROVIDER_ID}/auto` }] })
      : String(url).endsWith("/quotas") ? json({ data: quota }) : json({}, 401),
  })
  assert.equal((await run([])).ok, false)
  assert.equal((await run([{ provider: PROVIDER_ID, windows: [{ name: "本期额度", used: 3 }] }])).ok, true)
})

test("地区拦截的 403 网页不当成 Key 失效，也不当成没有套餐", async () => {
  const wall = () => new Response("<!doctype html><title>403</title>403 Forbidden", { status: 403, headers: { "content-type": "text/html; charset=UTF-8" } })
  const hooks = await plugin()
  const card = () => hooks.auth.usage(async () => ({ type: "api", key: "fw_wall", metadata: { plan: "Pro" } }))
  resetCaches()
  mock({ "/verifyApiKey": wall })
  assert.match((await apiKeySignIn({ apiKey: "fw_wall" })).error, /地区/)
  const blocked = await card()
  assert.equal(blocked.signIn, "kept")
  assert.match(blocked.error, /地区/)
  const models = await hooks.provider.models({ models: { auto: {} } }, { auth: { type: "api", key: "fw_wall" } })
  assert.deepEqual(Object.keys(models), ["auto"])

  resetCaches()
  mock({ "/nexusPlans": wall, "/nexusPlanUsage": wall })
  const partial = await card()
  assert.equal(partial.plan, "Pro")
  assert.match(partial.error, /地区/)

  mock({ "/inference/v1/": wall })
  const opts = await hooks.auth.loader(async () => ({ type: "api", key: "fw_wall" }))
  const reply = await opts.fetch(`${opts.baseURL}/chat/completions`, { method: "POST" })
  assert.equal(reply.status, 403)
  assert.match((await reply.json()).error.message, /地区/)

  const lines = []
  const { ok } = await runDoctor({ log: (line) => lines.push(line), fetchImpl: async (url) => (String(url).endsWith("/verifyApiKey") ? wall() : json({ data: [] })) })
  assert.equal(ok, false)
  assert.match(lines.join("\n"), /❌ api\.fireworks\.ai 拒绝了当前网络/)
})
