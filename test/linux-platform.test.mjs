import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  LINUX_APP_VERSION,
  LINUX_CLI_VERSION,
  LINUX_CN_DOMAIN,
  LINUX_DEVICE_TOKEN_ERROR,
  LINUX_OPENAI_SDK,
  applyLinuxPlatformHeaders,
  getAcpConnectionId,
  isLinuxClientPlatform,
  _linuxTest,
} from "../linux-platform.mjs"
import { attachTuringToken, getTuringStatus, getTuringToken, _test } from "../turing-token.mjs"
import { _internal } from "../index.mjs"

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

async function withEnv(patch, fn) {
  const saved = {}
  for (const k of Object.keys(patch)) saved[k] = process.env[k]
  try {
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

test("default (WORKBUDDY_CLIENT_PLATFORM unset) keeps 5.13.2 behavior unchanged", async () => {
  await withEnv({ WORKBUDDY_CLIENT_PLATFORM: undefined, WORKBUDDY_APP_VERSION: undefined, WORKBUDDY_CLI_VERSION: undefined }, () => {
    assert.equal(isLinuxClientPlatform(_internal.SITES.workbuddy), false)
    assert.equal(_internal.appOf(_internal.SITES.workbuddy), "5.13.2")
    assert.equal(_internal.cliOf(_internal.SITES.workbuddy), "2.185.0")
    assert.notEqual(getTuringStatus().mode, "linux-client-platform")
  })
})

test("WORKBUDDY_CLIENT_PLATFORM=linux matches official Linux 5.11.8 CN chat headers without Wine/SDK", async () => {
  const root = mkdtempSync(join(tmpdir(), "wb-linux-plat-"))
  const tokPath = join(root, "must-not-be-sent.txt")
  writeFileSync(tokPath, "v3:" + "X".repeat(1200))
  try {
    await withEnv(
      {
        WORKBUDDY_CLIENT_PLATFORM: "linux",
        WORKBUDDY_DEVICE_TOKEN_FILE: tokPath,
        WORKBUDDY_APP_VERSION: undefined,
        WORKBUDDY_CLI_VERSION: undefined,
      },
      async () => {
        _test.resetCache()
        _linuxTest.resetAcpConnectionId()

        assert.equal(getTuringStatus().mode, "linux-client-platform")
        assert.equal(await getTuringToken(), "")
        assert.equal(_internal.appOf(_internal.SITES.workbuddy), LINUX_APP_VERSION)
        assert.equal(_internal.cliOf(_internal.SITES.workbuddy), LINUX_CLI_VERSION)

        const acc = { access: "at-1", refresh: "rt-1", uid: "u-1", domain: "www.codebuddy.cn" }
        const headers = new Headers({
          "X-Machine-ID": "drop-mid",
          "X-Session-ID": "drop-sid",
          "X-Agent-Core": "agent-cli",
          "X-Feature-Module": "drop-fm",
          "X-Userinfo": "drop-ui",
          "X-Auth-Method": "drop-am",
          "X-Conversation-ID": "conv-1",
          "X-Conversation-Request-ID": "req-1",
        })
        _internal.sign(_internal.SITES.workbuddy, acc, headers)
        _internal.chatHeaders(_internal.SITES.workbuddy, headers, "deepseek-v4.1-flash")

        const attached = await attachTuringToken(_internal.SITES.workbuddy, headers, acc, { kind: "chat" })
        assert.equal(attached, true)

        assert.equal(headers.get("X-Client-Platform"), "linux")
        assert.equal(headers.get("X-Client-Version"), "5.11.8")
        assert.equal(headers.get("X-Client-Product"), "WorkBuddy")
        assert.equal(headers.get("User-Agent"), "WorkBuddy/5.11.8 WorkBuddy/5.11.8 CLI/2.176.0")
        assert.equal(headers.get("X-IDE-Version"), "5.11.8")
        assert.equal(headers.has("X-Device-Token"), false)
        assert.equal(headers.get("X-Device-Token-Error"), LINUX_DEVICE_TOKEN_ERROR)
        assert.equal(LINUX_DEVICE_TOKEN_ERROR.length, 64)
        assert.equal(headers.get("X-Requested-With"), "XMLHttpRequest")
        assert.equal(headers.get("X-CodeBuddy-Request"), "1")
        assert.equal(headers.get("X-Stainless-OS"), "Linux")
        assert.equal(headers.get("X-Stainless-Package-Version"), LINUX_OPENAI_SDK)
        assert.equal(headers.get("X-Domain"), LINUX_CN_DOMAIN)
        assert.equal(headers.get("Accept"), "application/json")
        assert.equal(headers.get("X-Root-Request-ID"), "req-1")
        assert.equal(headers.get("baggage"), "buddyId=,buddyName=,codebuddy.session_id=conv-1,codebuddy.conversation_request_id=req-1")

        const acp1 = headers.get("acp-connection-id")
        assert.match(acp1, UUID_V7_RE)
        assert.equal(getAcpConnectionId(), acp1, "acp-connection-id must remain stable within one process")

        for (const dropped of ["X-Machine-ID", "X-Session-ID", "X-Agent-Core", "X-Feature-Module", "X-Userinfo", "X-Auth-Method"]) {
          assert.equal(headers.has(dropped), false, `expected ${dropped} to be absent`)
        }
      },
    )
  } finally {
    _test.resetCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test("WORKBUDDY_CLIENT_PLATFORM=linux formats CN refresh and check-in headers without X-Device-Token-Error on refresh", async () => {
  const prevFetch = globalThis.fetch
  const captured = []
  try {
    await withEnv(
      {
        WORKBUDDY_CLIENT_PLATFORM: "linux",
        WORKBUDDY_APP_VERSION: undefined,
        WORKBUDDY_CLI_VERSION: undefined,
      },
      async () => {
        globalThis.fetch = async (url, init = {}) => {
          captured.push({ url: String(url), headers: new Headers(init.headers) })
          if (String(url).includes("/v2/plugin/auth/token/refresh")) {
            return new Response(JSON.stringify({ code: 0, data: { accessToken: "at-2", refreshToken: "rt-2", expiresIn: 3600 } }), { status: 200 })
          }
          return new Response(JSON.stringify({ code: 0, data: { state: "s1", authUrl: "https://www.workbuddy.cn/login" } }), { status: 200 })
        }

        // Refresh call
        await _internal.spend(
          _internal.SITES.workbuddy,
          { access: "at-1", refresh: "rt-1", uid: "u-1", domain: "www.codebuddy.cn" },
          async () => {},
          "test-linux-refresh",
        )
        assert.equal(captured.length, 1)
        const rh = captured[0].headers
        assert.equal(rh.get("X-Client-Platform"), "linux")
        assert.equal(rh.get("X-Client-Version"), "5.11.8")
        assert.equal(rh.get("X-Client-Product"), "WorkBuddy")
        assert.equal(rh.get("User-Agent"), "WorkBuddy/5.11.8 WorkBuddy/5.11.8 CLI/2.176.0")
        assert.equal(rh.has("X-Device-Token"), false)
        assert.equal(rh.has("X-Device-Token-Error"), false)
        assert.equal(rh.get("X-Requested-With"), "XMLHttpRequest")
        assert.equal(rh.get("Accept"), "application/json, text/plain, */*")
        assert.equal(rh.get("X-Domain"), "www.workbuddy.cn")
        assert.equal(rh.get("X-Auth-Refresh-Source"), "plugin")
        assert.equal(rh.get("X-Refresh-Token"), "rt-1")

        // OAuth auth/state call carries X-Device-Token-Error and Linux platform identity
        await _internal.browserSignIn(_internal.SITES.workbuddy)
        const ah = captured[1].headers
        assert.equal(ah.get("X-Client-Platform"), "linux")
        assert.equal(ah.get("X-Client-Version"), "5.11.8")
        assert.equal(ah.has("X-Device-Token"), false)
        assert.equal(ah.get("X-Device-Token-Error"), LINUX_DEVICE_TOKEN_ERROR)

        // Check-in UA uses X11 Linux Electron 5.11.8
        const ua = _internal.checkinAgent(_internal.SITES.workbuddy)
        assert.equal(
          ua,
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) WorkBuddy/5.11.8 Chrome/138.0.7204.251 Electron/37.10.3 Safari/537.36",
        )
      },
    )
  } finally {
    globalThis.fetch = prevFetch
  }
})

test("WORKBUDDY_CLIENT_PLATFORM=linux leaves workbuddy-ai, API-key sessions, and cloud-hosted enterprise domains intact", async () => {
  await withEnv({ WORKBUDDY_CLIENT_PLATFORM: "linux" }, async () => {
    // International workbuddy-ai stays untouched
    assert.equal(isLinuxClientPlatform(_internal.SITES["workbuddy-ai"]), false)
    assert.equal(_internal.appOf(_internal.SITES["workbuddy-ai"]), "5.12.5")
    assert.equal(_internal.cliOf(_internal.SITES["workbuddy-ai"]), "2.181.0")
    const aiHeaders = new Headers({ "X-Machine-ID": "keep-ai" })
    assert.equal(await attachTuringToken(_internal.SITES["workbuddy-ai"], aiHeaders, { source: "oauth" }, { kind: "chat" }), false)
    assert.equal(aiHeaders.has("X-Client-Platform"), false)
    assert.equal(aiHeaders.has("X-Device-Token-Error"), false)
    assert.equal(aiHeaders.get("X-Machine-ID"), "keep-ai")

    // API-key session stays untouched
    const keyHeaders = new Headers({ "X-API-Key": "ck_test", "X-Machine-ID": "keep-key" })
    assert.equal(applyLinuxPlatformHeaders(_internal.SITES.workbuddy, keyHeaders, { source: "key" }, { kind: "chat" }), false)
    assert.equal(keyHeaders.has("X-Client-Platform"), false)
    assert.equal(keyHeaders.get("X-Machine-ID"), "keep-key")

    // Cloud-hosted enterprise domain is preserved instead of overwritten to www.workbuddy.cn
    const entHeaders = new Headers({ "X-Domain": "acme.sso.copilot.tencent.com" })
    assert.equal(
      applyLinuxPlatformHeaders(_internal.SITES.workbuddy, entHeaders, { domain: "acme.sso.copilot.tencent.com" }, { kind: "chat" }),
      true,
    )
    assert.equal(entHeaders.get("X-Domain"), "acme.sso.copilot.tencent.com")
  })
})
