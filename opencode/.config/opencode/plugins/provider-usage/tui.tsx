import { Plugin } from "@opencode/plugin/tui"
import { createMemo, Show } from "solid-js"
import { DeepSeekUsage } from "./deepseek"
import {
  AlibabaTokenPlanUsage,
  beginAlibabaDeviceLogin,
  resetAlibabaAuthCache,
  type AlibabaAuthState,
} from "./alibaba-token-plan"

type ProviderKey = "deepseek" | "alibaba-token-plan"

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function providerKeyOf(context: Plugin.Context): ProviderKey | undefined {
  const current = context.ui.model.current()
  if (!current) return undefined
  if (current.providerID === "deepseek" || current.providerID.startsWith("deepseek-")) return "deepseek"
  if (current.providerID === "alibaba-token-plan" || current.providerID.startsWith("alibaba-token-plan-")) {
    return "alibaba-token-plan"
  }
  return undefined
}

function ProviderUsageRouter(props: { context: Plugin.Context; auth: AlibabaAuthState }) {
  const providerKey = createMemo(() => providerKeyOf(props.context))

  return (
    <Show when={providerKey()} keyed>
      {(key) =>
        key === "deepseek" ? (
          <DeepSeekUsage context={props.context} />
        ) : (
          <AlibabaTokenPlanUsage context={props.context} auth={props.auth} />
        )
      }
    </Show>
  )
}

export default Plugin.define({
  id: "provider-usage",
  setup(context) {
    const [auth, setAuth] = context.storage.store<AlibabaAuthState>("provider-usage", {
      initial: { alibabaAccessToken: "", alibabaExpiresAt: "", alibabaUser: "" },
    })

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "provider-usage.login",
          title: "Sign in to Alibaba Token Plan",
          description: "Authorize the sidebar plan usage display",
          group: "Provider Usage",
          palette: true,
          slash: { name: "provider-usage-login" },
          async run() {
            try {
              const result = await beginAlibabaDeviceLogin(context)
              resetAlibabaAuthCache()
              await setAuth((draft) => {
                draft.alibabaAccessToken = result.accessToken
                draft.alibabaExpiresAt = result.expiresAt
                draft.alibabaUser = result.identity
              })
              context.ui.toast.show({
                message: result.identity ? `Signed in as ${result.identity}` : "Signed in to Alibaba Token Plan",
                variant: "success",
                duration: 4000,
              })
            } catch (error) {
              context.ui.toast.show({ message: errorMessage(error), variant: "error", duration: 6000 })
            }
          },
        },
        {
          id: "provider-usage.logout",
          title: "Sign out of Alibaba Token Plan",
          description: "Remove the stored Alibaba Token Plan sign-in",
          group: "Provider Usage",
          palette: true,
          slash: { name: "provider-usage-logout" },
          async run() {
            resetAlibabaAuthCache()
            await setAuth((draft) => {
              draft.alibabaAccessToken = ""
              draft.alibabaExpiresAt = ""
              draft.alibabaUser = ""
            })
            context.ui.toast.show({ message: "Signed out of Alibaba Token Plan", variant: "success", duration: 3000 })
          },
        },
      ],
    }))

    context.ui.slot({
      append: "sidebar.content",
      render: () => <ProviderUsageRouter context={context} auth={auth} />,
    })
  },
})
