import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, realpathSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { attachTuringToken, getTuringToken, getTuringStatus, _test } from "../turing-token.mjs"
import sdk from "../shim/sdk.cjs"
import { windowsWorkerEnv } from "../windows-client.mjs"

const WORKER_PATH = fileURLToPath(new URL("../turing-worker.cjs", import.meta.url))
const realpath = realpathSync.native || realpathSync

test("international site (workbuddy-ai) is strictly exempt from token attachment", async () => {
  const headers = new Headers({ "X-Machine-ID": "keep-me", "X-Session-ID": "keep-session" })
  const attached = await attachTuringToken({ ai: true, name: "WorkBuddy AI" }, headers, { source: "oauth" })
  assert.equal(attached, false)
  assert.equal(headers.has("X-Device-Token"), false)
  assert.equal(headers.get("X-Machine-ID"), "keep-me")
  assert.equal(headers.get("X-Session-ID"), "keep-session")
})

test("API-key sessions never attach device token", async () => {
  const headers = { "X-Machine-ID": "keep-me" }
  const attached = await attachTuringToken({ ai: false, name: "WorkBuddy" }, headers, { source: "key" })
  assert.equal(attached, false)
  assert.equal("X-Device-Token" in headers, false)
  assert.equal(headers["X-Machine-ID"], "keep-me")
})

test("null or missing site is a safe no-op", async () => {
  assert.equal(await attachTuringToken(null, new Headers(), {}), false)
  assert.equal(await attachTuringToken(undefined, {}, {}), false)
})

test("MAGPIE_WORKBUDDY_DEVICE_TOKEN=0 disables injection cleanly", () => {
  const prev = process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN
  try {
    process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN = "0"
    assert.equal(_test.disabled(), true)
    assert.equal(getTuringStatus().disabled, true)

    process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN = "false"
    assert.equal(_test.disabled(), true)

    delete process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN
    assert.equal(_test.disabled(), false)
  } finally {
    if (prev === undefined) delete process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN
    else process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN = prev
  }
})

test("isDomesticSdk allows only domestic variant and fails closed on non-domestic or corrupt JSON", () => {
  const root = mkdtempSync(join(tmpdir(), "wb-turing-test-"))
  try {
    const rel = join(root, "build", "Release")
    mkdirSync(rel, { recursive: true })

    assert.equal(_test.isDomesticSdk(root), true)

    writeFileSync(join(rel, "turing-sdk-variant.json"), JSON.stringify({ variant: "domestic" }))
    assert.equal(_test.isDomesticSdk(root), true)

    writeFileSync(join(rel, "turing-sdk-variant.json"), JSON.stringify({ variant: "international" }))
    assert.equal(_test.isDomesticSdk(root), false)

    writeFileSync(join(rel, "turing-sdk-variant.json"), "{invalid json")
    assert.equal(_test.isDomesticSdk(root), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("resolveSdkDir returns empty string when explicit override lacks native binary", () => {
  const prev = process.env.WORKBUDDY_TURING_SDK_DIR
  const prevFile = process.env.WORKBUDDY_DEVICE_TOKEN_FILE
  const root = mkdtempSync(join(tmpdir(), "wb-turing-empty-"))
  try {
    delete process.env.WORKBUDDY_DEVICE_TOKEN_FILE
    process.env.WORKBUDDY_TURING_SDK_DIR = root
    assert.equal(_test.resolveSdkDir(), "")
  } finally {
    if (prev === undefined) delete process.env.WORKBUDDY_TURING_SDK_DIR
    else process.env.WORKBUDDY_TURING_SDK_DIR = prev
    if (prevFile !== undefined) process.env.WORKBUDDY_DEVICE_TOKEN_FILE = prevFile
    rmSync(root, { recursive: true, force: true })
  }
})

test("toWinePath and toWslWinPath convert Linux paths accurately", () => {
  assert.equal(_test.toWinePath("/home/ubuntu/.local/share/sdk"), "Z:\\home\\ubuntu\\.local\\share\\sdk")
  assert.equal(_test.toWslWinPath("/mnt/c/Users/Alice/WorkBuddy"), "C:\\Users\\Alice\\WorkBuddy")
  assert.equal(_test.toWslWinPath("/opt/not-drvfs"), "")
})

test("WORKBUDDY_DEVICE_TOKEN_FILE supports bare v3 token and JSON envelope", async () => {
  const prevFile = process.env.WORKBUDDY_DEVICE_TOKEN_FILE
  const root = mkdtempSync(join(tmpdir(), "wb-token-file-"))
  try {
    _test.resetCache()
    const fakeTok = "v3:" + "A".repeat(1120)
    const barePath = join(root, "bare.txt")
    writeFileSync(barePath, fakeTok + "\n")
    process.env.WORKBUDDY_DEVICE_TOKEN_FILE = barePath
    assert.equal(await getTuringToken(), fakeTok)
    assert.equal(getTuringStatus().mode, "file")

    _test.resetCache()
    const jsonPath = join(root, "cache.json")
    writeFileSync(jsonPath, JSON.stringify({ token: fakeTok }))
    process.env.WORKBUDDY_DEVICE_TOKEN_FILE = jsonPath
    const headers = new Headers({ "X-Machine-ID": "old-mid", "X-Session-ID": "old-sid" })
    assert.equal(await attachTuringToken({ ai: false }, headers, { source: "oauth" }), true)
    assert.equal(headers.get("X-Device-Token"), fakeTok)
    assert.equal(headers.has("X-Machine-ID"), false)
    assert.equal(headers.has("X-Session-ID"), false)

    _test.resetCache()
    const badPath = join(root, "bad.txt")
    writeFileSync(badPath, "not-a-v3-token")
    assert.equal(_test.readTokenFile(badPath).token, "")
    assert.equal(_test.readTokenFile(badPath).error, "token-file-malformed")
  } finally {
    _test.resetCache()
    if (prevFile === undefined) delete process.env.WORKBUDDY_DEVICE_TOKEN_FILE
    else process.env.WORKBUDDY_DEVICE_TOKEN_FILE = prevFile
    rmSync(root, { recursive: true, force: true })
  }
})

test("turing-worker.cjs writes JSON payload to TURING_OUT_FILE without stdout pipes", () => {
  const root = mkdtempSync(join(tmpdir(), "wb-worker-out-"))
  try {
    const outFile = join(root, "out.json")
    const fakeSdk = join(root, "sdk")
    mkdirSync(fakeSdk, { recursive: true })
    writeFileSync(
      join(fakeSdk, "index.js"),
      "module.exports = { isSupported: () => true, configure: () => {}, fetchDeviceToken: async () => 'v3:' + 'B'.repeat(1100) };\n",
    )
    const res = spawnSync(process.execPath, [WORKER_PATH, "token"], {
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, TURING_SDK_DIR: fakeSdk, TURING_OUT_FILE: outFile },
    })
    assert.equal(res.status, 0)
    const parsed = JSON.parse(readFileSync(outFile, "utf8"))
    assert.equal(parsed.ok, true)
    assert.equal(parsed.token.length, 1103)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("parseWorkerClose accepts complete TURING_OUT_FILE v3 token even on post-flush Wine SIGABRT", () => {
  const validTok = "v3:" + "C".repeat(1130)
  const okWine = _test.parseWorkerClose({
    code: null,
    signal: "SIGABRT",
    stdout: "",
    stderr: "free(): invalid pointer",
    outFileContent: JSON.stringify({ ok: true, token: validTok, ms: 940 }) + "\n",
  })
  assert.equal(okWine.ok, true)
  assert.equal(okWine.token, validTok)
  assert.equal(okWine.ms, 940)

  const failStdout = _test.parseWorkerClose({
    code: null,
    signal: "SIGABRT",
    stdout: JSON.stringify({ ok: true, token: validTok }),
    stderr: "free(): invalid pointer",
    outFileContent: null,
  })
  assert.equal(failStdout.ok, false)

  const failMalformed = _test.parseWorkerClose({
    code: null,
    signal: "SIGABRT",
    stdout: "",
    stderr: "abort",
    outFileContent: JSON.stringify({ ok: true, token: "short" }),
  })
  assert.equal(failMalformed.ok, false)
})

test("Windows SDK discovery accepts build/Release/turing_sdk.node and a root-level addon", () => {
  const root = mkdtempSync(join(tmpdir(), "wb-turing-native-"))
  try {
    assert.equal(sdk.nativeFile(root), "")
    writeFileSync(join(root, "turing_sdk.node"), "stub")
    assert.equal(sdk.nativeFile(root), realpath(join(root, "turing_sdk.node")))

    const nested = join(root, "nested")
    mkdirSync(join(nested, "build", "Release"), { recursive: true })
    writeFileSync(join(nested, "build", "Release", "turing_sdk.node"), "stub")
    assert.equal(sdk.nativeFile(nested), realpath(join(nested, "build", "Release", "turing_sdk.node")))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("isDomesticSdk also checks a root-level variant file", () => {
  const root = mkdtempSync(join(tmpdir(), "wb-turing-variant-"))
  try {
    writeFileSync(join(root, "turing-sdk-variant.json"), JSON.stringify({ variant: "domestic" }))
    assert.equal(sdk.isDomesticSdk(root), true)
    writeFileSync(join(root, "turing-sdk-variant.json"), JSON.stringify({ variant: "international" }))
    assert.equal(sdk.isDomesticSdk(root), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("resolveNodeBin prefers WORKBUDDY_NODE_BIN when it exists", () => {
  const prev = process.env.WORKBUDDY_NODE_BIN
  try {
    process.env.WORKBUDDY_NODE_BIN = process.execPath
    assert.equal(_test.resolveNodeBin(), process.execPath)
  } finally {
    if (prev === undefined) delete process.env.WORKBUDDY_NODE_BIN
    else process.env.WORKBUDDY_NODE_BIN = prev
  }
})

test("explicit WORKBUDDY_TURING_SDK_DIR with a native addon resolves", () => {
  const prev = process.env.WORKBUDDY_TURING_SDK_DIR
  const prevFile = process.env.WORKBUDDY_DEVICE_TOKEN_FILE
  const root = mkdtempSync(join(tmpdir(), "wb-turing-dir-"))
  try {
    delete process.env.WORKBUDDY_DEVICE_TOKEN_FILE
    mkdirSync(join(root, "build", "Release"), { recursive: true })
    writeFileSync(join(root, "build", "Release", "turing_sdk.node"), "stub")
    process.env.WORKBUDDY_TURING_SDK_DIR = root
    assert.equal(_test.resolveSdkDir(), root)
  } finally {
    if (prevFile !== undefined) process.env.WORKBUDDY_DEVICE_TOKEN_FILE = prevFile
    if (prev === undefined) delete process.env.WORKBUDDY_TURING_SDK_DIR
    else process.env.WORKBUDDY_TURING_SDK_DIR = prev
    rmSync(root, { recursive: true, force: true })
  }
})

test("a domestic Release marker cannot override a conflicting or broken SDK root marker", t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-variants-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const release = join(dir, "build", "Release")
  mkdirSync(release, { recursive: true })
  writeFileSync(join(release, "turing_sdk.node"), "stub")
  writeFileSync(join(release, "turing-sdk-variant.json"), JSON.stringify({ variant: "domestic" }))
  for (const contents of ['{"variant":"international"}', "{broken", "null"]) {
    writeFileSync(join(dir, "turing-sdk-variant.json"), contents)
    assert.equal(sdk.isDomesticSdk(dir), false)
    assert.equal(sdk.isDomesticSdk(release), false)
  }
})

test("the native Windows worker receives only its selected SDK and required environment", () => {
  const env = windowsWorkerEnv({ sdkDir: "selected", nativeFile: "verified-file" })
  assert.equal(env.TURING_NATIVE_FILE, "verified-file")
  assert.equal(env.TURING_SDK_DIR, "selected")
  for (const key of ["WORKBUDDY_APP_PATH", "WORKBUDDY_SDK_PATH", "NODE_OPTIONS", "NODE_PATH", "npm_lifecycle_event"]) {
    assert.equal(Object.hasOwn(env, key), false)
  }
})

test("WORKBUDDY_DEVICE_TOKEN_FILE accepts 30 KiB v3 tokens and rejects payloads above 64 KiB", () => {
  const root = mkdtempSync(join(tmpdir(), "wb-token-64k-"))
  try {
    const tok30k = "v3:" + "D".repeat(30 * 1024)
    const bare30k = join(root, "bare-30k.txt")
    writeFileSync(bare30k, tok30k + "\n")
    assert.deepEqual(_test.readTokenFile(bare30k), { token: tok30k, error: null })

    const json30k = join(root, "json-30k.json")
    writeFileSync(json30k, JSON.stringify({ token: tok30k }))
    assert.deepEqual(_test.readTokenFile(json30k), { token: tok30k, error: null })

    const over64k = join(root, "over-64k.txt")
    writeFileSync(over64k, "v3:" + "E".repeat(_test.MAX_TOKEN_FILE_BYTES + 10))
    assert.deepEqual(_test.readTokenFile(over64k), { token: "", error: "token-file-invalid-size" })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("domestic OAuth sign-in and refresh calls attach X-Device-Token while workbuddy-ai stays exempt", async () => {
  const { _internal } = await import("../index.mjs")
  const prevFile = process.env.WORKBUDDY_DEVICE_TOKEN_FILE
  const prevFetch = globalThis.fetch
  const root = mkdtempSync(join(tmpdir(), "wb-auth-turing-"))
  const seen = []
  try {
    _test.resetCache()
    const fakeTok = "v3:" + "F".repeat(24 * 1024)
    const tokPath = join(root, "token.txt")
    writeFileSync(tokPath, fakeTok)
    process.env.WORKBUDDY_DEVICE_TOKEN_FILE = tokPath

    globalThis.fetch = async (url, init = {}) => {
      const h = new Headers(init.headers)
      seen.push({ url: String(url), deviceToken: h.get("X-Device-Token") })
      if (String(url).includes("/v2/plugin/auth/state")) {
        return new Response(JSON.stringify({ code: 0, data: { state: "st-1", authUrl: "https://www.workbuddy.cn/login" } }), { status: 200 })
      }
      if (String(url).includes("/v2/plugin/auth/token/refresh")) {
        return new Response(JSON.stringify({ code: 0, data: { accessToken: "at-new", refreshToken: "rt-new", expiresIn: 3600 } }), { status: 200 })
      }
      if (String(url).includes("/v2/plugin/auth/token")) {
        return new Response(JSON.stringify({ code: 0, data: { accessToken: "at-1", refreshToken: "rt-1", domain: "www.workbuddy.cn" } }), { status: 200 })
      }
      if (String(url).includes("/v2/plugin/login/account")) {
        return new Response(JSON.stringify({ code: 0, data: { uid: "u-1", nickname: "alice", type: "personal" } }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
    }

    // Domestic OAuth sign-in flow (/auth/state, /auth/token, /login/account)
    const flowCn = await _internal.browserSignIn(_internal.SITES.workbuddy)
    const resCn = await flowCn.callback()
    assert.equal(resCn.type, "success")

    // Domestic refresh flow (/auth/token/refresh)
    const refreshedCn = await _internal.spend(
      _internal.SITES.workbuddy,
      { access: "at-1", refresh: "rt-1", uid: "u-1", domain: "www.workbuddy.cn" },
      async () => {},
      "test-cn-refresh-key",
    )
    assert.equal(refreshedCn.access, "at-new")

    const cnCalls = seen.filter((x) => x.url.includes("copilot.tencent.com"))
    assert.equal(cnCalls.length, 4)
    for (const c of cnCalls) {
      assert.equal(c.deviceToken, fakeTok, `expected X-Device-Token on ${c.url}`)
    }

    // International workbuddy-ai must remain untouched on both sign-in and refresh
    const beforeAi = seen.length
    const flowAi = await _internal.browserSignIn(_internal.SITES["workbuddy-ai"])
    const resAi = await flowAi.callback()
    assert.equal(resAi.type, "success")
    await _internal.spend(
      _internal.SITES["workbuddy-ai"],
      { access: "at-ai", refresh: "rt-ai", uid: "u-2", domain: "www.workbuddy.ai" },
      async () => {},
      "test-ai-refresh-key",
    )
    const aiCalls = seen.slice(beforeAi)
    assert.equal(aiCalls.length, 4)
    for (const c of aiCalls) {
      assert.equal(c.deviceToken, null, `workbuddy-ai must not send X-Device-Token on ${c.url}`)
    }
  } finally {
    globalThis.fetch = prevFetch
    _test.resetCache()
    if (prevFile === undefined) delete process.env.WORKBUDDY_DEVICE_TOKEN_FILE
    else process.env.WORKBUDDY_DEVICE_TOKEN_FILE = prevFile
    rmSync(root, { recursive: true, force: true })
  }
})
