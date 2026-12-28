import type { PluginContext, SandboxedPlugin } from "emdash/plugin";
import {
  financialEventEvidence, HOST_PROOF_KEY_SETTING, parseHostProofKeyRing, signFinancialEvent,
} from "../../../../src/direct/evidence.js";
import {
  acknowledgeLedgerEvent, claimDueAttempts, claimDueLedgerEvents, claimDueOperations, createAttempt,
  createReversalOperation, directStorage, insertLedgerEvent, releaseLease, rescheduleDue, saveProgress,
  type ClaimOptions, type HeldLease, type LedgerFacts, type NewAttempt, type NewReversalOperation, type Progress,
} from "../../../../src/direct/ledger.js";

import { sales } from "../../../../src/direct/standalone.js";
import type { ReversalOperationRecord } from "../../../../src/direct/types.js";

type ReversalProgress = Progress<ReversalOperationRecord>;

/** Test only: one call to the real ledger code, made from inside the sandbox. */
export type LedgerCall =
  | { op: "sales"; site: Parameters<typeof sales>[0]; ids: string[] }
  | { op: "attempt"; facts: NewAttempt; now: number }
  | { op: "event"; facts: LedgerFacts }
  | { op: "reversal"; facts: NewReversalOperation; now: number }
  | { op: "claim"; rows: "attempts" | "ledger" | "operations"; options: ClaimOptions }
  | { op: "release"; held: HeldLease; now: number }
  | { op: "reschedule"; held: HeldLease; dueAt: number | null; now: number }
  | { op: "ack"; held: HeldLease; now: number }
  | { op: "progress"; held: ReversalOperationRecord; progress: ReversalProgress; now: number; leaseMs: number }
  | { op: "finish"; held: ReversalOperationRecord; progress: ReversalProgress; now: number }
  | { op: "sign"; id: string }
  | { op: "put"; rows: string; id: string; value: unknown }
  | { op: "find"; rows: string; where: Record<string, string> }
  | { op: "staleRevisionWrite"; id: string };

async function run(call: LedgerCall, ctx: PluginContext): Promise<unknown> {
  const { attempts, ledger, operations } = directStorage(ctx.storage);
  switch (call.op) {
    case "sales": return sales(call.site, { attempts, ledger }, call.ids);
    case "attempt": return createAttempt(attempts, call.facts, call.now);
    case "event": return insertLedgerEvent(ledger, call.facts);
    case "reversal": return createReversalOperation(operations, call.facts, call.now);
    case "claim":
      if (call.rows === "attempts") return claimDueAttempts(attempts, call.options);
      if (call.rows === "operations") return claimDueOperations(operations, call.options);
      return claimDueLedgerEvents(ledger, call.options);
    case "release": return releaseLease(ledger, call.held, call.now);
    case "reschedule": return rescheduleDue(ledger, call.held, call.dueAt, call.now);
    case "ack": return acknowledgeLedgerEvent(ledger, call.held, call.now);
    case "progress": return saveProgress(operations, call.held, call.progress, call);
    case "finish": return rescheduleDue(operations, call.held, null, call.now, call.progress);
    case "put": return ctx.storage[call.rows].put(call.id, call.value);
    case "find": return (await ctx.storage[call.rows].query({ where: call.where })).items.map(item => item.id);
    case "sign": {
      const row = await ledger.get(call.id);
      const ring = parseHostProofKeyRing(await ctx.settings.get<string>(HOST_PROOF_KEY_SETTING) ?? "");
      return row && { evidence: financialEventEvidence(row), proof: await signFinancialEvent(row, ring) };
    }
    case "staleRevisionWrite": {
      const before = await ctx.storage.ledger.getVersioned(call.id);
      if (!before) return null;
      const updated = await ctx.storage.ledger.updateIf(call.id, { where: {}, set: { touched: true } });
      return { updated: updated.applied, stale: await ctx.storage.ledger.compareAndSet(call.id, before.revision, before.value) };
    }
  }
}

const plugin: SandboxedPlugin = {
  routes: {
    ledger: {
      public: true,
      methods: ["POST"],
      handler: async (routeCtx, ctx) => {
        try {
          return { value: await run(routeCtx.input as LedgerCall, ctx) };
        } catch (error) {
          return { error: error instanceof Error && "code" in error ? String(error.code) : String(error) };
        }
      },
    },
  },
};
export default plugin;
