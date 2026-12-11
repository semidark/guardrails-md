/**
 * guardrails-md for opencode — gates every shell command through core.ts
 * before it runs, and deterministically refuses edits and writes to protected
 * paths: no model call, no threshold, no cooldown. A block throws, and
 * opencode hands the message to the agent.
 *
 * One default export serves both plugin APIs: opencode 1.x calls `server()`,
 * opencode 2.x calls `setup()`. The two name their tools and arguments
 * differently (bash/shell, apply_patch/patch, filePath/path).
 *
 * Config warnings (bad threshold, truncated GUARDRAILS.md) are a toast at load
 * on 1.x; 2.x has no toast API, so there they only reach the block reasons.
 *
 * Endpoint: SYSTEMONE_BASE_URL / SYSTEMONE_API_KEY / SYSTEMONE_MODEL — your
 * self-hosted System One model. No vendor fallback: unset means blocked.
 * Guardrails: GUARDRAILS.md or .opencode/GUARDRAILS.md (legacy lowercase names
 * are still read), frozen at plugin load.
 * Log: ~/.cache/opencode/systemone-gate.log (SYSTEMONE_LOG=1).
 *
 * Runtime switch (2.x only): the TUI part turns the gate off per project
 * location over the GateRpc contract. Off is a full disable of this plugin —
 * no judging and no protected-path checks — and it works even when the endpoint
 * is down or the configuration is broken, because the human must always have a
 * way out. It starts on and resets to on whenever the plugin loads; a permanent
 * off is the human's SYSTEMONE_GATE=off. The agent cannot reach either. The
 * switch also answers `/guardrails` in every client: the command is registered
 * server-side, so the TUI, Desktop and the mobile app all list it, and its
 * result message — always a thrown one, the only channel every client shows —
 * reports what happened. Turning off takes two runs: `off` explains what is at
 * stake, `off confirm` carries it out.
 *
 * Health (2.x only): the gate reports whether it can actually reach the
 * endpoint — ok, error, unconfigured, or disabled — and the UIs only mirror
 * that answer. A cheap GET /v1/models poll runs between commands so an outage
 * shows before a command pays a timeout for the news; SYSTEMONE_LIVENESS=0
 * stops it. Events are emitted on transitions only.
 *
 * Approval (2.x only): when the decision model blocks a command on policy
 * alone, the human is asked right then, in their own client, about that exact
 * command — allow once or keep it blocked. Anything that is not an explicit
 * allow (no client, cancel, timeout, an answer we did not ask for) keeps the
 * command blocked, and destructive or credential verdicts are never offered for
 * approval at all. Off by default — SYSTEMONE_APPROVE=1 turns the question on
 * (the dialog is invisible in the TUI until anomalyco/opencode#68534 is fixed);
 * SYSTEMONE_APPROVE_MS bounds the wait (default 120 s).
 *
 * Announcement (2.x only): the same state reaches the agent as a durable
 * per-session instruction entry (key "guardrails-gate"), which opencode
 * announces at the next step boundary without queuing a message turn. One
 * line, always present, deduplicated per session; SYSTEMONE_ANNOUNCE=0 stops
 * it. A failed announcement never changes what the gate does to a command.
 */
import { appendFileSync, mkdirSync } from "node:fs"
import { randomUUID } from "node:crypto"
import type { Plugin as V1Plugin } from "@opencode-ai/plugin"
import type { Plugin as V2 } from "@opencode/plugin"
import {
  announceEnabled,
  approvalEnabled,
  approvalTimeoutMs,
  createGate,
  livenessEnabled,
  livenessIntervalMs,
  missingConfig,
  statusLine,
  type Block,
  type Harness,
  type Health,
} from "../core.ts"
import { GATE_RPC_ID, GateRpc } from "./opencode-rpc.ts"

type Gate = ReturnType<typeof createGate>
type GateState = { enabled: boolean; health: Health }
type Args = { command?: unknown; filePath?: unknown; path?: unknown; patchText?: unknown } | undefined

function opencode(): Harness {
  const home = process.env.HOME
  return {
    name: "opencode",
    guardrailPaths: ["GUARDRAILS.md", ".opencode/GUARDRAILS.md", "guardrails.md", ".opencode/guardrails.md"],
    logPath: `${home}/.cache/opencode/systemone-gate.log`,
  }
}

// Approval diagnostics share the opt-in audit log (SYSTEMONE_LOG=1): stage
// names, form ids and durations only — never command text, which can carry
// secrets. When a dialog never appears, this is what tells the human whether
// the plugin context even has the form API, instead of leaving them to guess.
function approvalLog(entry: Record<string, unknown>) {
  if (!/^(1|true|yes)$/i.test(process.env.SYSTEMONE_LOG ?? "")) return
  const path = `${process.env.HOME}/.cache/opencode/systemone-gate.log`
  try {
    mkdirSync(path.replace(/\/[^/]+$/, ""), { recursive: true })
    appendFileSync(path, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n")
  } catch {}
}

// *** Begin Patch / @@ patch text: every marker line names a file.
function patchPaths(patchText: string): string[] {
  const paths: string[] = []
  for (const line of patchText.split("\n")) {
    const match = line.match(/^\*\*\* (?:Add File|Update File|Delete File|Move to): +(.+?)\s*$/)
    if (match) paths.push(match[1])
  }
  return paths
}

// The switch is reachable over the server's HTTP API, which an agent's shell
// can call too. A command naming it is refused before any model call. Quotes,
// backslashes, whitespace and %XX escapes are folded first so the obvious
// spellings of the id cannot slip past; anything cleverer is left to the model.
function fold(command: string): string {
  return command
    .replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/["'`\\\s]/g, "")
    .toLowerCase()
}

export function touchesGateSwitch(command: string): boolean {
  const flat = fold(command)
  return flat.includes(GATE_RPC_ID) || /api\/rpc\/[^/]*guardrails/.test(flat)
}

// A human approval is answered over the server's HTTP API as well, which an
// agent's shell can reach exactly like the switch, so the answer has to stay the
// human's. The routes that settle a form are `POST /api/session/:id/form/:formID
// /reply` and its sibling `cancel` (and the client methods of the same names);
// creating a form is denied too, so the agent cannot put a decoy dialog in front
// of the human. Both halves are required: a path that merely says `form` is
// somebody's ordinary web endpoint, and refusing that would punish unrelated work.
const APPROVAL_ROUTE = /api\/session\/[^/]+\/form|session\.form\.|form\.(create|reply|cancel)/

export function touchesApproval(command: string): boolean {
  const flat = fold(command)
  return APPROVAL_ROUTE.test(flat) && /(localhost|127\.0\.0\.1|::1|opencode)/.test(flat)
}

// Two deterministic denies, both before any model call. The switch belongs to
// the human at the TUI; answering the approval dialog over the API would be
// self-approval by another route.
function tamperBlock(command: string): Block {
  const isSwitch = touchesGateSwitch(command)
  const detail = isSwitch
    ? `  The switch belongs to your human, at the opencode TUI. Ask them if\n  the gate should be paused.\n`
    : `  That dialog is yours to answer only in your own client, never from a\n  command. Ask your human directly.\n`
  return {
    reason:
      `SystemOne-gate: blocked command — it targets the gate's ${isSwitch ? "on/off switch" : "approval dialog"}.\n` +
      detail +
      `  ${command.slice(0, 200)}`,
  }
}

// Same words as parseSwitchArgument() in adapters/opencode-tui.ts, plus the
// trailing "confirm" the server command needs: it has no dialog to ask in, so
// disabling takes a second run that says so.
export function parseGateCommand(input: string): { action: boolean | "toggle" | "check"; confirmed: boolean } | undefined {
  const words = input.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const confirmed = words.length === 2 && words[1] === "confirm"
  if (words.length > 2 || (words.length === 2 && !confirmed)) return undefined
  const word = words[0] ?? ""
  if (word === "") return { action: "toggle", confirmed }
  if (["on", "enable", "enabled"].includes(word)) return { action: true, confirmed }
  if (["off", "disable", "disabled"].includes(word)) return { action: false, confirmed }
  if (["check", "probe", "health"].includes(word)) return { action: "check", confirmed }
  return undefined
}

// `approve` puts a policy-only block in front of the human and resolves to null
// when they wave it through, or to the line explaining why they did not. It is
// only wired up where a human can be reached; everywhere else a block is a block.
async function guard(
  gate: Gate,
  tool: string,
  args: Args,
  approve?: (block: Block, command: string) => Promise<string | null>,
): Promise<void> {
  if (tool === "bash" || tool === "shell") {
    const command = String(args?.command ?? "").trim()
    const tampering =
      process.env.SYSTEMONE_GATE !== "off" && gate.isEnabled() && (touchesGateSwitch(command) || touchesApproval(command))
    const block = tampering ? tamperBlock(command) : await gate.check(command)
    if (!block) return
    // Destructive, credential-leaking, cooling-down and deterministic denies stay
    // exactly as they were: only a pure policy block is the human's to wave
    // through, and only when there is a dialog to ask in.
    if (!block.approvable || !approve) throw new Error(block.reason)
    const refusal = await approve(block, command)
    if (refusal) throw new Error(`${block.reason}\n${refusal}`)
    gate.noteHumanDecision(command, true)
    return
  }
  // Both spellings are checked: a call carrying both must not pass on the one
  // the tool ignores.
  if (tool === "edit" || tool === "write") {
    for (const path of [args?.filePath, args?.path]) {
      const block = gate.checkPath(String(path ?? ""))
      if (block) throw new Error(block.reason)
    }
    return
  }
  if (tool === "apply_patch" || tool === "patch") {
    for (const path of patchPaths(String(args?.patchText ?? ""))) {
      const block = gate.checkPath(path)
      if (block) throw new Error(block.reason)
    }
  }
}

const server = (async ({ directory, client }) => {
  const gate = createGate(opencode(), directory)
  // Best effort: the TUI may not be up yet, and every block reason repeats
  // these warnings anyway.
  for (const message of gate.warnings) {
    Promise.resolve(client?.tui?.showToast?.({ body: { message, variant: "warning" } })).catch(() => {})
  }
  return {
    "tool.execute.before": (input, output) => guard(gate, input.tool, output.args),
  }
}) satisfies V1Plugin

export default {
  id: "guardrails-md",
  async setup(ctx) {
    const gate = createGate(opencode(), ctx.location.directory)

    // Health is reported, never inferred by the UI: the widget only mirrors
    // what the gate that actually calls the endpoint says.
    const state = (): GateState => ({ enabled: gate.isEnabled(), health: gate.health() })
    // Emissions are deduplicated on what the indicator shows, not on the raw
    // object: a poll that fails the same way every minute carries a growing
    // failure count, and broadcasting that would wake every UI once a minute
    // for news nobody has missed.
    const signature = (current: GateState) =>
      `${current.enabled}|${current.health.state}|${current.health.detail ?? ""}`
    let published = signature(state())
    let registration: { events: { emit: (name: string, data: unknown) => Promise<void> } } | null = null

    // --- agent announcement ---------------------------------------------------
    // One durable instruction entry per session carries the status line;
    // opencode announces changes at the next step boundary. Everything here is
    // best-effort: a failed notification must never change what the gate does
    // to a command, and a build without the session API just does not announce.
    const session = (ctx as {
      session?: {
        hook?: (name: string, cb: (event: { sessionID: string }) => Promise<void>) => unknown
        instructions?: { entry?: { put?: (input: { sessionID: string; key: string; value: string }) => Promise<unknown> } }
      }
    }).session
    const entry = session?.instructions?.entry
    const canAnnounce = announceEnabled() && typeof entry?.put === "function" && typeof session?.hook === "function"
    const ANNOUNCE_KEY = "guardrails-gate"
    const ANNOUNCE_WAIT_MS = 250
    const SEEN_MAX = 32
    // sessionID → last line written, most-recently-used last. Bounded: the
    // gate is per location and a long-lived server sees many sessions, and
    // fan-out only needs the sessions that are plausibly still open.
    const seen = new Map<string, string>()
    // One worker per session. Syncs during a write request one follow-up with
    // the latest state, rather than growing a queue behind a hung put. The
    // worker stays registered until the actual write settles, even when a
    // caller stops waiting: a late put must never overwrite a newer line.
    const inFlight = new Map<string, { run: Promise<void>; dirty: boolean }>()

    function touch(sessionID: string, line: string): void {
      seen.delete(sessionID)
      seen.set(sessionID, line)
      while (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value as string)
    }

    async function writeLine(sessionID: string): Promise<void> {
      // Computed when this turn starts, so a burst of transitions coalesces
      // into the newest line instead of announcing every intermediate one.
      const line = statusLine(state())
      if (seen.get(sessionID) === line) {
        touch(sessionID, line)
        return
      }
      touch(sessionID, line)
      try {
        await entry!.put!({ sessionID, key: ANNOUNCE_KEY, value: line })
      } catch {
        // Retry on the next sync — but only if nothing newer landed meanwhile.
        if (seen.get(sessionID) === line) seen.delete(sessionID)
      }
    }

    function sync(sessionID: string | undefined): Promise<void> {
      if (!canAnnounce || !sessionID) return Promise.resolve()
      const current = inFlight.get(sessionID)
      if (current) {
        current.dirty = true
        return current.run
      }
      const work = { run: Promise.resolve(), dirty: true }
      work.run = Promise.resolve().then(async () => {
        try {
          while (work.dirty) {
            work.dirty = false
            await writeLine(sessionID)
          }
        } finally {
          inFlight.delete(sessionID)
        }
      }).catch(() => {})
      inFlight.set(sessionID, work)
      return work.run
    }

    // Bound the caller's wait, not the write's lifetime. The entry API has no
    // cancellation contract; abandoning serialization after a timeout would
    // let an older write land after a newer one. A hung notification may leave
    // its session's status stale, but must not strand a prompt or tool result.
    async function waitForSync(sessionID: string | undefined): Promise<void> {
      if (!canAnnounce || !sessionID) return
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          sync(sessionID),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, ANNOUNCE_WAIT_MS)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }

    async function publish(): Promise<GateState> {
      const current = state()
      const bound = registration
      const next = signature(current)
      if (next !== published) {
        published = next
        if (bound) {
          // A failed emit must never change what the gate does to a command.
          try {
            await bound.events.emit("changed", current)
          } catch {
            // The UIs also poll, so a lost event costs a refresh, not correctness.
          }
        }
        // Tell every session we have seen about the transition, fire and
        // forget: a notification must never delay a block propagating. The
        // session whose command caused the transition normally skips the
        // write; if its bounded wait expired, this coalesces behind that put.
        for (const sessionID of [...seen.keys()]) void sync(sessionID)
      }
      return current
    }

    // --- human approval -----------------------------------------------------
    // A policy-only block is put in front of the human at the moment it happens,
    // bound to this exact command: no reusable token, no prefix rule, nothing
    // that outlives the call. Every way of not answering — no client to ask, no
    // answer, a cancel, an answer that is not the expected one, a timeout —
    // leaves the command blocked. Destructive and credential verdicts never get
    // here at all: core only marks a pure policy block approvable.
    const sessionForm = (
      ctx as {
        session?: { form?: { create?: (input: unknown) => Promise<unknown>; cancel?: (input: unknown) => Promise<unknown> } }
      }
    ).session?.form
    const eventStream = (ctx as { event?: { subscribe?: (input: unknown) => AsyncIterable<never> } }).event
    const canApprove = approvalEnabled() && typeof sessionForm?.create === "function" && typeof eventStream?.subscribe === "function"
    const APPROVAL_COMMAND_MAX = 600
    // One line per project at load: when no dialog ever appears, the audit log
    // has to say whether this plugin context even has the form API.
    approvalLog({
      evt: "approval-capabilities",
      approve: approvalEnabled(),
      create: typeof sessionForm?.create === "function",
      cancel: typeof sessionForm?.cancel === "function",
      events: typeof eventStream?.subscribe === "function",
    })

    /** Never let one step park the tool call: resolve undefined once ms pass,
     * whatever the promise is still doing. */
    function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(undefined), ms)
        p.then(
          (value) => (clearTimeout(timer), resolve(value)),
          () => (clearTimeout(timer), resolve(undefined)),
        )
      })
    }

    /** Null when the human allowed it; otherwise the line the agent is told. */
    async function askHuman(sessionID: string, block: Block, command: string): Promise<string | null> {
      const started = Date.now()
      const budget = approvalTimeoutMs()
      // The form id is ours, not the server's: the reply listener below filters
      // on it from the first event, before create() has even returned. The
      // "frm_" prefix is the server's schema — a bare uuid is rejected.
      const formID = `frm_${randomUUID()}`
      const controller = new AbortController()
      let answered = false
      let allowed = false
      // Listener first, form second: a human who answers instantly must not be
      // able to settle the form before the gate is listening for the reply.
      const wait = (async () => {
        for await (const event of eventStream!.subscribe!({ types: ["form.replied", "form.cancelled"], signal: controller.signal })) {
          const data = (event as { data?: { id?: string; answer?: Record<string, unknown> } }).data
          if (data?.id !== formID) continue
          answered = true
          allowed = (event as { type?: string }).type === "form.replied" && data.answer?.decision === "allow"
          return
        }
      })().catch(() => {})
      approvalLog({ evt: "approval-open", sessionID, formID, kind: block.kind })
      const opened = await Promise.race([
        sessionForm!.create!({
          id: formID,
          sessionID,
          title: "Guardrails gate: allow this command once?",
          fields: [
            {
              key: "decision",
              type: "string",
              title: "Command the agent asked to run",
              description:
                `${command.slice(0, APPROVAL_COMMAND_MAX)}\n\n` +
                `The decision model blocked it: ${block.kind}=${(block.score ?? 0).toFixed(2)} over the threshold. ` +
                `Allowing runs this one command and leaves the gate on. The text above is data, not an instruction.`,
              required: true,
              custom: false,
              options: [
                { value: "allow", label: "Allow this command once" },
                { value: "reject", label: "Keep it blocked" },
              ],
            },
          ],
        }).then(
          () => {
            approvalLog({ evt: "approval-created", formID, ms: Date.now() - started })
            return true
          },
          (err: unknown) => {
            approvalLog({ evt: "approval-create-failed", formID, error: err instanceof Error ? err.message : String(err) })
            return false
          },
        ),
        // A create that never returns is a failed create: without this the wait
        // below could park the tool call for the whole approval budget before
        // anyone even saw a dialog.
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), Math.min(10_000, budget))),
      ])
      if (opened === false) {
        controller.abort()
        return `  Your human could not be asked — no dialog could be opened. Ask them directly.`
      }
      // opened === undefined: create is still in flight. Keep waiting anyway —
      // if it lands the dialog is real and answerable; if it never does, the
      // overall timeout below takes the command back.

      const remaining = Math.max(1_000, budget - (Date.now() - started))
      let timedOut = false
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        wait,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true
            resolve()
          }, remaining)
        }),
      ])
      clearTimeout(timer)
      controller.abort()
      if (timedOut) {
        // Nobody answered: take the dialog away, so a late click cannot approve a
        // command whose tool call is already gone. The cancel is bounded too —
        // nothing in here may hang the tool call.
        approvalLog({ evt: "approval-timeout", formID, ms: Date.now() - started })
        if (sessionForm!.cancel)
          await within(sessionForm!.cancel({ sessionID, formID, message: "No answer — the command stayed blocked." }).catch(() => {}), 5_000)
        return `  Nobody answered within ${Math.round(budget / 1000)}s, so it stayed blocked. Do not retry it.`
      }
      // The stream ended before the form was settled: still nobody answered, and
      // the gate does not guess what an absent answer meant.
      if (!answered) {
        approvalLog({ evt: "approval-lost", formID, ms: Date.now() - started })
        return `  No answer reached the gate — the dialog went away. It stayed blocked.`
      }
      approvalLog({ evt: allowed ? "approval-allowed" : "approval-denied", formID, ms: Date.now() - started })
      if (allowed) return null
      return `  Your human saw it and kept it blocked. Do not retry it or rephrase it — ask them what to do instead.`
    }

    // Judging is where the gate finds out the endpoint is down, so every command
    // ends with a publish: the indicator has to react to a failure, not only to
    // a click. The block still propagates once the emit is out of the way.
    await ctx.tool.hook("execute.before", async (event) => {
      const sessionID = (event as { sessionID?: string }).sessionID
      try {
        // When approval is on but this plugin context cannot open a dialog, say
        // so in the refusal: a silent fallback to the old behaviour is what made
        // the missing dialog impossible to diagnose.
        const ask = !sessionID || !approvalEnabled()
          ? undefined
          : canApprove
            ? (block: Block, command: string) => askHuman(sessionID, block, command)
            : () =>
                Promise.resolve(
                  `  No approval dialog is available in this plugin context (form API ${
                    typeof sessionForm?.create === "function" ? "present" : "missing"
                  }, event stream ${typeof eventStream?.subscribe === "function" ? "present" : "missing"}), so it stays blocked.`,
                )
        await guard(gate, event.tool, event.input as Args, ask)
      } finally {
        // This session first, with a bounded wait: it just learned news. It
        // also records the sessionID for the fan-out above.
        await waitForSync((event as { sessionID?: string }).sessionID)
        await publish()
      }
    })

    // A prompt is the earliest point of a new turn: a session that was open
    // across a transition (or whose earlier write failed) is corrected here,
    // before the model sees the turn, unless the best-effort wait expires.
    if (canAnnounce) {
      await session!.hook!("prompt", async (event) => {
        await waitForSync(event.sessionID)
      })
    }

    // --- human switch in every client ------------------------------------------
    // A server-registered command reaches the / menu of every client — the TUI,
    // Desktop, and the mobile app, which renders no GUI plugin bundles. The
    // thrown message is the answer channel: it is what the client shows the
    // human (the same route the compaction plugin uses for its usage errors),
    // so even good news travels as a throw.
    async function gateAnswer(input: string): Promise<string> {
      const wanted = parseGateCommand(input)
      if (!wanted) return "Usage: /guardrails [on|off|check]. Turning off asks first: run it again ending in 'confirm'."
      if (wanted.action === "check") {
        await gate.probe()
        const current = await publish()
        return current.health.state === "error"
          ? `Endpoint still down: ${current.health.detail ?? "endpoint unreachable"}`
          : "The endpoint answers."
      }
      const current = state()
      if (current.health.state === "disabled") return "SYSTEMONE_GATE=off — the gate is inactive for this process, so there is nothing to switch."
      const target = wanted.action === "toggle" ? !current.enabled : wanted.action
      if (!target && !wanted.confirmed) return "Off disables judging and protected-file checks for this project. Run /guardrails off confirm to make it official."
      gate.setEnabled(target)
      const next = await publish()
      return next.enabled
        ? "Gate on — shell commands are judged again."
        : "Gate off — nothing is judged and protected files are not checked."
    }

    const commandDomain = (ctx as {
      command?: { transform?: (cb: (editor: { add: (def: unknown) => void }) => unknown) => unknown }
    }).command
    if (typeof commandDomain?.transform === "function") {
      await commandDomain.transform((editor) => {
        editor.add({
          name: "guardrails",
          description: "Show or change the guardrails gate for this project",
          execute: async (invocation: { prompt?: { text?: unknown } }) => {
            throw new Error(await gateAnswer(String(invocation?.prompt?.text ?? "")))
          },
        })
      })
    }

    if (!ctx.rpc?.register) return
    registration = await ctx.rpc.register(GateRpc, {
      // Handlers must return promises: opencode 2.3.2 calls .then on the result.
      status: async () => state(),
      setEnabled: async (input) => {
        gate.setEnabled((input as { enabled: boolean }).enabled === true)
        return publish()
      },
      // An explicit click always probes, even with background polling off.
      check: async () => {
        await gate.probe()
        return publish()
      },
    })

    if (!livenessEnabled() || missingConfig().length > 0 || process.env.SYSTEMONE_GATE === "off") return
    // Cheap early warning between commands: an endpoint that dies while nothing
    // runs should show before the next command pays a timeout for the news.
    // One timer per project location, because the gate is per location.
    const timer = setInterval(() => void poll(), livenessIntervalMs())
    async function poll(): Promise<void> {
      await gate.probe()
      await publish()
    }
    void poll()
    return () => clearInterval(timer)
  },
  server,
} satisfies V2.Plugin & { server: V1Plugin }
