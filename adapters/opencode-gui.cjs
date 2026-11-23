// Desktop GUI entry for OpenCode Desktop (Electron).
// The host evaluates this file as CommonJS text; no bundled dependencies.
const { Plugin, Slot } = require("@opencode/plugin/gui")
const { Rpc } = require("@opencode/plugin/rpc")
const { createEffect, createSignal, onCleanup } = require("solid-js")

// Mirrored contract matching adapters/opencode-rpc.ts
const GATE_RPC_ID = "guardrails-md-gate"
const stateSchema = {
  type: "object",
  properties: { enabled: { type: "boolean" } },
  required: ["enabled"],
  additionalProperties: false,
}
const noneSchema = { type: "object", additionalProperties: false }

const GateRpc = Rpc.define({
  id: GATE_RPC_ID,
  methods: {
    status: { input: noneSchema, output: stateSchema },
    setEnabled: { input: stateSchema, output: stateSchema },
  },
  events: {
    changed: { schema: stateSchema },
  },
})

module.exports = {
  default: Plugin.define({
    setup(ctx) {
      ctx.add(Slot, {
        at: "session.header",
        order: 10,
        render: (props) => {
          const [enabled, setEnabled] = createSignal(null)
          const [busy, setBusy] = createSignal(false)
          let toggle = () => {}

          const button = document.createElement("button")
          button.type = "button"
          button.className = "text-12-regular whitespace-nowrap cursor-pointer flex items-center gap-1.5 px-2 py-0.5 rounded"
          button.onclick = () => toggle()

          createEffect(() => {
            const state = enabled()
            const isBusy = busy()
            button.disabled = state === null || isBusy

            if (state === null) {
              button.textContent = "⛨ gate: ..."
              button.style.color = "var(--text-weak, #888)"
              button.title = "Guardrails gate status: connecting or unavailable."
            } else if (state) {
              button.textContent = "⛨ gate on"
              button.style.color = "var(--text-feedback-success, #3fb950)"
              button.title = "Guardrails gate: ON (bash judging active).\nClick to disable for this session/location."
            } else {
              button.textContent = "⚠ gate off"
              button.style.color = "var(--text-feedback-warning, #d29922)"
              button.title = "Guardrails gate: OFF (shell commands run unjudged).\nClick to enable."
            }
          })

          createEffect(() => {
            const session = props.session
            const location = session && session.location
            const server = session && session.server
            const connected = server && server.connected
            const client = server && server.client
            const activeView = props.active

            setEnabled(null)
            setBusy(false)
            toggle = () => {}

            if (!location || !connected || !client || !activeView) return

            let active = true
            let version = 0
            let pending = false
            const rpc = client.rpc(GateRpc)

            toggle = async () => {
              if (!active || busy() || enabled() === null) return
              const target = !enabled()

              if (!target) {
                // Confirm before turning off, matching TUI behavior
                const confirmed = ctx.dialogs
                  ? await ctx.dialogs.confirm({
                      title: "Disable the guardrails gate?",
                      description:
                        "Shell commands in this project will run without the decision model until you " +
                        "turn it back on or opencode restarts. Protected files stay protected.",
                      confirm: "Disable",
                      cancel: "Keep on",
                      danger: true,
                    })
                  : true
                if (!confirmed || !active) return
              }

              setBusy(true)
              const started = ++version
              try {
                const res = await rpc.setEnabled({ enabled: target }, { location, signal: AbortSignal.timeout(8000) })
                if (active && version === started) {
                  version++
                  setEnabled(res.enabled)
                  if (ctx.toast) {
                    ctx.toast.show({
                      title: "Guardrails gate",
                      description: res.enabled ? "On — shell commands are judged again." : "Off — shell commands run unjudged.",
                      variant: res.enabled ? "success" : "warning",
                    })
                  }
                }
              } catch (err) {
                if (active && version === started) {
                  version++
                  if (ctx.toast) {
                    ctx.toast.show({
                      title: "Guardrails gate",
                      description: `Could not reach the gate: ${String(err && err.message ? err.message : err)}`,
                      variant: "error",
                    })
                  }
                }
              } finally {
                if (active) setBusy(false)
              }
            }

            const unsubscribe = rpc.events.on("changed", (event) => {
              if (!active) return
              if (event.location && location && event.location.directory && location.directory && event.location.directory !== location.directory) return
              version++
              if (event.data && typeof event.data.enabled === "boolean") {
                setEnabled(event.data.enabled)
              }
            })

            const refresh = async () => {
              if (pending) return
              pending = true
              const started = version
              try {
                const res = await rpc.status({}, { location, signal: AbortSignal.timeout(8000) })
                if (active && version === started && res && typeof res.enabled === "boolean") {
                  setEnabled(res.enabled)
                }
              } catch {
                // Keep current state on transient failure
              } finally {
                pending = false
              }
            }

            void refresh()
            const timer = setInterval(refresh, 15000)

            onCleanup(() => {
              active = false
              toggle = () => {}
              clearInterval(timer)
              unsubscribe()
            })
          })

          return button
        },
      })
    },
  }),
}
