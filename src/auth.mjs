// 登录：浏览器授权（PKCE + 本机回调）、粘贴授权码（SSH / 无桌面）、API Key。
// 协议与 Fireworks 官方 Nexus CLI 相同；插件全程接触不到密码或网页 Cookie。
import { createHash, randomBytes } from "node:crypto"
import { createServer } from "node:http"
import { hostname } from "node:os"
import { BILLING_URL, KEYS_URL, PROVIDER_ID, WEB } from "./manifest.mjs"
import { deadline, errorText, networkError, readBody } from "./http.mjs"
import { identityOf, planFields, plansOf } from "./account.mjs"

const SIGN_IN_TIMEOUT = 8 * 60_000 // Magpie 自己约 10 分钟会掐断登录，插件先收尾
export const OOB_REDIRECT = "urn:ietf:wg:oauth:2.0:oob"

const failed = (error) => ({ type: "failed", error })

export function pkcePair() {
  const verifier = randomBytes(32).toString("base64url")
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
    state: randomBytes(16).toString("base64url"),
  }
}

export function authorizeUrl({ redirectUri, challenge, state, host = hostname() || "magpie" }) {
  return `${WEB}/nexus/cli/authorize?${new URLSearchParams({
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    redirect_uri: redirectUri,
    client: "nexus-cli",
    host,
  })}`
}

export function tokenFailure(status, body) {
  const code = typeof body?.error === "string" ? body.error : ""
  const known = {
    invalid_grant: "授权码已过期、已用过或不匹配，请重新登录。企业 SSO 账号请改用 API Key 登录。",
    access_denied: "你在网页上拒绝了授权。",
    key_limit_reached: `账号的 API Key 数量已达上限，先到 ${KEYS_URL} 删掉旧的再登录。`,
    account_suspended: `Fireworks 账号已被暂停，请先到 ${BILLING_URL} 检查账单。`,
    slow_down: "登录太频繁，请等一分钟再试。",
    temporarily_unavailable: "Fireworks 登录服务暂时不可用，请稍后再试。",
    no_account: "没有选择账号，请重新登录并选一个账号。",
  }
  if (known[code]) return known[code]
  if (status === 429) return known.slow_down
  if (status === 503) return known.temporarily_unavailable
  return `Fireworks 拒绝了登录（${errorText(body) || `HTTP ${status}`}）。`
}

export async function signInWithKey(key, extra = {}, { retries = 0, signal } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const { accountId, email, userId } = await identityOf(key, { metadata: extra, signal })
      // 套餐接口慢或出错不应挡住登录，用量卡片之后会再读。
      const plans = await plansOf(key, accountId, { signal }).catch(() => [])
      const { plan } = planFields(plans)
      return {
        type: "success",
        provider: PROVIDER_ID,
        key,
        accountId: email || accountId,
        metadata: { ...extra, accountId, ...(email ? { email } : {}), ...(userId ? { userId } : {}), ...(plan ? { plan } : {}) },
      }
    } catch (e) {
      if (signal?.aborted || attempt >= retries) return failed(e?.message || "Fireworks 不接受这个 Key。")
      // 刚签发的 key 可能要过一会儿才全网生效。
      await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)))
    }
  }
}

export async function exchangeCode(code, verifier, redirectUri, { signal } = {}) {
  let res
  try {
    res = await globalThis.fetch(`${WEB}/api/v2/nexus/cli/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        display_name: PROVIDER_ID,
      }),
      signal: deadline(signal, 20_000),
    })
  } catch (e) {
    return failed(networkError(e, "Fireworks 登录服务").message)
  }
  const body = await readBody(res)
  if (!res.ok) return failed(tokenFailure(res.status, body))
  const key = typeof body?.api_key === "string" ? body.api_key.trim() : ""
  if (!/^fw_[\x21-\x7e]+$/.test(key)) return failed("Fireworks 返回了无法识别的登录结果，请重试。")
  const text = (v) => (typeof v === "string" && v ? v : undefined)
  const extra = { authMethod: "browser", keyId: text(body.key_id), parent: text(body.parent), expiresAt: text(body.expire_time) }
  for (const k of Object.keys(extra)) if (!extra[k]) delete extra[k]
  return signInWithKey(key, extra, { retries: 2, signal })
}

function page(ok, title, detail) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c])
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>html{color-scheme:light dark}body{font:16px/1.6 system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0}main{max-width:28rem;padding:1.5rem;text-align:center}h1{font-size:1.3rem}</style>
<main><h1>${ok ? "✅" : "❌"} ${esc(title)}</h1><p>${esc(detail)}</p></main></html>`
}

export async function browserSignIn(_inputs, { signal, timeoutMs = SIGN_IN_TIMEOUT } = {}) {
  const { verifier, challenge, state } = pkcePair()
  const abort = new AbortController()
  let settle
  const done = new Promise((resolve) => (settle = resolve))
  let redirectUri = ""
  let used = false

  const server = createServer(async (req, res) => {
    const reply = (status, title, detail) => {
      res.writeHead(status, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
        Connection: "close",
      })
      res.end(page(status === 200, title, detail))
    }
    const url = new URL(req.url || "/", "http://127.0.0.1")
    if (url.pathname !== "/callback" || req.method !== "GET") return reply(404, "页面不存在", "请回到 Magpie。")
    if (url.searchParams.get("state") !== state) return reply(403, "这个链接不属于本次登录", "请在 Magpie 里重新开始登录。")
    if (used) return reply(409, "本次登录已处理", "可以关闭这个页面了。")
    used = true
    const error = url.searchParams.get("error")
    const code = (url.searchParams.get("code") || "").trim()
    let result
    if (error || !code) result = failed(tokenFailure(400, { error: error || "没有收到授权码" }))
    else result = await exchangeCode(code, verifier, redirectUri, { signal: abort.signal })
    if (result.type === "success") reply(200, "Fireworks 登录成功", "可以关闭这个页面，回到 Magpie。")
    else reply(400, "登录没有完成", result.error)
    finish(result)
  })

  const finish = (result) => {
    clearTimeout(timer)
    settle(result)
    server.close()
  }
  const cancel = () => {
    abort.abort()
    finish(failed("登录已取消。"))
  }
  const timer = setTimeout(() => {
    abort.abort()
    finish(failed("登录超时，请重试。"))
  }, timeoutMs)
  timer.unref?.()

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", resolve)
    })
  } catch (e) {
    clearTimeout(timer)
    throw new Error(`无法启动本机登录回调（${e?.code || e?.message}），请改用「粘贴授权码」登录。`)
  }
  redirectUri = `http://127.0.0.1:${server.address().port}/callback`
  const watch = (s) => (s?.aborted ? cancel() : s?.addEventListener("abort", cancel, { once: true }))
  watch(signal)

  return {
    url: authorizeUrl({ redirectUri, challenge, state }),
    instructions: "在浏览器里登录 Fireworks 并点击同意，完成后会自动回到这里。",
    method: "auto",
    callback(_code, { signal: callbackSignal } = {}) {
      watch(callbackSignal)
      return done
    },
  }
}

export async function pasteCodeSignIn() {
  const { verifier, challenge, state } = pkcePair()
  return {
    url: authorizeUrl({ redirectUri: OOB_REDIRECT, challenge, state }),
    instructions: "用任意设备的浏览器打开链接并同意授权，把页面显示的授权码粘贴到这里。只粘贴你自己刚刚看到的授权码，不要用别人发来的。",
    method: "code",
    async callback(code, { signal } = {}) {
      const value = String(code ?? "").trim()
      if (!value) return failed("没有填写授权码。")
      return exchangeCode(value, verifier, OOB_REDIRECT, { signal })
    },
  }
}

export function checkKey(value) {
  const key = String(value ?? "").trim()
  if (!key) return "请粘贴 Fireworks API Key。"
  if (!/^fw_[\x21-\x7e]+$/.test(key)) return `Fireworks API Key 以 fw_ 开头，可在 ${KEYS_URL} 创建。`
  return undefined
}

export async function apiKeySignIn(inputs = {}) {
  const key = String(inputs?.apiKey ?? inputs?.key ?? "").trim()
  const problem = checkKey(key)
  return problem ? failed(problem) : signInWithKey(key, { authMethod: "api-key" })
}
