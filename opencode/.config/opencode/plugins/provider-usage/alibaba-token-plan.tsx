import type { Plugin } from "@opencode/plugin/tui"
import { createEffect, createSignal, For, onCleanup } from "solid-js"
import { createHash, createHmac, randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

const ALIBABA_BAILIAN_GATEWAY_URL = "https://bailian-cs.console.aliyun.com"
const ALIBABA_AKSK_TOKEN_HOST = "modelstudio.cn-beijing.aliyuncs.com"
const ALIBABA_AKSK_TOKEN_PATH = "/modelstudio/cli/generateAccessToken"
const ALIBABA_SOLO_COMMODITY = "sfm_tokenplansolo_public_cn"
const ALIBABA_REFRESH_MS = 10_000
const ALIBABA_TOKEN_CACHE_MS = 10 * 60_000
const ALIBABA_PLAN_APIS = {
  subscription: "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/subscription",
  quotaConfig: "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/quota-config",
  usage: "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage",
} as const

const PLAN_NAMES: Record<string, string> = {
  lite: "Lite",
  essential: "Essential",
  standard: "Standard",
  pro: "Pro",
}

type AliyunCredentials = {
  accessKeyId: string
  accessKeySecret: string
  securityToken?: string
}

type CliTokenSource = {
  cacheKey: string
  mint: () => Promise<string>
}

type AlibabaSubscription = {
  status?: string
  specCode?: string
  remainingDays?: number
  startTime?: number
  endTime?: number
  autoRenewFlag?: boolean
}

type AlibabaQuotaConfig = Record<string, { five_hour?: number; weekly?: number; monthly?: number }>

type AlibabaUsage = {
  per1MonthPercentage?: number
  per1MonthResetTime?: number
  per1WeekPercentage?: number
  per1WeekResetTime?: number
  per5HourPercentage?: number
  per5HourResetTime?: number
}

class CredentialError extends Error {
  readonly hint: string
  constructor(message: string, hint = "check ~/.secrets/aliyun-ak/sk") {
    super(message)
    this.hint = hint
  }
}
class NotConfiguredError extends Error {}
class GatewayLoginError extends Error {}

let cliTokenCache: { token: string; cacheKey: string; expiresAt: number } | undefined
let cliTokenPending: { cacheKey: string; promise: Promise<string> } | undefined

function resetCliTokenCache() {
  cliTokenCache = undefined
  cliTokenPending = undefined
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function formatNumber(value: number) {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value)
}

function formatPercent(value: number) {
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

function formatDate(ms: number) {
  const date = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function sha256Hex(input: string) {
  return createHash("sha256").update(input, "utf8").digest("hex")
}

function hmacSha256Hex(secret: string, input: string) {
  return createHmac("sha256", secret).update(input, "utf8").digest("hex")
}

function findString(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== "object") return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findString(item, key)
      if (found) return found
    }
    return undefined
  }
  const record = value as Record<string, unknown>
  if (typeof record[key] === "string") return record[key]
  for (const child of Object.values(record)) {
    const found = findString(child, key)
    if (found) return found
  }
  return undefined
}

function alibabaLoginError(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "")
  return /NotLogined|NeedLogin|ConsoleNeedLogin|NotAuthenticated|AUTH_REQUIRED|CS_DATA_AUTH_REQUIRED/i.test(text)
}

function pickString(record: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
}

function credentialsFromRecord(record: Record<string, unknown>): AliyunCredentials | undefined {
  const accessKeyId = pickString(record, [
    "accessKeyId",
    "accessKey",
    "AccessKeyId",
    "ALIBABA_CLOUD_ACCESS_KEY_ID",
    "ALIYUN_ACCESS_KEY_ID",
  ])
  const accessKeySecret = pickString(record, [
    "accessKeySecret",
    "secretKey",
    "AccessKeySecret",
    "ALIBABA_CLOUD_ACCESS_KEY_SECRET",
    "ALIYUN_ACCESS_KEY_SECRET",
  ])
  if (!accessKeyId || !accessKeySecret) return undefined
  const securityToken = pickString(record, [
    "securityToken",
    "stsToken",
    "SecurityToken",
    "ALIBABA_CLOUD_SECURITY_TOKEN",
  ])
  return { accessKeyId, accessKeySecret, ...(securityToken ? { securityToken } : {}) }
}

function credentialsFromEnv(): AliyunCredentials | undefined {
  const accessKeyId =
    process.env.ALIBABA_CLOUD_ACCESS_KEY_ID?.trim() || process.env.ALIYUN_ACCESS_KEY_ID?.trim()
  const accessKeySecret =
    process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET?.trim() || process.env.ALIYUN_ACCESS_KEY_SECRET?.trim()
  if (!accessKeyId || !accessKeySecret) return undefined
  const securityToken =
    process.env.ALIBABA_CLOUD_SECURITY_TOKEN?.trim() || process.env.ALIYUN_SECURITY_TOKEN?.trim()
  return { accessKeyId, accessKeySecret, ...(securityToken ? { securityToken } : {}) }
}

async function readSecretFile(name: string) {
  try {
    const value = (await readFile(join(homedir(), ".secrets", name), "utf8")).trim()
    return value || undefined
  } catch {
    return undefined
  }
}

async function loadAliyunCredentials(): Promise<AliyunCredentials | undefined> {
  const fromEnv = credentialsFromEnv()
  if (fromEnv) return fromEnv

  const [accessKeyIdFile, accessKeySecretFile, securityTokenFile] = await Promise.all([
    readSecretFile("aliyun-ak"),
    readSecretFile("aliyun-sk"),
    readSecretFile("aliyun-sts-token"),
  ])
  if (accessKeyIdFile && accessKeySecretFile) {
    return {
      accessKeyId: accessKeyIdFile,
      accessKeySecret: accessKeySecretFile,
      ...(securityTokenFile ? { securityToken: securityTokenFile } : {}),
    }
  }

  let raw: string | undefined
  try {
    raw = (await readFile(join(homedir(), ".secrets", "aliyun"), "utf8")).trim()
  } catch {
    return undefined
  }
  if (!raw) return undefined

  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const creds = credentialsFromRecord(parsed as Record<string, unknown>)
      if (creds) return creds
    }
  } catch {
    // allow KEY=value format below
  }

  const record: Record<string, unknown> = {}
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (!match) continue
    let value = match[2].trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    record[match[1]] = value
  }
  return credentialsFromRecord(record)
}

async function mintAlibabaCliTokenWithAksk(creds: AliyunCredentials): Promise<string> {
  const method = "POST"
  const body = ""
  const bodyHash = sha256Hex(body)
  const headers: Record<string, string> = {
    "content-type": "application/json",
    host: ALIBABA_AKSK_TOKEN_HOST,
    "x-acs-action": "GenerateCLIAccessToken",
    "x-acs-content-sha256": bodyHash,
    "x-acs-date": new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    "x-acs-signature-nonce": randomUUID(),
    "x-acs-version": "2026-02-10",
  }
  if (creds.securityToken) headers["x-acs-security-token"] = creds.securityToken

  const signedNames = Object.keys(headers)
    .filter((name) => name === "host" || name === "content-type" || name.startsWith("x-acs-"))
    .sort()
  const canonicalHeaders = signedNames.map((name) => `${name}:${headers[name]}`).join("\n") + "\n"
  const signedHeaders = signedNames.join(";")
  const canonicalRequest = [method, ALIBABA_AKSK_TOKEN_PATH, "", canonicalHeaders, signedHeaders, bodyHash].join(
    "\n",
  )
  const stringToSign = "ACS3-HMAC-SHA256\n" + sha256Hex(canonicalRequest)
  const signature = hmacSha256Hex(creds.accessKeySecret, stringToSign)
  const authorization =
    `ACS3-HMAC-SHA256 Credential=${creds.accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`

  const response = await fetch(`https://${ALIBABA_AKSK_TOKEN_HOST}${ALIBABA_AKSK_TOKEN_PATH}`, {
    method,
    headers: { ...headers, Authorization: authorization },
  })
  const text = await response.text()
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    payload = undefined
  }

  const token = payload ? findString(payload, "cliAccessToken") : undefined
  if (response.ok && token) return token

  const authFailed =
    response.status === 401 ||
    response.status === 403 ||
    /NoPermission|AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch|InvalidSecurityToken|ExpiredSecurityToken|Forbidden|Unauthorized|AuthFailure/i.test(
      text,
    )
  if (authFailed) {
    if (/NoPermission|AccessDenied/i.test(text)) {
      const authAction = /<AuthAction>([^<]*)<\/AuthAction>/i.exec(text)?.[1]?.trim()
      throw new CredentialError("AK/SK permission denied", `add ${authAction || "modelstudio:GenerateCLIAccessToken"}`)
    }
    throw new CredentialError("AK/SK rejected")
  }
  if (!response.ok) throw new Error(`Alibaba auth API ${response.status}`)
  throw new CredentialError("AK/SK rejected")
}

async function getAlibabaCliToken(source: CliTokenSource, force = false) {
  if (!force) {
    if (
      cliTokenCache &&
      cliTokenCache.cacheKey === source.cacheKey &&
      cliTokenCache.expiresAt > Date.now()
    ) {
      return cliTokenCache.token
    }
    if (cliTokenPending && cliTokenPending.cacheKey === source.cacheKey) {
      return cliTokenPending.promise
    }
  } else {
    resetCliTokenCache()
  }

  const promise = source.mint().then((token) => {
    cliTokenCache = { token, cacheKey: source.cacheKey, expiresAt: Date.now() + ALIBABA_TOKEN_CACHE_MS }
    return token
  })
  const pending = { cacheKey: source.cacheKey, promise }
  cliTokenPending = pending
  try {
    return await promise
  } finally {
    if (cliTokenPending === pending) cliTokenPending = undefined
  }
}

function gatewayCredentialError(code: string, errorMsg: string) {
  if (/NotAuthorised|NotAuthorized/i.test(code)) {
    return new CredentialError("AK/SK not in Bailian workspace", "join workspace in Bailian console")
  }
  if (/NoPermission|AccessDenied/i.test(code)) {
    let policies: string[] = []
    try {
      const parsed = JSON.parse(errorMsg) as { authorityPolicies?: unknown }
      if (Array.isArray(parsed.authorityPolicies)) {
        policies = parsed.authorityPolicies.filter((item): item is string => typeof item === "string")
      }
    } catch {
      // keep the generic hint
    }
    return new CredentialError(
      "Bailian permission denied",
      policies.length ? `grant ${policies.join(", ")} in Bailian console` : "check Bailian account permissions",
    )
  }
}

async function requestAlibabaGateway(api: string, data: Record<string, unknown> | undefined, cliToken: string) {
  const query = new URLSearchParams({
    action: "BroadScopeAspnGateway",
    product: "sfm_bailian",
    api,
  })
  const params = {
    Api: api,
    V: "1.0",
    Data: {
      ...(data ?? {}),
      cornerstoneParam: {
        protocol: "V2",
        console: "ONE_CONSOLE",
        productCode: "p_efm",
        switchUserType: 3,
        consoleSite: "BAILIAN_ALIYUN",
      },
    },
  }
  const body = new URLSearchParams({
    params: JSON.stringify(params),
    region: "cn-beijing",
  })

  const response = await fetch(`${ALIBABA_BAILIAN_GATEWAY_URL}/cli/api.json?${query}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Bearer ${cliToken}`,
    },
    body,
  })

  const text = await response.text()
  if (response.status === 401 || response.status === 403) throw new GatewayLoginError("gateway login required")
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error(`Alibaba API ${response.status}`)
  }
  if (alibabaLoginError(payload)) throw new GatewayLoginError("gateway login required")
  if (!response.ok) throw new Error(`Alibaba API ${response.status}`)

  const root = payload as Record<string, unknown>
  if (root.successResponse === false) {
    if (alibabaLoginError(root)) throw new GatewayLoginError("gateway login required")
    throw new Error(typeof root.message === "string" ? root.message : "Alibaba gateway rejected the request")
  }

  const envelope = root.data as Record<string, unknown> | undefined
  if (envelope?.success === false) {
    if (alibabaLoginError(envelope)) throw new GatewayLoginError("gateway login required")
    const code = typeof envelope.errorCode === "string" ? envelope.errorCode : "Alibaba gateway error"
    const errorMsg = typeof envelope.errorMsg === "string" ? envelope.errorMsg : ""
    const credentialError = gatewayCredentialError(code, errorMsg)
    if (credentialError) throw credentialError
    throw new Error(code)
  }

  const dataV2 = envelope?.DataV2 as Record<string, unknown> | undefined
  const ret = dataV2?.ret
  if (Array.isArray(ret) && typeof ret[0] === "string" && !ret[0].startsWith("SUCCESS::")) {
    throw new Error(ret[0])
  }

  const business = (dataV2?.data ?? envelope?.data) as Record<string, unknown> | undefined
  if (business && typeof business === "object") {
    if (business.success === false) {
      const code = typeof business.code === "string" ? business.code : "SUCCESS"
      if (alibabaLoginError(business)) throw new GatewayLoginError("gateway login required")
      const errorMsg = typeof business.msg === "string" ? business.msg : ""
      const credentialError = gatewayCredentialError(code, errorMsg)
      if (credentialError) throw credentialError
      throw new Error(code)
    }
    if ("data" in business) return business.data
  }
  return business
}

async function callAlibabaGateway<T>(
  api: string,
  data: Record<string, unknown> | undefined,
  source: CliTokenSource,
): Promise<T> {
  let forceFresh = false
  for (let attempt = 0; attempt < 3; attempt++) {
    const cliToken = await getAlibabaCliToken(source, forceFresh)
    try {
      return (await requestAlibabaGateway(api, data, cliToken)) as T
    } catch (error) {
      if (error instanceof GatewayLoginError) {
        if (attempt > 0) forceFresh = true
        await sleep(250 * (attempt + 1))
        continue
      }
      throw error
    }
  }
  throw new CredentialError("AK/SK session unavailable", "check workspace and RAM policy")
}

async function resolveAlibabaTokenSource(): Promise<CliTokenSource | undefined> {
  const creds = await loadAliyunCredentials()
  if (!creds) return undefined
  const fingerprint = sha256Hex(`${creds.accessKeyId}:${creds.accessKeySecret}:${creds.securityToken ?? ""}`)
  return {
    cacheKey: `ak:${fingerprint}`,
    mint: () => mintAlibabaCliTokenWithAksk(creds),
  }
}

async function fetchAlibabaPlanLines(): Promise<string[]> {
  const source = await resolveAlibabaTokenSource()
  if (!source) throw new NotConfiguredError("not configured")

  const subscription = await callAlibabaGateway<AlibabaSubscription>(
    ALIBABA_PLAN_APIS.subscription,
    { commodityCode: ALIBABA_SOLO_COMMODITY },
    source,
  )
  const quotaConfig = await callAlibabaGateway<AlibabaQuotaConfig>(
    ALIBABA_PLAN_APIS.quotaConfig,
    undefined,
    source,
  )
  const usage = await callAlibabaGateway<AlibabaUsage>(ALIBABA_PLAN_APIS.usage, undefined, source)

  if (!subscription || subscription.status !== "VALID" || !subscription.specCode) {
    return ["no active plan"]
  }

  const specCode = subscription.specCode
  const planName = PLAN_NAMES[specCode] ?? specCode.replaceAll("_", " ").replace(/\b\w/g, (char) => char.toUpperCase())
  const remainingDays =
    typeof subscription.remainingDays === "number"
      ? subscription.remainingDays
      : typeof subscription.endTime === "number"
        ? Math.max(0, Math.ceil((subscription.endTime - Date.now()) / 86_400_000))
        : undefined

  const windows = [
    {
      label: "monthly",
      configKey: "monthly",
      percentage: usage?.per1MonthPercentage,
      resetTime: usage?.per1MonthResetTime,
    },
    {
      label: "weekly",
      configKey: "weekly",
      percentage: usage?.per1WeekPercentage,
      resetTime: usage?.per1WeekResetTime,
    },
    {
      label: "5-hour",
      configKey: "five_hour",
      percentage: usage?.per5HourPercentage,
      resetTime: usage?.per5HourResetTime,
    },
  ] as const
  const active = windows.find((window) => typeof window.percentage === "number" && Number.isFinite(window.percentage))

  const lines: string[] = [`${planName}${remainingDays === undefined ? "" : ` · ${remainingDays}d left`}`]
  if (!active) {
    lines.push("usage unavailable")
    return lines
  }

  const ratio = Math.min(1, Math.max(0, active.percentage as number))
  const percent = formatPercent(ratio * 100)
  const total = active.configKey ? quotaConfig?.[specCode]?.[active.configKey] : undefined
  if (typeof total === "number" && Number.isFinite(total) && total > 0) {
    lines.push(`${percent}% used · ${formatNumber(total * ratio)} / ${formatNumber(total)} Credits`)
  } else {
    lines.push(`${percent}% used · ${active.label}`)
  }
  if (typeof active.resetTime === "number" && active.resetTime > 0) {
    lines.push(`Resets ${formatDate(active.resetTime)}`)
  }
  return lines
}

export function AlibabaTokenPlanUsage(props: { context: Plugin.Context }) {
  const context = props.context
  const theme = context.theme
  const [lines, setLines] = createSignal<string[]>(["loading…"])

  createEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setInterval> | undefined
    let lastGood: string[] | undefined

    const refresh = async () => {
      try {
        const next = await fetchAlibabaPlanLines()
        if (cancelled) return
        lastGood = next
        setLines(next)
      } catch (error) {
        if (cancelled) return
        if (error instanceof NotConfiguredError) {
          setLines(["AK/SK not configured", "set ~/.secrets/aliyun-ak/sk"])
        } else if (error instanceof CredentialError) {
          setLines([error.message, error.hint])
        } else if (lastGood) {
          setLines(lastGood)
        } else {
          setLines(["unavailable"])
        }
      }
    }

    void refresh()
    timer = setInterval(() => void refresh(), ALIBABA_REFRESH_MS)

    onCleanup(() => {
      cancelled = true
      if (timer) clearInterval(timer)
    })
  })

  return (
    <box>
      <text fg={theme.text.base}>
        <b>Alibaba Token Plan</b>
      </text>
      <For each={lines()}>{(line) => <text fg={theme.text.muted}>{line}</text>}</For>
    </box>
  )
}
