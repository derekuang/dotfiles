import type { Plugin } from "@opencode/plugin/tui"
import { createEffect, createSignal, For, onCleanup } from "solid-js"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

const DEEPSEEK_BALANCE_URL = "https://api.deepseek.com/user/balance"
const DEEPSEEK_REFRESH_MS = 10_000

type BalanceResponse = {
  is_available: boolean
  balance_infos: Array<{
    currency: string
    total_balance: string
  }>
}

async function credentialKey(context: Plugin.Context, integrationID: string) {
  try {
    const credentials = await context.client.credential.list()
    const credential = credentials.find((item) => item.active && item.integrationID === integrationID)
    if (credential?.value.type === "key") return credential.value.key
  } catch {
    // fall back to secret files below
  }
}

async function fetchDeepSeekBalance(context: Plugin.Context): Promise<string> {
  let key = await credentialKey(context, "deepseek")
  if (!key) {
    try {
      key = (await readFile(join(homedir(), ".secrets", "deepseek"), "utf8")).trim()
    } catch {
      key = undefined
    }
  }
  if (!key) throw new Error("DeepSeek credentials unavailable")

  const response = await fetch(DEEPSEEK_BALANCE_URL, {
    headers: { Authorization: `Bearer ${key}` },
  })
  if (!response.ok) throw new Error(`DeepSeek API ${response.status}`)

  const data = (await response.json()) as BalanceResponse
  const info = data.balance_infos?.find((item) => item.currency === "CNY") ?? data.balance_infos?.[0]
  if (!info) return "unavailable"
  const symbol = info.currency === "CNY" ? "¥" : `${info.currency} `
  return `${symbol}${info.total_balance} balance`
}

export function DeepSeekUsage(props: { context: Plugin.Context }) {
  const context = props.context
  const theme = context.theme
  const [lines, setLines] = createSignal<string[]>(["loading…"])

  createEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setInterval> | undefined
    let lastGood: string[] | undefined

    const refresh = async () => {
      try {
        const next = [await fetchDeepSeekBalance(context)]
        if (cancelled) return
        lastGood = next
        setLines(next)
      } catch {
        if (cancelled) return
        if (lastGood) setLines(lastGood)
        else setLines(["unavailable"])
      }
    }

    void refresh()
    timer = setInterval(() => void refresh(), DEEPSEEK_REFRESH_MS)

    onCleanup(() => {
      cancelled = true
      if (timer) clearInterval(timer)
    })
  })

  return (
    <box>
      <text fg={theme.text.base}>
        <b>DeepSeek</b>
      </text>
      <For each={lines()}>{(line) => <text fg={theme.text.muted}>{line}</text>}</For>
    </box>
  )
}
