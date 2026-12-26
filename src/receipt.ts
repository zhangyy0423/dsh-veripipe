/**
 * Pure, dependency-free fold for the `veripipeReceipts` session projection.
 *
 * This module holds the whole computation of the plugin: the receipt shape, the
 * fold over session events, and the fail-closed completion verdict. It imports
 * nothing from the harness or any runtime value package, so it folds
 * deterministically from plain event records and is unit-testable in isolation
 * (the compiled `lib/receipt.js` is what `tests/` exercises).
 *
 * The problem this solves: the stock `todos` projection resets to `null` on
 * every `turn/start`, so an external verifier that reads a session between
 * turns sees no todo list and cannot tell a finished plan from an abandoned
 * one. A receipt is minted at each `turn/end` and is NEVER cleared by a later
 * turn, so the terminal state of every turn stays readable.
 *
 * @module @deepseek-ai/dsh-veripipe/receipt
 */

/** Completion judgement for one turn's todo plan. `pass` requires certainty; anything else is fail-closed. */
export type Verdict = 'pass' | 'fail' | 'inconclusive'

/** Per-status tallies of the last whole todo list written in a turn. Counts only — never todo text. */
export interface TodoCounts {
  /** Number of items in the list. */
  total: number
  /** Items with status `completed`. */
  completed: number
  /** Items with status `in_progress`. */
  inProgress: number
  /** Items with status `pending`. */
  pending: number
}

/** Opaque goal identity at turn end. Identifiers and lifecycle only — never the objective text. */
export interface GoalRef {
  /** The goal's stable id. */
  id: string
  /** Lifecycle phase (e.g. `active`, `paused`, `blocked`, `complete`); `unknown` if unreadable. */
  phase: string
  /** The goal snapshot revision; `0` if unreadable. */
  revision: number
}

/** One turn's terminal credential: what the turn ended as, minted at `turn/end` and never cleared afterward. */
export interface TurnReceipt {
  /** The turn number this receipt certifies (`-1` if the event omitted it). */
  turn: number
  /** The `turn/end` reason kind (e.g. `completed`, `aborted`, `error`); `unknown` if unreadable. */
  endReason: string
  /** Counts of the last todo list written this turn, or `null` if none was written. */
  todos: TodoCounts | null
  /** Goal identity at turn end, or `null` if no goal was active. */
  goal: GoalRef | null
  /** The fail-closed completion judgement. */
  verdict: { planComplete: Verdict }
}

/** Host fold state: the kept receipts plus the running per-turn accumulators the next `turn/end` reads. */
export interface ReceiptState {
  /** Minted receipts, oldest first, capped at {@link MAX_RECEIPTS}. */
  receipts: TurnReceipt[]
  /** Counts of the last todo list written in the current turn, or `null` if none yet. */
  turnTodos: TodoCounts | null
  /** Current goal identity, or `null`. Persists across turns (goals are not per-turn). */
  goal: GoalRef | null
}

/** The newest N receipts kept per session. Bounds unbounded growth; older receipts drop off the front. */
export const MAX_RECEIPTS = 50

/** The minimal event shape the fold reads: a `type` tag and an opaque `data` payload. */
export interface FoldEvent {
  /** The session event type tag. */
  type: string
  /** The event payload, folded defensively (any unexpected shape yields a fail-closed receipt). */
  data?: unknown
}

/** The empty projection state for a session before any event folds. */
export function initReceiptState(): ReceiptState {
  return { receipts: [], turnTodos: null, goal: null }
}

/**
 * Tally a `todo/write` payload defensively. The whole-list snapshot semantics
 * match the stock `todos` projection: the latest write of a turn wins. Any
 * shape that is not a clean array of `{ status }` items with known statuses
 * returns `null`, which the verdict treats as inconclusive (fail-closed): a
 * verifier must never read a malformed write as a completed plan.
 * @param data - the raw `todo/write` event payload.
 * @returns per-status counts, or `null` when the payload is absent or malformed.
 */
export function countTodos(data: unknown): TodoCounts | null {
  if (typeof data !== 'object' || data === null) return null
  const todos = (data as { todos?: unknown }).todos
  if (!Array.isArray(todos)) return null
  let completed = 0
  let inProgress = 0
  let pending = 0
  for (const item of todos) {
    if (typeof item !== 'object' || item === null) return null
    const status = (item as { status?: unknown }).status
    if (status === 'completed') completed++
    else if (status === 'in_progress') inProgress++
    else if (status === 'pending') pending++
    else return null
  }
  return { total: todos.length, completed, inProgress, pending }
}

/**
 * A missing, empty, or unreadable list is `inconclusive`. Any incomplete item
 * means `fail` regardless of the end reason. A fully completed list earns
 * `pass` only when the turn ended as `completed`, otherwise `inconclusive`.
 * @param todos - the turn's todo counts, or `null` when none were written or they were malformed.
 * @param endReason - the turn's end reason, defaulting to `completed` for single-argument callers.
 * @returns the completion verdict.
 */
export function computeVerdict(todos: TodoCounts | null, endReason: string = 'completed'): Verdict {
  if (todos === null || todos.total === 0) return 'inconclusive'
  if (todos.completed !== todos.total) return 'fail'
  if (endReason !== 'completed') return 'inconclusive'
  return 'pass'
}

/**
 * Read a goal identity from a `goal/change` payload defensively. A `clear`
 * operation (goal tombstone) returns `null`; any snapshot-bearing operation
 * returns its id, phase, and revision. Only identifiers and lifecycle are
 * read — never the objective text.
 * @param data - the raw `goal/change` event payload.
 * @returns the goal identity, or `null` for a clear or an unreadable payload.
 */
function readGoalRef(data: unknown): GoalRef | null {
  if (typeof data !== 'object' || data === null) return null
  const meta = data as { operation?: unknown; goal?: unknown }
  if (meta.operation === 'clear') return null
  const goal = meta.goal
  if (typeof goal !== 'object' || goal === null) return null
  const snapshot = goal as { id?: unknown; phase?: unknown; revision?: unknown }
  if (typeof snapshot.id !== 'string') return null
  return {
    id: snapshot.id,
    phase: typeof snapshot.phase === 'string' ? snapshot.phase : 'unknown',
    revision: typeof snapshot.revision === 'number' ? snapshot.revision : 0,
  }
}

/**
 * Read the turn number from a `turn/start` or `turn/end` payload.
 * @param data - the raw event payload.
 * @returns the turn number, or `-1` when absent or non-numeric.
 */
function readTurn(data: unknown): number {
  if (typeof data === 'object' && data !== null) {
    const turn = (data as { turn?: unknown }).turn
    if (typeof turn === 'number' && Number.isFinite(turn)) return turn
  }
  return -1
}

/**
 * Read the `turn/end` reason kind.
 * @param data - the raw `turn/end` payload.
 * @returns the reason kind string, or `unknown` when unreadable.
 */
function readEndReason(data: unknown): string {
  if (typeof data === 'object' && data !== null) {
    const reason = (data as { reason?: unknown }).reason
    if (typeof reason === 'object' && reason !== null) {
      const kind = (reason as { kind?: unknown }).kind
      if (typeof kind === 'string') return kind
    }
  }
  return 'unknown'
}

/**
 * The deterministic fold driving the `veripipeReceipts` projection. One event
 * in, the next state out. The contract that keeps the live drive quiet:
 *
 * - `turn/start` clears the per-turn todo accumulator ONLY — the receipt log is
 *   untouched, which is the whole point of this projection. Returns the same
 *   state reference when there is nothing to clear.
 * - `todo/write` records the whole-list counts for the current turn.
 * - `goal/change` updates the running goal identity (or clears it); it is not
 *   reset per turn because goals outlive turns.
 * - `turn/end` mints one receipt from the accumulators, caps the log at
 *   {@link MAX_RECEIPTS}, and resets the per-turn todo accumulator. The goal
 *   carries forward. Only this branch replaces the `receipts` array, so a
 *   `view` of `state.receipts` changes reference only when a receipt is minted.
 * - every other event returns the same state reference (no spurious change).
 *
 * @param state - the current fold state.
 * @param event - the committed session event.
 * @returns the next fold state (the same reference when the event changes nothing).
 */
export function foldEvent(state: ReceiptState, event: FoldEvent): ReceiptState {
  switch (event.type) {
    case 'turn/start': {
      if (state.turnTodos === null) return state
      return { ...state, turnTodos: null }
    }
    case 'todo/write': {
      return { ...state, turnTodos: countTodos(event.data) }
    }
    case 'goal/change': {
      return { ...state, goal: readGoalRef(event.data) }
    }
    case 'turn/end': {
      const endReason = readEndReason(event.data)
      const todos = state.turnTodos
      const receipt: TurnReceipt = {
        turn: readTurn(event.data),
        endReason,
        todos,
        goal: state.goal,
        verdict: { planComplete: computeVerdict(todos, endReason) },
      }
      const kept = state.receipts.length >= MAX_RECEIPTS
        ? state.receipts.slice(state.receipts.length - MAX_RECEIPTS + 1)
        : state.receipts.slice()
      kept.push(receipt)
      return { receipts: kept, turnTodos: null, goal: state.goal }
    }
    default:
      return state
  }
}
