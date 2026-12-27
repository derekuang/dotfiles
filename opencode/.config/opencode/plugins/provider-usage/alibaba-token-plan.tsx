import type { Plugin } from "@opencode/plugin/tui"
import { createEffect, createSignal, For, onCleanup } from "solid-js"
import { spawn } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"

const ALIBABA_AUTH_URL = "https://t.qianwenai.com"
const ALIBABA_API_URL = "https://cli.qianwenai.com"
const ALIBABA_CS_DATA_URL = "https://cs-data.qianwenai.com"
const ALIBABA_USER_AGENT = "qianwen-cli/1.15.0"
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

export type AlibabaAuthState = {
  alibabaAccessToken: string
  alibabaExpiresAt: string
  alibabaUser: string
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

class AuthError extends Error {}
class GatewayLoginError extends Error {}

let cliTokenCache: { token: string; accessToken: string; expiresAt: number } | undefined
let cliTokenPending: Promise<string> | undefined

export function resetAlibabaAuthCache() {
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

async function mintAlibabaCliToken(accessToken: string, force = false) {
  if (!force) {
    if (
      cliTokenCache &&
      cliTokenCache.accessToken === accessToken &&
      cliTokenCache.expiresAt > Date.now()
    ) {
      return cliTokenCache.token
    }
    if (cliTokenPending) return cliTokenPending
  } else {
    resetAlibabaAuthCache()
  }

  const task = (async () => {
    const response = await fetch(`${ALIBABA_API_URL}/data/v2/api.json`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": ALIBABA_USER_AGENT,
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        product: "ModelStudioRegional",
        action: "GenerateCLIAccessToken",
        region: "cn-beijing",
        params: {},
        version: "2026-02-10",
      }),
    })

    const text = await response.text()
    if (response.status === 401 || response.status === 403) throw new AuthError("session expired")
    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch {
      throw new Error(`Alibaba auth API ${response.status}`)
    }
    if (!response.ok || alibabaLoginError(payload)) throw new AuthError("session expired")

    const token = findString(payload, "cliAccessToken")
    if (!token) throw new AuthError("session expired")
    cliTokenCache = { token, accessToken, expiresAt: Date.now() + ALIBABA_TOKEN_CACHE_MS }
    return token
  })()

  cliTokenPending = task
  try {
    return await task
  } finally {
    if (cliTokenPending === task) cliTokenPending = undefined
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
        consoleSite: "QIANWENAI",
      },
    },
  }
  const body = new URLSearchParams({
    params: JSON.stringify(params),
    region: "cn-beijing",
  })

  const response = await fetch(`${ALIBABA_CS_DATA_URL}/cli/api.json?${query}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": ALIBABA_USER_AGENT,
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
      if (alibabaLoginError(business)) throw new GatewayLoginError("gateway login required")
      const code = typeof business.code === "string" ? business.code : "Alibaba API error"
      throw new Error(code)
    }
    if ("data" in business) return business.data
  }
  return business
}

async function callAlibabaGateway<T>(
  api: string,
  data: Record<string, unknown> | undefined,
  accessToken: string,
): Promise<T> {
  let forceFresh = false
  for (let attempt = 0; attempt < 3; attempt++) {
    const cliToken = await mintAlibabaCliToken(accessToken, forceFresh)
    try {
      return (await requestAlibabaGateway(api, data, cliToken)) as T
    } catch (error) {
      if (error instanceof GatewayLoginError) {
        if (attempt > 0) forceFresh = true
        await sleep(250 * (attempt + 1))
        continue
      }
      if (error instanceof AuthError && attempt === 0) {
        forceFresh = true
        continue
      }
      throw error
    }
  }
  throw new AuthError("session expired")
}

async function fetchAlibabaPlanLines(accessToken: string): Promise<string[]> {
  const subscription = await callAlibabaGateway<AlibabaSubscription>(
    ALIBABA_PLAN_APIS.subscription,
    { commodityCode: ALIBABA_SOLO_COMMODITY },
    accessToken,
  )
  const quotaConfig = await callAlibabaGateway<AlibabaQuotaConfig>(
    ALIBABA_PLAN_APIS.quotaConfig,
    undefined,
    accessToken,
  )
  const usage = await callAlibabaGateway<AlibabaUsage>(ALIBABA_PLAN_APIS.usage, undefined, accessToken)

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

export function AlibabaTokenPlanUsage(props: { context: Plugin.Context; auth: AlibabaAuthState }) {
  const context = props.context
  const theme = context.theme
  const [lines, setLines] = createSignal<string[]>(["loading…"])

  createEffect(() => {
    const accessToken = props.auth.alibabaAccessToken
    let cancelled = false
    let timer: ReturnType<typeof setInterval> | undefined
    let lastGood: string[] | undefined

    if (!accessToken) {
      setLines(["not signed in", "run /provider-usage-login"])
      return
    }

    setLines(["loading…"])

    const refresh = async () => {
      try {
        const next = await fetchAlibabaPlanLines(accessToken)
        if (cancelled) return
        lastGood = next
        setLines(next)
      } catch (error) {
        if (cancelled) return
        if (error instanceof AuthError) {
          setLines(["session expired", "run /provider-usage-login"])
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

function openBrowser(url: string) {
  try {
    let command = "xdg-open"
    let args = [url]
    if (process.platform === "darwin") command = "open"
    if (process.platform === "win32") {
      command = "cmd"
      args = ["/c", "start", "", url]
    }
    const child = spawn(command, args, { detached: true, stdio: "ignore" })
    child.on("error", () => {})
    child.unref()
  } catch {
    // the dialog also shows the URL
  }
}

async function postAlibabaAuth(path: string, params: URLSearchParams) {
  const response = await fetch(`${ALIBABA_AUTH_URL}${path}?${params}`, {
    method: "POST",
    headers: { "User-Agent": ALIBABA_USER_AGENT, Accept: "application/json" },
  })
  const text = await response.text()
  let payload: Record<string, any> | undefined
  try {
    payload = JSON.parse(text)
  } catch {
    payload = undefined
  }
  return { response, text, payload }
}

export async function beginAlibabaDeviceLogin(context: Plugin.Context) {
  const verifier = randomBytes(32).toString("base64url")
  const challenge = createHash("sha256").update(verifier).digest("base64url")
  const clientID = randomUUID()

  const code = await postAlibabaAuth(
    "/cli/device/code",
    new URLSearchParams({
      client_id: clientID,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }),
  )
  if (!code.response.ok || code.payload?.Success !== true || !code.payload?.Data) {
    throw new Error(code.payload?.message ?? `Alibaba sign-in failed (${code.response.status})`)
  }
  const data = code.payload.Data as Record<string, unknown>
  if (typeof data.Token !== "string" || typeof data.VerificationUrl !== "string") {
    throw new Error("Alibaba sign-in returned an invalid response")
  }

  const token = data.Token
  const url = data.VerificationUrl
  const expiresIn = typeof data.ExpiresIn === "number" ? data.ExpiresIn : 300
  let interval = (typeof data.Interval === "number" ? data.Interval : 5) * 1000
  const deadline = Date.now() + expiresIn * 1000

  openBrowser(url)
  void context.ui.dialog
    .alert({
      title: "Sign in to Alibaba Token Plan",
      message: `Approve the sign-in in your browser, or open this URL:\n\n${url}\n\nWaiting for authorization…`,
    })
    .catch(() => {})

  try {
    while (Date.now() < deadline) {
      await sleep(Math.max(1000, interval))
      const poll = await postAlibabaAuth(
        "/cli/device/token",
        new URLSearchParams({ client_id: clientID, token, code_verifier: verifier }),
      )
      if (!poll.response.ok) {
        if (/expired/i.test(poll.text)) throw new Error("sign-in code expired")
        if (/access_denied/i.test(poll.text)) throw new Error("sign-in was denied")
        if (/slow_down/i.test(poll.text)) {
          interval += 2000
          continue
        }
        throw new Error(`Alibaba sign-in failed (${poll.response.status})`)
      }

      const payload = poll.payload
      const status = String(payload?.Data?.Status ?? payload?.status ?? "authorization_pending").toLowerCase()
      if (status === "slow_down") {
        interval += 2000
        continue
      }
      if (status === "expired_token") throw new Error("sign-in code expired")
      if (status === "access_denied") throw new Error("sign-in was denied")
      if (status !== "complete") continue

      const credentials = payload?.Data?.Credentials ?? payload?.credentials
      const accessToken = credentials?.AccessToken ?? credentials?.access_token
      if (typeof accessToken !== "string" || !accessToken) {
        throw new Error("Alibaba sign-in returned no access token")
      }
      const user = credentials?.User ?? credentials?.user
      const expiresAt = credentials?.ExpireTime ?? credentials?.expire_time ?? ""
      const identity = [user?.Email, user?.AliyunId, user?.Organization, user?.email, user?.aliyunId, user?.organization]
        .find((value): value is string => typeof value === "string" && value.length > 0)
      return { accessToken, expiresAt: typeof expiresAt === "string" ? expiresAt : "", identity: identity ?? "" }
    }
    throw new Error("sign-in timed out")
  } finally {
    context.ui.dialog.clear()
  }
}
