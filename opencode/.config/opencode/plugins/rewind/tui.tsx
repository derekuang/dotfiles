import { Plugin } from "@opencode/plugin/tui"

type UserMessage = {
  id: string
  time: { created: number }
  text: string
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

async function listUserMessages(context: Plugin.Context, sessionID: string) {
  const messages: UserMessage[] = []
  let cursor: string | undefined
  do {
    const page = await context.client.message.list({
      sessionID,
      type: "user",
      order: cursor ? undefined : "desc",
      limit: 200,
      cursor,
    })
    for (const message of page.data) {
      if (message.type === "user") messages.push(message)
    }
    cursor = page.cursor.next ?? undefined
  } while (cursor)

  const boundary = context.data.session.get(sessionID)?.revert?.messageID
  if (!boundary) return messages
  const index = messages.findIndex((message) => message.id === boundary)
  return index === -1 ? messages : messages.slice(index + 1)
}

export default Plugin.define({
  id: "rewind",
  setup(context) {
    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "session.rewind",
          title: "Rewind conversation",
          description: "Revert conversation messages without reverting file changes",
          group: "Session",
          palette: true,
          slash: { name: "rewind" },
          async run() {
            const route = context.ui.router.current()
            if (route.type !== "session") {
              context.ui.toast.show({ message: "Open a session first", variant: "warning", duration: 3000 })
              return
            }
            const sessionID = route.sessionID

            let messages: UserMessage[]
            try {
              messages = await listUserMessages(context, sessionID)
            } catch (error) {
              context.ui.toast.show({ message: errorMessage(error), variant: "error", duration: 5000 })
              return
            }
            if (messages.length === 0) {
              context.ui.toast.show({ message: "No messages to rewind", variant: "warning", duration: 3000 })
              return
            }

            const messageID = await context.ui.dialog.select({
              title: "Rewind conversation",
              placeholder: "Search messages",
              options: messages.map((message) => ({
                title: message.text.replace(/\n/g, " ").trim() || "(empty message)",
                value: message.id,
                footer: new Date(message.time.created).toLocaleTimeString(undefined, { timeStyle: "short" }),
              })),
            })
            if (!messageID) return

            try {
              await context.client.session.revert.stage({ sessionID, messageID, files: false })
              context.ui.toast.show({
                message: "Conversation rewound; file changes kept",
                variant: "success",
                duration: 3000,
              })
            } catch (error) {
              context.ui.toast.show({ message: errorMessage(error), variant: "error", duration: 5000 })
            }
          },
        },
      ],
    }))
  },
})
