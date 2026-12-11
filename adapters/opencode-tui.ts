/**
 * guardrails-md TUI part (opencode 2): the human's switch for the gate, and the
 * always-visible answer to "is the decision model even reachable?".
 *
 * The palette entry toggles the gate for the current project location. The
 * `/guardrails` slash entry itself comes from the server part, which registers
 * the same words as a server command so every client lists it — keeping a
 * second local slash entry here would only double it. Turning the gate off
 * asks for confirmation. Off is a full disable of this plugin — no judging
 * and no protected-file checks — and it works whatever the endpoint or the
 * configuration does: the human always has a way out. The prompt footer
 * carries the status:
 *
 *   ⛨ gate on          judging, endpoint reachable         green
 *   ⚠ gate off         off by you, or SYSTEMONE_GATE=off    amber
 *   ⊘ gate error       the endpoint cannot be reached       red
 *   ⊘ gate: no config  SYSTEMONE_* is incomplete          red
 *   ⊘ gate: no server  opencode stopped answering          muted
 *
 * Three glyphs, three meanings: ⛨ is judging, ⚠ is a choice not to judge, ⊘ is
 * that it cannot judge. The words carry which ⊘ it is. A choice outranks a
 * fault: once you turned the gate off, it reads "off", and the endpoint's
 * trouble is only a note in the hint.
 *
 * The server part owns all of this state and starts enabled and resets to
 * enabled when opencode restarts — this file only asks it over the GateRpc
 * contract and mirrors the answer.
 *
 * A plain object of the shape Plugin.define returns, so the package keeps no
 * runtime dependency on @opencode/plugin. Slot elements are built through
 * @opentui/solid/jsx-runtime (injected by opencode's runtime module loader for
 * both local and node_modules plugins) so this file works inside node_modules
 * without a compile step.
 */
import type { Plugin } from "@opencode/plugin/tui"
import type { Health } from "../core.ts"
// @ts-expect-error provided at runtime by opencode's bun-plugin-opentui-runtime-modules
import { jsx } from "@opentui/solid/jsx-runtime"
import { GateRpc } from "./opencode-rpc.ts"

type Context = Plugin.Context
type Location = NonNullable<Context["location"]>
type Tone = "ok" | "warn" | "error" | "muted"

export type GateView = { enabled: boolean; health: Health | null; missed: number }
export type Indicator = { label: string; tone: Tone; hint: string }

const REFRESH_MS = 15_000
// Status calls are polled every REFRESH_MS, so three misses is roughly 45 s of
// silence: long enough to survive a restart, short enough to stop lying.
const MISS_LIMIT = 3

export function parseSwitchArgument(input: string | undefined): boolean | "toggle" | "check" | undefined {
  const word = (input ?? "").trim().toLowerCase()
  if (word === "") return "toggle"
  if (["on", "enable", "enabled"].includes(word)) return true
  if (["off", "disable", "disabled"].includes(word)) return false
  if (["check", "probe", "health"].includes(word)) return "check"
  return undefined
}

function formatAgo(at: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (seconds < 90) return `${seconds}s ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 90) return `${minutes}min ago`
  return `${Math.round(minutes / 60)}h ago`
}

/**
 * The one place that decides what the indicator says. `health` is null when the
 * server has never reported any — an older server, or the first poll — and that
 * reads as healthy, because that is what the gate has been doing all along.
 */
export function indicatorFor(view: GateView): Indicator {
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
  if (health?.state === "disabled") {
    return {
      label: "⚠ gate off",
      tone: "warn",
      hint: "SYSTEMONE_GATE=off — the gate is inactive for this process.\nThe switch here cannot change that.",
    }
  }
  if (!view.enabled) {
    const fault =
      health?.state === "unconfigured" || health?.state === "error"
        ? `\nThe endpoint also reports: ${health.detail ?? health.state}.`
        : ""
    return {
      label: "⚠ gate off",
      tone: "warn",
      hint: `Nothing is judged and protected files are not checked in this project.\nClick to turn the gate back on.${fault}`,
    }
  }
  if (health?.state === "unconfigured") {
    return {
      label: "⊘ gate: no config",
      tone: "error",
      hint: `${health.detail ?? "Endpoint not configured"}.\nEvery shell command is blocked until the operator sets them.\nClick to turn the gate off instead.`,
    }
  }
  if (health?.state === "error") {
    const failures = health.failures && health.failures > 1 ? ` (${health.failures} in a row)` : ""
    return {
      label: "⊘ gate error",
      tone: "error",
      hint: `${health.detail ?? "endpoint unreachable"}${failures}, ${formatAgo(health.at)}.\nShell commands are blocked (fail-closed). Click to turn the gate off.`,
    }
  }
  return { label: "⛨ gate on", tone: "ok", hint: "Shell commands are judged before they run.\nClick to turn the gate off for this project." }
}

export default {
  id: "guardrails-md.tui",
  async setup(context: Context) {
    const [state, update] = context.storage.memory("gate", {
      initial: { enabled: true, health: null, missed: 0 } satisfies GateView,
    })
    const location = (): Location => context.location ?? context.data.location.default()
    // Read the client at call time: it is replaced when the server restarts.
    const gate = () => context.client.rpc(GateRpc)
    const mirror = (next: { enabled: boolean; health?: Health | null }) =>
      update((draft) => {
        draft.enabled = next.enabled
        draft.health = next.health ?? null
        draft.missed = 0
      })

    async function refresh(): Promise<void> {
      try {
        mirror(await gate().status({}, { location: location() }))
      } catch {
        // The opencode server itself is unreachable, or the gate is not loaded
        // there. Nothing can tell the truth any more, so say that instead of
        // keeping a stale green.
        update((draft) => {
          draft.missed += 1
        })
      }
    }

    async function set(enabled: boolean): Promise<void> {
      if (!enabled) {
        const confirmed = await context.ui.dialog.confirm({
          title: "Disable the guardrails gate?",
          message:
            "Shell commands in this project will run without the decision model, and protected " +
            "files will no longer be refused, until you turn it back on or opencode restarts.",
          label: { confirm: "Disable", cancel: "Keep on" },
        })
        if (!confirmed) return
      }
      try {
        const result = await gate().setEnabled({ enabled }, { location: location() })
        mirror(result)
        context.ui.toast.show({
          title: "Guardrails gate",
          message: result.enabled
            ? "On — shell commands are judged again."
            : "Off — nothing is judged and protected files are not checked.",
          variant: result.enabled ? "success" : "warning",
        })
      } catch (error) {
        context.ui.toast.show({
          title: "Guardrails gate",
          message: `Could not reach the gate: ${String((error as { message?: unknown })?.message ?? error)}`,
          variant: "error",
        })
      }
    }

    // One poll now, so an endpoint that came back does not have to wait out the
    // interval before the indicator believes it.
    async function check(): Promise<void> {
      try {
        const next = await gate().check({}, { location: location() })
        mirror(next)
        const down = next.health?.state === "error"
        context.ui.toast.show({
          title: "Guardrails gate",
          message: down ? `Still down: ${next.health?.detail ?? "endpoint unreachable"}` : "The endpoint answers.",
          variant: down ? "warning" : "success",
        })
      } catch (error) {
        context.ui.toast.show({
          title: "Guardrails gate",
          message: `Could not reach the gate: ${String((error as { message?: unknown })?.message ?? error)}`,
          variant: "error",
        })
      }
    }

    async function run(input?: string): Promise<void> {
      const wanted = parseSwitchArgument(input)
      if (wanted === undefined) {
        context.ui.toast.show({ title: "Guardrails gate", message: "Usage: /guardrails [on|off|check]", variant: "info" })
        return
      }
      if (wanted === "check") return void (await check())
      await refresh()
      await set(wanted === "toggle" ? !state.enabled : wanted)
    }

    // A click always means the same thing in every state the human can reach:
    // toggle the gate. Even a broken endpoint or a missing configuration must
    // leave a way out, so no state swallows the click into a health probe.
    async function click(): Promise<void> {
      const view = indicatorFor(state)
      if (view.tone === "muted") return void (await refresh())
      if (state.health?.state === "disabled") {
        context.ui.toast.show({
          title: "Guardrails gate",
          message: "SYSTEMONE_GATE=off — the gate is inactive for this process, so there is nothing to switch.",
          variant: "info",
        })
        return
      }
      await run()
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "guardrails-md.toggle",
          title:
            state.health?.state === "disabled"
              ? "Guardrails gate: inactive (SYSTEMONE_GATE=off)"
              : state.enabled
                ? "Guardrails gate: turn off"
                : "Guardrails gate: turn on (currently OFF)",
          group: "Guardrails",
          palette: true,
          run,
        },
      ],
    }))

    // text.muted is a plain color and feedback.* entries are scales with .base;
    // accept either shape rather than betting on one.
    const color = (token: unknown, fallback: string): string => {
      if (typeof token === "string") return token
      const base = (token as { base?: unknown })?.base
      return typeof base === "string" ? base : fallback
    }
    const tone = (indicator: Indicator): string => {
      const feedback = context.theme.text.feedback
      if (indicator.tone === "ok") return feedback.success.base
      if (indicator.tone === "warn") return feedback.warning.base
      if (indicator.tone === "error") return feedback.error.base
      return color((context.theme.text as { muted?: unknown }).muted, feedback.info.base)
    }

    const stopSlot = context.ui.slot({
      append: "prompt.footer.status",
      render: () => {
        const indicator = indicatorFor(state)
        return jsx("text", {
          flexShrink: 0,
          wrapMode: "none",
          fg: tone(indicator),
          onMouseUp: () => void click(),
          children: indicator.label,
        })
      },
    })

    const stopEvents = gate().events.on("changed", (event) => {
      if (event.location.directory === location().directory) mirror(event.data)
    })
    // The server resets to on after a restart; events sent meanwhile are missed.
    const timer = setInterval(() => void refresh(), REFRESH_MS)
    void refresh()

    return () => {
      stopSlot()
      stopEvents()
      clearInterval(timer)
    }
  },
}
