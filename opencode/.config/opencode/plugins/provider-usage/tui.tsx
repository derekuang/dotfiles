import { Plugin } from "@opencode/plugin/tui"
import { createMemo, Show } from "solid-js"
import { DeepSeekUsage } from "./deepseek"
import { AlibabaTokenPlanUsage } from "./alibaba-token-plan"

type ProviderKey = "deepseek" | "alibaba-token-plan"

function providerKeyOf(context: Plugin.Context): ProviderKey | undefined {
  const current = context.ui.model.current()
  if (!current) return undefined
  if (current.providerID === "deepseek" || current.providerID.startsWith("deepseek-")) return "deepseek"
  if (current.providerID === "alibaba-token-plan" || current.providerID.startsWith("alibaba-token-plan-")) {
    return "alibaba-token-plan"
  }
  return undefined
}

function ProviderUsageRouter(props: { context: Plugin.Context }) {
  const providerKey = createMemo(() => providerKeyOf(props.context))

  return (
    <Show when={providerKey()} keyed>
      {(key) =>
        key === "deepseek" ? (
          <DeepSeekUsage context={props.context} />
        ) : (
          <AlibabaTokenPlanUsage context={props.context} />
        )
      }
    </Show>
  )
}

export default Plugin.define({
  id: "provider-usage",
  setup(context) {
    context.ui.slot({
      append: "sidebar.content",
      render: () => <ProviderUsageRouter context={context} />,
    })
  },
})
