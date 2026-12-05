/**
 * RPC contract between the opencode 2 server part (adapters/opencode.ts) and
 * the TUI toggle (adapters/opencode-tui.ts) and the Desktop widget
 * (adapters/opencode-gui.cjs). A plain object of the shape Rpc.define returns —
 * that function only validates error names — so the package keeps no runtime
 * dependency on @opencode/plugin.
 *
 * Calls go to POST /api/rpc/<id>/<method> on the opencode server, scoped to a
 * project location. The server's shell hook refuses agent commands that name
 * this id (see touchesGateSwitch in adapters/opencode.ts): the switch belongs
 * to the human at the TUI, not to the agent it constrains.
 *
 * `health` is optional on purpose. The TUI and the server always come from the
 * same pinned revision, but the Desktop widget mirrors this contract by hand,
 * so a newer UI must keep working against a server that reports no health, and
 * a newer server must keep validating against a UI that sends none.
 */
export const GATE_RPC_ID = "guardrails-md-gate"

// Mirrors Health in core.ts.
const health = {
  type: "object",
  properties: {
    state: { type: "string", enum: ["ok", "error", "unconfigured", "disabled"] },
    detail: { type: "string" },
    at: { type: "number" },
    failures: { type: "number" },
  },
  required: ["state", "at"],
  additionalProperties: false,
} as const

const state = {
  type: "object",
  properties: { enabled: { type: "boolean" }, health },
  required: ["enabled"],
  additionalProperties: false,
} as const

// setEnabled takes the switch alone: a client must not be able to write health,
// which only the server's own endpoint traffic can set.
const switchInput = {
  type: "object",
  properties: { enabled: { type: "boolean" } },
  required: ["enabled"],
  additionalProperties: false,
} as const

// opencode 2.3.2 fails a method without an input schema despite the docs
// marking it optional, so status takes an empty object.
const none = { type: "object", additionalProperties: false } as const

export const GateRpc = {
  id: GATE_RPC_ID,
  methods: {
    status: { input: none, output: state },
    setEnabled: { input: switchInput, output: state },
    // Runs one liveness poll now, so a stale error does not have to wait out
    // the interval after the endpoint comes back.
    check: { input: none, output: state },
  },
  events: {
    changed: { schema: state },
  },
} as const
