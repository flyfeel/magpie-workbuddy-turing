import { randomBytes } from "node:crypto"

export const LINUX_CLIENT_PLATFORM = "linux"
export const LINUX_APP_VERSION = "5.11.8"
export const LINUX_CLI_VERSION = "2.176.0"
export const LINUX_OPENAI_SDK = "6.25.0"
export const LINUX_CN_DOMAIN = "www.workbuddy.cn"
// Exact 64-char truncation emitted by official workbuddy-linux-x64-deb 5.11.8
// (app.asar sanitizeTuringHeaderValue) where native turing-sdk is absent.
export const LINUX_DEVICE_TOKEN_ERROR = "Turing SDK is only supported on desktop macOS and Windows (curre"

const VERSION_TEXT = /^\d+\.\d+\.\d+$/
const CLOUD_HOSTED_RE = [/^[a-z0-9-]+\.sso\.copilot\.tencent\.com$/, /^[a-z0-9-]+\.copilot\.qq\.com$/, /^[a-z0-9-]+\.sso\.codebuddy\.cn$/]
const IOA_HOSTS = new Set(["tencent.sso.copilot.tencent.com", "tencent.sso.codebuddy.cn"])
const STRIP_COMMON = ["x-device-token", "x-machine-id", "x-session-id"]
const STRIP_CHAT_513 = ["x-agent-core", "x-feature-module", "x-userinfo", "x-auth-method"]

let cachedAcpConnectionId = ""

export function newUuidV7(nowMs = Date.now()) {
  const bytes = randomBytes(16)
  let ts = BigInt(Math.max(0, Math.trunc(nowMs)))
  for (let i = 5; i >= 0; i--) {
    bytes[i] = Number(ts & 0xffn)
    ts >>= 8n
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70 // version 7
  bytes[8] = (bytes[8] & 0x3f) | 0x80 // RFC 9562 variant 10xx
  const hex = bytes.toString("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function getAcpConnectionId() {
  if (!cachedAcpConnectionId) cachedAcpConnectionId = newUuidV7()
  return cachedAcpConnectionId
}

export function clientPlatformMode(env = process.env) {
  const raw = typeof env?.WORKBUDDY_CLIENT_PLATFORM === "string" ? env.WORKBUDDY_CLIENT_PLATFORM.trim().toLowerCase() : ""
  return raw === LINUX_CLIENT_PLATFORM ? LINUX_CLIENT_PLATFORM : ""
}

// Experimental opt-in Linux 5.11.8 identity applies ONLY to domestic CN OAuth
// sessions. International workbuddy-ai and API-key sessions are always exempt.
export function isLinuxClientPlatform(site, account = null, env = process.env) {
  if (clientPlatformMode(env) !== LINUX_CLIENT_PLATFORM) return false
  if (!site || site.ai) return false
  if (account?.source === "key") return false
  return true
}

export function linuxAppVersion(site, fallback, env = process.env) {
  if (!isLinuxClientPlatform(site, null, env)) return fallback
  const forced = typeof env?.WORKBUDDY_APP_VERSION === "string" ? env.WORKBUDDY_APP_VERSION.trim() : ""
  return VERSION_TEXT.test(forced) ? forced : LINUX_APP_VERSION
}

export function linuxCliVersion(site, fallback, env = process.env) {
  if (!isLinuxClientPlatform(site, null, env)) return fallback
  const forced = typeof env?.WORKBUDDY_CLI_VERSION === "string" ? env.WORKBUDDY_CLI_VERSION.trim() : ""
  return VERSION_TEXT.test(forced) ? forced : LINUX_CLI_VERSION
}

export function linuxCheckinAgent(site, fallback, env = process.env) {
  if (!isLinuxClientPlatform(site, null, env)) return fallback
  const e = site.electron
  if (!e) return fallback
  const app = linuxAppVersion(site, LINUX_APP_VERSION, env)
  const names = e.name.toLowerCase() === (site.appName || "").toLowerCase() ? `${e.name}/${app}` : `${e.name}/${app} ${site.appName}/${app}`
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ${names} Chrome/${e.chrome} Electron/${e.version} Safari/537.36`
}

function getHeader(headers, name) {
  if (!headers) return ""
  if (headers instanceof Headers) return headers.get(name) ?? ""
  const target = name.toLowerCase()
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === target) return String(headers[k] ?? "")
  }
  return ""
}

function deleteHeader(headers, name) {
  if (!headers) return
  if (headers instanceof Headers) {
    headers.delete(name)
    return
  }
  const target = name.toLowerCase()
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === target) delete headers[k]
  }
}

function setHeader(headers, name, value) {
  if (!headers) return
  if (headers instanceof Headers) {
    headers.set(name, value)
    return
  }
  deleteHeader(headers, name)
  headers[name] = value
}

function isCloudHostedDomain(domain) {
  const d = String(domain || "").trim().toLowerCase()
  if (!d || IOA_HOSTS.has(d)) return false
  return CLOUD_HOSTED_RE.some((re) => re.test(d))
}

export function applyLinuxPlatformHeaders(site, headers, account = null, opts = {}, env = process.env) {
  if (!isLinuxClientPlatform(site, account, env) || !headers) return false
  if (getHeader(headers, "X-API-Key")) return false

  const app = linuxAppVersion(site, LINUX_APP_VERSION, env)
  const cli = linuxCliVersion(site, LINUX_CLI_VERSION, env)
  const kind = opts?.kind || "default"
  const cliUa = `WorkBuddy/${app} WorkBuddy/${app} CLI/${cli}`

  for (const k of STRIP_COMMON) deleteHeader(headers, k)
  setHeader(headers, "X-Client-Platform", LINUX_CLIENT_PLATFORM)
  setHeader(headers, "X-Client-Version", app)
  setHeader(headers, "X-Client-Product", "WorkBuddy")

  const existingDomain = account?.domain || getHeader(headers, "X-Domain")
  const keepEnterpriseDomain = isCloudHostedDomain(existingDomain)

  if (kind === "refresh") {
    // Official Linux 5.11.8 refresh is initiated by the CLI process: no
    // X-Device-Token and no X-Device-Token-Error, with XMLHttpRequest.
    deleteHeader(headers, "X-Device-Token-Error")
    setHeader(headers, "User-Agent", cliUa)
    setHeader(headers, "X-Requested-With", "XMLHttpRequest")
    setHeader(headers, "Accept", "application/json, text/plain, */*")
    if (!keepEnterpriseDomain) setHeader(headers, "X-Domain", LINUX_CN_DOMAIN)
    return true
  }

  setHeader(headers, "X-Device-Token-Error", LINUX_DEVICE_TOKEN_ERROR)

  if (kind === "chat") {
    for (const k of STRIP_CHAT_513) deleteHeader(headers, k)
    setHeader(headers, "User-Agent", cliUa)
    setHeader(headers, "X-IDE-Version", app)
    setHeader(headers, "X-Stainless-OS", "Linux")
    setHeader(headers, "X-Stainless-Package-Version", LINUX_OPENAI_SDK)
    setHeader(headers, "X-CodeBuddy-Request", "1")
    setHeader(headers, "Accept", "application/json")
    if (!keepEnterpriseDomain) setHeader(headers, "X-Domain", LINUX_CN_DOMAIN)
    setHeader(headers, "acp-connection-id", getAcpConnectionId())
    const conv = opts?.convId ?? getHeader(headers, "X-Conversation-ID")
    const reqId = opts?.reqId ?? getHeader(headers, "X-Conversation-Request-ID")
    if (reqId) setHeader(headers, "X-Root-Request-ID", reqId)
    setHeader(
      headers,
      "baggage",
      `buddyId=,buddyName=,codebuddy.session_id=${conv},codebuddy.conversation_request_id=${reqId}`,
    )
  }

  return true
}

export const _linuxTest = {
  newUuidV7,
  isCloudHostedDomain,
  resetAcpConnectionId() {
    cachedAcpConnectionId = ""
  },
}
