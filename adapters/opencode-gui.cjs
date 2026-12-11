// Desktop GUI entry for OpenCode Desktop (Electron).
// The host evaluates this file as CommonJS text; no bundled dependencies.
//
// Mirrors the TUI indicator (adapters/opencode-tui.ts): ⛨ judging, ⚠ a choice
// not to judge, ⊘ it cannot judge. The server part owns the state; this file
// only asks it over the GateRpc contract and mirrors the answer. The contract
// is duplicated here by hand because the host loads this file as plain CommonJS
// with no bundler and no import of the package's own modules — change
// adapters/opencode-rpc.ts and change this too.
//
// The /guardrails slash command lives in the server part (adapters/opencode.ts)
// as a ctx.command.transform registration: server commands reach every
// client's / menu, GUI plugin bundles only reach clients that render them.
//
// Off is a full disable of this plugin — no judging, no protected-file checks —
// and a click always offers it, even when the endpoint is down or the
// configuration is broken: the human must always have a way out.
const { Plugin, Slot } = require("@opencode/plugin/gui")
const { Rpc } = require("@opencode/plugin/rpc")
const { createEffect, createSignal, onCleanup } = require("solid-js")

// Mirrored contract matching adapters/opencode-rpc.ts
const GATE_RPC_ID = "guardrails-md-gate"
const stateSchema = {
  type: "object",
  properties: {
    enabled: { type: "boolean" },
    health: {
      type: "object",
      properties: {
        state: { type: "string", enum: ["ok", "error", "unconfigured", "disabled"] },
        detail: { type: "string" },
        at: { type: "number" },
        failures: { type: "number" },
      },
      required: ["state", "at"],
      additionalProperties: false,
    },
  },
  required: ["enabled"],
  additionalProperties: false,
}
const switchSchema = {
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
    setEnabled: { input: switchSchema, output: stateSchema },
    check: { input: noneSchema, output: stateSchema },
  },
  events: {
    changed: { schema: stateSchema },
  },
})

const MISS_LIMIT = 3
const CONNECTING = "⛨ gate: ..."

function formatAgo(at) {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (seconds < 90) return `${seconds}s ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 90) return `${minutes}min ago`
  return `${Math.round(minutes / 60)}h ago`
}

// Same table as indicatorFor() in adapters/opencode-tui.ts.
function indicatorFor(view) {
  if (view.missed >= MISS_LIMIT) {
    return {
      label: "⊘ gate: no server",
      tone: "muted",
      hint: `opencode has not answered the gate's status in ${view.missed} tries.\nClick to ask again.`,
    }
  }
  const health = view.health
  // A human decision before any fault: the switch says what this plugin does,
  // the endpoint only says what it would do if it were asked.
  if (health && health.state === "disabled") {
    return {
      label: "⚠ gate off",
      tone: "warn",
      hint: "SYSTEMONE_GATE=off — the gate is inactive for this process.\nThe switch here cannot change that.",
    }
  }
  if (!view.enabled) {
    const fault =
      health && (health.state === "unconfigured" || health.state === "error")
        ? `\nThe endpoint also reports: ${health.detail || health.state}.`
        : ""
    return {
      label: "⚠ gate off",
      tone: "warn",
      hint: `Nothing is judged and protected files are not checked in this project.\nClick to turn the gate back on.${fault}`,
    }
  }
  if (health && health.state === "unconfigured") {
    return {
      label: "⊘ gate: no config",
      tone: "error",
      hint: `${health.detail || "Endpoint not configured"}.\nEvery shell command is blocked until the operator sets them.\nClick to turn the gate off instead.`,
    }
  }
  if (health && health.state === "error") {
    const failures = health.failures > 1 ? ` (${health.failures} in a row)` : ""
    return {
      label: "⊘ gate error",
      tone: "error",
      hint: `${health.detail || "endpoint unreachable"}${failures}, ${formatAgo(health.at)}.\nShell commands are blocked (fail-closed). Click to turn the gate off.`,
    }
  }
  return {
    label: "⛨ gate on",
    tone: "ok",
    hint: "Shell commands are judged before they run.\nClick to turn the gate off for this project.",
  }
}

// The app's own tokens, with the palette's usual colors as fallbacks: the
// Desktop extension API is experimental and the token names can move.
const TONE_COLOR = {
  ok: "var(--text-feedback-success, #3fb950)",
  warn: "var(--text-feedback-warning, #d29922)",
  error: "var(--text-feedback-error, #f85149)",
  muted: "var(--text-muted, #8b949e)",
}

function toast(ctx, title, description, variant) {
  if (!ctx.toast) return
  // ToastOptions.variant is "default" | "success" | "error" | "loading": there
  // is no warning tone here, unlike the TUI.
  ctx.toast.show({ title, description, variant: variant ?? "default" })
}

module.exports = {
  default: Plugin.define({
    setup(ctx) {
      ctx.add(Slot, {
        at: "session.header",
        order: 10,
        render: (props) => {
          // enabled stays null until the server answers: unknown is not healthy.
          const [view, setView] = createSignal({ enabled: null, health: null, missed: 0 })
          const [busy, setBusy] = createSignal(false)
          let toggle = () => {}

          const button = document.createElement("button")
          button.type = "button"
          button.className = "text-12-regular whitespace-nowrap cursor-pointer flex items-center gap-1.5 px-2 py-0.5 rounded"
          button.onclick = () => toggle()

          createEffect(() => {
            const current = view()
            const connecting = current.enabled === null && current.missed < MISS_LIMIT
            button.disabled = connecting || busy()

            if (connecting) {
              button.textContent = CONNECTING
              button.style.color = "var(--text-weak, #888)"
              button.title = "Guardrails gate status: connecting or unavailable."
              return
            }
            const indicator = indicatorFor(current)
            button.textContent = indicator.label
            button.style.color = TONE_COLOR[indicator.tone]
            button.title = indicator.hint
          })

          createEffect(() => {
            const session = props.session
            const location = session && session.location
            const server = session && session.server
            const connected = server && server.connected
            const client = server && server.client
            const activeView = props.active

            setView({ enabled: null, health: null, missed: 0 })
            setBusy(false)
            toggle = () => {}

            if (!location || !connected || !client || !activeView) return

            let active = true
            let version = 0
            const rpc = client.rpc(GateRpc)

            const mirror = (next) =>
              setView({ enabled: next.enabled, health: next.health ?? null, missed: 0 })

            async function refresh() {
              try {
                const res = await rpc.status({}, { location, signal: AbortSignal.timeout(8000) })
                if (active) mirror(res)
              } catch {
                // opencode itself stopped answering. Keep counting so the
                // indicator stops claiming a state it can no longer know.
                const current = view()
                if (active) setView({ enabled: current.enabled, health: current.health, missed: current.missed + 1 })
              }
            }

            // A click always means the same thing in every state the human can
            // reach: toggle the gate. Even a broken endpoint or a missing
            // configuration must leave a way out, so no state swallows the
            // click into a health probe.
            toggle = async () => {
              if (!active || busy()) return
              const current = view()
              const indicator = indicatorFor(current)
              if (indicator.tone === "muted") return refresh()
              if (current.health && current.health.state === "disabled") {
                toast(ctx, "Guardrails gate", "SYSTEMONE_GATE=off — the gate is inactive for this process, so there is nothing to switch.")
                return
              }
              if (current.enabled === null) return

              const target = !current.enabled
              if (!target) {
                // Unchanged from before this branch: see issue #1 for the
                // fail-closed fix, deliberately kept out of this branch.
                const confirmed = ctx.dialogs
                  ? await ctx.dialogs.confirm({
                      title: "Disable the guardrails gate?",
                      description:
                        "Shell commands in this project will run without the decision model, and " +
                        "protected files will no longer be refused, until you turn it back on or " +
                        "opencode restarts.",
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
                  mirror(res)
                  toast(
                    ctx,
                    "Guardrails gate",
                    res.enabled
                      ? "On — shell commands are judged again."
                      : "Off — nothing is judged and protected files are not checked.",
                    res.enabled ? "success" : "default",
                  )
                }
              } catch (err) {
                if (active && version === started) {
                  version++
                  toast(ctx, "Guardrails gate", `Could not reach the gate: ${String(err && err.message ? err.message : err)}`, "error")
                }
              } finally {
                if (active) setBusy(false)
              }
            }

            const unsubscribe = rpc.events.on("changed", (event) => {
              if (!active) return
              if (event.location && location && event.location.directory && location.directory && event.location.directory !== location.directory) return
              version++
              mirror(event.data)
            })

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
