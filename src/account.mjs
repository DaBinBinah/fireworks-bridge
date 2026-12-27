// 账号、套餐与用量。接口与判定规则来自 Fireworks 官方 CLI（fw-ai/fireconnect）。
import { API } from "./manifest.mjs"
import { blockedByRegion, blockedError, deadline, expired, fingerprint, getJson, httpError, networkError } from "./http.mjs"

const IDENTITY_TTL = 10 * 60_000
const EXPIRY_NOTICE = 48 * 3600_000
const PLAN_NAMES = { PRO: "Pro", TEAM: "Team", TEAMS: "Team", ENTERPRISE: "Enterprise", PASS: "Pass" }
export const PAY_AS_YOU_GO = "按量付费"

const identities = new Map()
const planCache = new Map()

const inForce = (plan) => plan?.state === "ACTIVE" || plan?.state === "CANCELING"
const account = (id) => `${API}/v1/accounts/${encodeURIComponent(id)}`

export function userIdFromParent(value) {
  return /^accounts\/[^/]+\/users\/([^/]+)$/.exec(String(value ?? "").trim())?.[1] ?? ""
}

async function lookupUserId(key, accountId, email, signal) {
  // 邮箱要放进过滤表达式，含引号/反斜杠的直接放弃，避免拼坏表达式。
  if (!email || /["\\]/.test(email)) return ""
  const query = new URLSearchParams({ filter: `email="${email}"`, pageSize: "2" })
  try {
    const body = await getJson(`${account(accountId)}/users?${query}`, key, { signal, timeoutMs: 10_000 })
    const found = (body?.users ?? []).find((u) => String(u?.email ?? "").toLowerCase() === email.toLowerCase())
    return userIdFromParent(found?.name)
  } catch {
    return ""
  }
}

export async function identityOf(key, { metadata = {}, signal } = {}) {
  const fp = fingerprint(key)
  const hit = identities.get(fp)
  if (hit && Date.now() - hit.at < IDENTITY_TTL) return hit

  let res
  try {
    res = await globalThis.fetch(`${API}/verifyApiKey`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: deadline(signal, 10_000),
    })
  } catch (e) {
    throw networkError(e)
  }
  if (blockedByRegion(res)) throw blockedError()
  if (res.status === 401 || res.status === 403) throw expired("Fireworks 不接受这个 API Key，请检查或重新登录。")
  if (!res.ok) throw httpError(`校验 API Key 失败（HTTP ${res.status}）`, res.status)

  const accountId = String(res.headers.get("x-fireworks-account-id") ?? "").trim().replace(/^accounts\//, "")
  const email = String(res.headers.get("x-fireworks-developer-email") ?? "").trim()
  if (!accountId) throw new Error("Fireworks 没有返回这个 Key 对应的账号")

  const sameAccount = !metadata.accountId || metadata.accountId === accountId
  const saved = sameAccount ? metadata.userId || userIdFromParent(metadata.parent) : ""
  const userId = saved || (await lookupUserId(key, accountId, email, signal))
  const identity = { accountId, email, userId, at: Date.now() }
  // 没查到用户时不缓存，下次再试，否则用量要空 10 分钟。
  if (userId) identities.set(fp, identity)
  return identity
}

export function planInForce(plans = []) {
  return plans.find(inForce) ?? plans.find((p) => p?.state !== "ENDED") ?? plans[0] ?? null
}

// Pro / Team 默认只能用 Auto，除非套餐带 allowModelChoice。
export function limitedToAuto(plans = []) {
  const plan = plans.find((p) => p?.state !== "ENDED") ?? plans[0]
  if (!plan || (inForce(plan) && plan.allowModelChoice === true)) return false
  return ["PRO", "TEAMS", "TEAM"].includes(String(plan.tier ?? "").toUpperCase())
}

export function planFields(plans = []) {
  const plan = planInForce(plans)
  if (!plan) return {}
  const tier = String(plan.tier ?? "").toUpperCase()
  const out = {}
  if (tier) out.plan = PLAN_NAMES[tier] ?? tier.charAt(0) + tier.slice(1).toLowerCase()
  if (!inForce(plan) && plan.state !== "ENDED") return out
  const until = plan.state === "ENDED"
    ? plan.endTime || plan.currentPeriodEndTime || plan.passEndTime
    : plan.currentPeriodEndTime || plan.passEndTime || plan.endTime
  if (until) out.until = until
  out.renew = plan.state === "ACTIVE" ? "auto" : "off"
  return out
}

export async function plansOf(key, accountId, { signal } = {}) {
  const fp = fingerprint(key)
  let plans
  try {
    const body = await getJson(`${account(accountId)}/nexusPlans`, key, { signal, timeoutMs: 10_000 })
    plans = Array.isArray(body?.nexusPlans) ? body.nexusPlans : []
  } catch (e) {
    // 403/404 是明确答复「这个账号没有 Nexus 套餐」，与官方 CLI 一致按无套餐处理。
    if (e?.blocked || (e?.status !== 403 && e?.status !== 404)) throw e
    plans = []
  }
  planCache.set(fp, plans)
  return plans
}

export const cachedPlans = (key) => planCache.get(fingerprint(key)) ?? []

export function formatLeft(ms) {
  const mins = Math.max(0, Math.round(ms / 60_000))
  const [d, h, m] = [Math.floor(mins / 1440), Math.floor((mins % 1440) / 60), mins % 60]
  if (d) return h ? `${d} 天 ${h} 小时` : `${d} 天`
  if (h) return m ? `${h} 小时 ${m} 分` : `${h} 小时`
  return `${m} 分钟`
}

function limitWindow(name, raw, fallbackSpan) {
  if (!raw || !Number.isFinite(raw.usedPercent)) return null
  const span = Math.round((Date.parse(raw.endTime) - Date.parse(raw.startTime)) / 1000)
  return {
    name,
    used: raw.usedPercent,
    ...(raw.endTime ? { resetsAt: raw.endTime } : {}),
    ...(span > 0 ? { span } : fallbackSpan ? { span: fallbackSpan } : {}),
  }
}

// 官方接口只给状态、不给金额，所以这里只显示「可用 / 已用完」。
function walletWindow(wallet) {
  if (!wallet?.suspendState || wallet.organization) return null
  const display = { UNSUSPENDED: "可用", CREDIT_DEPLETED: "已用完，请充值" }[wallet.suspendState] ?? "账号已暂停"
  return { name: "余额", display, aside: true }
}

export function buildUsage({ plans = [], usage, ultra, wallet, expiresAt, now = Date.now() }) {
  const subscribed = plans.some((p) => p?.state !== "ENDED") || !!usage?.monthly
  const windows = [
    limitWindow("本期额度", usage?.monthly),
    limitWindow("5 小时窗口", usage?.rollingWindow, 18_000),
  ].filter(Boolean)

  const ultraEnd = ultra?.featureAvailable === true ? Date.parse(ultra.activeWindow?.endTime) : NaN
  if (Number.isFinite(ultraEnd)) {
    // 服务器与本机时钟可能不一致，用 readTime 校正。
    const readTime = Date.parse(ultra.readTime)
    const end = ultraEnd + (Number.isFinite(readTime) ? now - readTime : 0)
    if (end > now) {
      windows.push({ name: "Ultra-fast 加速", display: `进行中 · 剩 ${formatLeft(end - now)}`, resetsAt: new Date(end).toISOString(), aside: true })
    }
  }

  const overage = usage?.overageStatus === "OVERAGE_STATUS_ACTIVE"
  const money = !subscribed || overage ? walletWindow(wallet) : null
  if (money) windows.push(money)

  const keyEnd = Date.parse(expiresAt)
  if (Number.isFinite(keyEnd) && keyEnd > now && keyEnd - now < EXPIRY_NOTICE) {
    windows.push({ name: "登录即将到期", display: `剩 ${formatLeft(keyEnd - now)}，到期后需重新登录`, aside: true })
  }
  const fields = planFields(plans)
  return { windows, ...fields, ...(subscribed || fields.plan ? {} : { plan: PAY_AS_YOU_GO }) }
}

export async function readUsage(key, metadata = {}, { signal } = {}) {
  const { accountId, userId, email } = await identityOf(key, { metadata, signal })
  const root = account(accountId)
  const noUser = httpError("Fireworks 没有返回这个 Key 对应的用户，暂时读不到套餐用量", 0)
  const [plansR, usageR, ultraR, walletR] = await Promise.allSettled([
    plansOf(key, accountId, { signal }),
    userId ? getJson(`${root}/users/${encodeURIComponent(userId)}/nexusPlanUsage`, key, { signal }) : Promise.reject(noUser),
    getJson(`${root}/nexusUltrafastStatus`, key, { signal, timeoutMs: 8_000 }),
    getJson(root, key, { signal, timeoutMs: 8_000 }),
  ])
  for (const r of [plansR, usageR]) if (r.reason?.signIn === "expired") throw r.reason

  const plans = plansR.value ?? cachedPlans(key)
  const usage = usageR.value
  const out = buildUsage({ plans, usage, ultra: ultraR.value, wallet: walletR.value, expiresAt: metadata.expiresAt })
  if (email) out.user = email
  // 明确没有套餐时，读不到套餐用量是正常的（按量付费账号），不算错误。
  const noPlan = plansR.status === "fulfilled" && plans.every((p) => p?.state === "ENDED")
  if (usageR.status === "rejected" && !noPlan) {
    if (!planFields(plans).plan) {
      delete out.plan
      if (metadata.plan) out.plan = metadata.plan
    }
    return { ...out, error: usageR.reason.message, signIn: "kept" }
  }
  return out
}

export function resetCaches() {
  identities.clear()
  planCache.clear()
}
