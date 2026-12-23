import { readFileSync } from "node:fs"

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))

export const PLUGIN_VERSION = manifest.version
export const PROVIDER_ID = "fireworks-bridge"
export const PROVIDER_NAME = "Fireworks Bridge"

export const API = "https://api.fireworks.ai"
// Magpie 会去掉请求路径里的 /v1，所以三种协议都落在这个地址下：
// /chat/completions、/responses、/messages。
export const BASE_URL = `${API}/inference/v1`
export const WEB = "https://app.fireworks.ai"
export const WEBSITE = "https://nexus.fireworks.ai/"
export const KEYS_URL = "https://nexus.fireworks.ai/settings/api-keys"
export const BILLING_URL = "https://nexus.fireworks.ai/settings/billing"

export const CHAT = "@ai-sdk/openai-compatible"
export const OTHER_APIS = ["@ai-sdk/anthropic", "@ai-sdk/openai"]
export const MAX_CONCURRENCY = 8

// Fireworks Nexus 官网图标（商标归 Fireworks AI 所有）。
export const PROVIDER_ICON = `data:image/svg+xml;base64,${readFileSync(new URL("../icon.svg", import.meta.url)).toString("base64")}`

export const PROVIDER_OPTIONS = [
  {
    key: "show_flex",
    label: "显示 Flex 低价线路",
    description: "列出 Flex 模型：价格更低，但排队更久、可能变慢",
    default: true,
  },
  {
    key: "show_us",
    label: "显示美国区线路",
    description: "列出只在美国机房运行的 (US) 模型，价格通常更高",
    default: false,
  },
  {
    key: "all_models",
    label: "显示全部文本模型",
    description: "默认只列 Fireworks 标记为适合编程的模型；开启后列出所有文本模型",
    default: false,
  },
]
