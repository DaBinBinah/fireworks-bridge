// 模型目录：读取账号的实时目录，转成 Magpie / OpenCode 的模型。
import { API, BASE_URL, CHAT, OTHER_APIS, PROVIDER_ID } from "./manifest.mjs"
import { cachedPlans, identityOf, limitedToAuto, plansOf } from "./account.mjs"
import { getJson } from "./http.mjs"

const DEFAULT_OUTPUT = 131_072
const STANDARD_EFFORTS = ["low", "medium", "high"]
const MAX_EFFORTS = [...STANDARD_EFFORTS, "max"]
const MODES = { standard: "", fast: "Fast", ultrafast: "Ultra-fast", flex: "Flex" }
const MODE_ORDER = Object.keys(MODES)

// 目录不带输出上限，以下数值来自官方 CLI 的 model-specs.mjs。
const OUTPUT_LIMITS = [
  [/^deepseek-v4/, 384_000],
  [/^kimi-k2p[67]/, 262_000],
  [/^kimi-k2p5/, 32_768],
  [/^minimax-m2p5/, 24_576],
  [/^minimax-m2p7/, 196_608],
  [/^minimax-m3$/, 512_000],
  [/^qwen3p7-plus/, 65_536],
  [/^(qwen3p6-plus|gpt-oss-|nemotron-3-ultra)/, 32_768],
]
const shortId = (id) => String(id ?? "").split("/").pop()

export const outputFor = (id) => OUTPUT_LIMITS.find(([re]) => re.test(shortId(id)))?.[1] ?? DEFAULT_OUTPUT
export const effortsFor = (id) => (/^(deepseek-v4p1-flash|glm-5p3)/.test(shortId(id)) ? MAX_EFFORTS : STANDARD_EFFORTS)
const cost = (input = 0, output = 0, read = 0) => ({ input, output, cache: { read, write: 0 } })

export const AUTO_MODEL = {
  id: "auto",
  name: "Nexus Auto",
  context: 1_048_575,
  output: DEFAULT_OUTPUT,
  images: true,
  efforts: ["low", "medium", "high", "xhigh", "max"],
  cost: cost(),
}

const preset = (id, name, images, price, serviceTiers) => ({
  id: `accounts/fireworks/models/${id}`,
  name,
  context: 1_048_576,
  output: outputFor(id),
  images,
  efforts: effortsFor(id),
  cost: price,
  tag: "1M",
  ...(serviceTiers ? { serviceTiers } : {}),
})

// 登录前（读不到实时目录时）先展示的列表。
export const DEFAULT_MODELS = [
  AUTO_MODEL,
  preset("deepseek-v4p1-flash-1214", "DeepSeek V4.1 Flash 1214", true, cost(0.15, 0.6, 0.003), ["priority"]),
  preset("glm-5p3", "GLM-5.3", false, cost(1.4, 4.4, 0.26), ["priority"]),
  preset("kimi-k3", "Kimi K3", true),
  preset("kimi-k3p1-pro", "Kimi K3.1 Pro", true),
  preset("minimax-m4", "MiniMax M4", true),
]

export function costFromPricing(pricing) {
  const out = cost()
  for (const p of Array.isArray(pricing) ? pricing : []) {
    const sku = String(p?.sku ?? "").toLowerCase()
    const amount = Number(p?.amount)
    if (!Number.isFinite(amount)) continue
    if (sku.includes("output")) out.output = amount
    else if (/\bcached\b/.test(sku)) out.cache.read = amount
    else if (sku.includes("input")) out.input = amount
  }
  return out
}

function modelFromRow(row, mode, us) {
  const context = Number(row.context_length) || 0
  const label = MODES[mode]
  let name = String(row.display_name || shortId(row.id))
  if (label && !name.toLowerCase().endsWith(label.toLowerCase())) name += ` ${label}`
  if (us && !/\bUS\b/.test(name)) name += " (US)"
  const tag = [label || (context >= 1_000_000 ? "1M" : ""), us ? "US" : ""].filter(Boolean).join(" · ")
  return {
    id: String(row.usage_identifier || row.id),
    name,
    context,
    output: outputFor(row.id),
    images: !!row.input_modalities?.includes?.("image"),
    efforts: effortsFor(row.id),
    cost: costFromPricing(row.pricing),
    ...(tag ? { tag } : {}),
  }
}

export function buildCatalog(codingRows = [], allRows = [], options = {}) {
  const { show_flex: flex = true, show_us: us = false, all_models: everything = false } = options
  const isCoding = (r) => r?.use_cases?.includes?.("coding")
  // 旧网关可能忽略 use_cases 参数，也可能不返回标签：有标签才按标签过滤。
  const tagged = codingRows.some((r) => Array.isArray(r?.use_cases))
  const coding = new Set(codingRows.filter((r) => !tagged || isCoding(r)).map((r) => r?.id))

  const kept = []
  const priority = new Set()
  const seen = new Set()
  for (const row of [...codingRows, ...allRows]) {
    if (!row?.id || row.kind === "router") continue
    const mode = String(row.serverless_mode ?? row.service_tier ?? "standard")
    const isUS = row.inference_geo === "us"
    if (row.output_modalities && !row.output_modalities.includes("text")) continue
    if (!everything && !coding.has(row.id)) continue
    if (isUS && !us) continue
    const target = String(row.usage_identifier || row.id)
    // Priority 不是单独的模型，而是标准模型上的一个服务档位。
    if (mode === "priority") {
      priority.add(target)
      continue
    }
    if (!(mode in MODES) || (mode === "flex" && !flex)) continue
    // 非标准线路必须有自己的 id，否则会冒充标准模型。
    if ((mode !== "standard" || isUS) && target === row.id) continue
    if (seen.has(target)) continue
    seen.add(target)
    kept.push({ row, mode, isUS })
  }

  const order = [...new Set(kept.map((k) => k.row.id))]
  kept.sort((a, b) =>
    order.indexOf(a.row.id) - order.indexOf(b.row.id)
    || Number(a.isUS) - Number(b.isUS)
    || MODE_ORDER.indexOf(a.mode) - MODE_ORDER.indexOf(b.mode))

  const out = { auto: AUTO_MODEL }
  for (const { row, mode, isUS } of kept) {
    const model = modelFromRow(row, mode, isUS)
    if (mode === "standard" && priority.has(model.id)) model.serviceTiers = ["priority"]
    out[model.id] = model
  }
  if (Object.keys(out).length === 1) throw new Error("Fireworks 没有返回可用模型")
  return out
}

async function fetchRows(path, key, signal) {
  const rows = []
  let token = ""
  for (let page = 0; page < 20; page++) {
    const url = new URL(path, API)
    url.searchParams.set("pageSize", "200")
    if (token) url.searchParams.set("pageToken", token)
    const body = await getJson(url.href, key, { signal })
    if (Array.isArray(body?.data)) rows.push(...body.data)
    const next = String(body?.nextPageToken ?? body?.next_page_token ?? "")
    if (!next || next === token) break
    token = next
  }
  return rows
}

export async function liveModels(key, { metadata, options, signal } = {}) {
  const { accountId } = await identityOf(key, { metadata, signal })
  const [plansR, codingR, allR] = await Promise.allSettled([
    plansOf(key, accountId, { signal }),
    fetchRows("/v1/serverless/models?use_cases=coding", key, signal),
    fetchRows("/v1/serverless/models", key, signal),
  ])
  if (plansR.reason?.signIn) throw plansR.reason
  // 套餐接口临时失败时沿用上次结果；从没读到过就显示完整目录（与官方 CLI 一致）。
  if (limitedToAuto(plansR.value ?? cachedPlans(key))) return { auto: AUTO_MODEL }
  if (codingR.status === "rejected") throw codingR.reason
  return buildCatalog(codingR.value, allR.value ?? [], options)
}

const variants = (efforts = []) => Object.fromEntries(efforts.map((e) => [e, { reasoningEffort: e }]))
const extras = (m) => ({
  also: OTHER_APIS,
  ...(m.serviceTiers ? { serviceTiers: m.serviceTiers } : {}),
  ...(m.tag ? { tag: m.tag } : {}),
})

// config 钩子用的写法（models.dev 形状，价格字段是 cache_read / cache_write）。
export function configModel(m) {
  return {
    name: m.name,
    limit: { context: m.context, output: m.output },
    reasoning: true,
    temperature: true,
    tool_call: true,
    ...(m.images ? { attachment: true, modalities: { input: ["text", "image"], output: ["text"] } } : {}),
    variants: variants(m.efforts),
    ...(m.cost ? { cost: { input: m.cost.input, output: m.cost.output, cache_read: m.cost.cache.read, cache_write: m.cost.cache.write } } : {}),
    ...extras(m),
  }
}

// provider.models 钩子用的写法（OpenCode 内部形状）。
export function runtimeModel(m) {
  const modes = (image) => ({ text: true, image, audio: false, video: false, pdf: false })
  return {
    id: m.id,
    providerID: PROVIDER_ID,
    name: m.name,
    api: { id: m.id, url: BASE_URL, npm: CHAT },
    status: "active",
    headers: {},
    options: {},
    cost: m.cost ?? cost(),
    limit: { context: m.context, output: m.output },
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: m.images,
      toolcall: true,
      input: modes(m.images),
      output: modes(false),
      interleaved: false,
    },
    release_date: "",
    variants: variants(m.efforts),
    ...extras(m),
  }
}
