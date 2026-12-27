import {
  API, BASE_URL, BILLING_URL, CHAT, KEYS_URL, MAX_CONCURRENCY,
  PROVIDER_ICON, PROVIDER_ID, PROVIDER_NAME, PROVIDER_OPTIONS, WEBSITE,
} from "./manifest.mjs"
import { apiKeySignIn, browserSignIn, checkKey, pasteCodeSignIn } from "./auth.mjs"
import { readUsage } from "./account.mjs"
import { BLOCKED, blockedByRegion } from "./http.mjs"
import { configModel, DEFAULT_MODELS, liveModels, runtimeModel } from "./catalog.mjs"

const FELL_BACK = Symbol.for("magpie.fellBack")
const FELL_BACK_WHY = Symbol.for("magpie.fellBackWhy")
const signedIn = (auth) => auth?.type === "api" && !!auth.key

const jsonError = (status, message, headers = {}) =>
  new Response(JSON.stringify({ error: { message, type: "fireworks_bridge_error" } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })

export async function FireworksBridgePlugin({ magpie } = {}, pluginOptions = {}) {
  const readOption = ({ key, default: fallback }) => {
    if (typeof pluginOptions?.[key] === "boolean") return pluginOptions[key]
    try {
      return magpie?.option?.(PROVIDER_ID, key) ?? fallback
    } catch {
      return fallback
    }
  }
  const settings = () => Object.fromEntries(PROVIDER_OPTIONS.map((o) => [o.key, Boolean(readOption(o))]))
  const actions = magpie?.cardActions
    ? [
        { id: "billing", label: "Billing", labels: { zh: "账单", "zh-TW": "帳單" } },
        { id: "api-keys", label: "API keys", labels: { zh: "API 密钥", "zh-TW": "API 金鑰" } },
      ]
    : undefined

  return {
    auth: {
      provider: PROVIDER_ID,
      icon: PROVIDER_ICON,
      keysUrl: KEYS_URL,
      maxConcurrency: MAX_CONCURRENCY,
      options: PROVIDER_OPTIONS,
      methods: [
        { type: "oauth", label: "浏览器登录（推荐）", labels: { en: "Browser sign-in (recommended)" }, authorize: browserSignIn },
        { type: "oauth", label: "粘贴授权码（SSH / 无桌面）", labels: { en: "Paste a code (SSH / headless)" }, authorize: pasteCodeSignIn },
        {
          type: "api",
          label: "Fireworks API Key",
          placeholder: "fw_…",
          prompts: [
            { type: "password", key: "apiKey", message: `Fireworks API Key（在 ${KEYS_URL} 创建）`, placeholder: "fw_…", validate: checkKey },
          ],
          authorize: apiKeySignIn,
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth()
        if (!signedIn(auth)) return {}
        return {
          baseURL: BASE_URL,
          apiKey: auth.key,
          async fetch(input, init = {}) {
            const current = await getAuth()
            if (!signedIn(current)) return jsonError(401, "Fireworks Bridge 还没有登录", { "X-Magpie-Sign-In": "expired" })
            // key 只发给 Fireworks，其它地址一律拒绝。
            const url = new URL(input instanceof Request ? input.url : String(input))
            if (url.origin !== API) return jsonError(400, `Fireworks Bridge 只会把请求发到 ${API}`)
            const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))
            headers.set("Authorization", `Bearer ${current.key}`)
            headers.set("x-api-key", current.key)
            const res = await globalThis.fetch(input, { ...init, headers })
            // 地区拦截返回的是网页，换成看得懂的说明。
            return blockedByRegion(res) ? jsonError(403, BLOCKED) : res
          },
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        if (!signedIn(auth)) return { error: "还没有登录", signIn: "kept", windows: [] }
        try {
          const out = await readUsage(auth.key, auth.metadata ?? {})
          return actions ? { ...out, actions } : out
        } catch (e) {
          return { error: e?.message || "读取用量失败", signIn: e?.signIn ?? "kept", windows: [] }
        }
      },

      async action(_getAuth, _provider, { id } = {}) {
        if (id === "billing") return { url: BILLING_URL }
        if (id === "api-keys") return { url: KEYS_URL }
        throw new Error(`未知操作：${id}`)
      },
    },

    async config(config) {
      config.provider ??= {}
      const was = config.provider[PROVIDER_ID] ?? {}
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: CHAT,
        api: BASE_URL,
        website: WEBSITE,
        keysUrl: KEYS_URL,
        ...was,
        models: { ...Object.fromEntries(DEFAULT_MODELS.map((m) => [m.id, configModel(m)])), ...was.models },
      }
    },

    provider: {
      id: PROVIDER_ID,
      // 必须返回以模型 id 为键的对象，返回数组会变成 fireworks-bridge/0、/1…
      async models(provider, { auth, signal } = {}) {
        if (!signedIn(auth)) return provider.models
        try {
          const live = await liveModels(auth.key, { metadata: auth.metadata, options: settings(), signal })
          return Object.fromEntries(Object.values(live).map((m) => [m.id, runtimeModel(m)]))
        } catch (e) {
          if (e?.signIn === "expired") throw e
          return Object.assign({ ...provider.models }, { [FELL_BACK]: true, [FELL_BACK_WHY]: e?.message || "读取模型目录失败，显示的是内置列表" })
        }
      },
    },
  }
}
