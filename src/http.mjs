import { createHash } from "node:crypto"

export const REQUEST_TIMEOUT = 12_000

export function expired(message) {
  return Object.assign(new Error(message || "Fireworks 不再接受这个登录，请重新登录。"), { signIn: "expired", status: 401 })
}

export function httpError(message, status) {
  return Object.assign(new Error(message), { status })
}

// Fireworks 会在网关处拦下部分地区的网络：返回 403 网页，而不是接口的 JSON。这与 Key 是否有效无关。
export const BLOCKED = "Fireworks 拒绝了当前网络的访问（HTTP 403），可能是所在地区不受支持。这与登录和 Key 无关，不用重新登录。"

export function blockedByRegion(res) {
  return res.status === 403 && /^text\/html\b/i.test(res.headers.get("content-type") ?? "")
}

export function blockedError() {
  return Object.assign(httpError(BLOCKED, 403), { blocked: true })
}

export function fingerprint(key) {
  return createHash("sha256").update(String(key)).digest("hex")
}

export function deadline(signal, ms = REQUEST_TIMEOUT) {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

// 报错会显示在界面和日志里，任何像 key 的内容都先抹掉。
export function redact(text) {
  return String(text ?? "").replace(/\bfw_[^\s"',}]+/g, "fw_***").slice(0, 400)
}

export function errorText(body) {
  if (!body) return ""
  if (typeof body === "string") return /^\s*</.test(body) ? "" : redact(body)
  const value = body.error?.message ?? body.message ?? body.error_description ?? body.detail ?? body.error
  return typeof value === "string" ? redact(value) : ""
}

export async function readBody(res) {
  const text = await res.text().catch(() => "")
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

export function networkError(e, what = "Fireworks") {
  if (e?.name === "TimeoutError") return new Error(`${what} 响应超时，请稍后再试`)
  if (e?.name === "AbortError") return new Error("请求已取消")
  return new Error(`连不上 ${what}（${redact(e?.cause?.code || e?.message || "网络错误")}）`)
}

export async function getJson(url, key, { signal, timeoutMs = REQUEST_TIMEOUT } = {}) {
  let res
  try {
    res = await globalThis.fetch(url, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: deadline(signal, timeoutMs),
    })
  } catch (e) {
    throw networkError(e)
  }
  const body = await readBody(res)
  if (res.ok) return body
  if (blockedByRegion(res)) throw blockedError()
  // 只有 401 代表 key 失效；403 是「这次请求不允许」（没套餐、无权限），不能当成退出登录。
  if (res.status === 401) throw expired()
  const detail = errorText(body)
  throw httpError(`Fireworks 返回 ${res.status}${detail ? `：${detail}` : ""}`, res.status)
}
