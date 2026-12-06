import { DomainValidationError } from "../../domain/errors.js";
import type { CostObservation } from "../contracts/index.js";

export interface GoalBudgetSnapshot {
  readonly budgetMicros: number;
  readonly knownMicros: number;
  readonly reservedMicros: number;
  readonly unknownCount: number;
  readonly remainingMicros: number;
}

export function isMicros(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** One host-owned ledger per goal. A restored snapshot keeps every outstanding reservation. */
export class GoalBudgetLedger {
  private knownMicros: number;
  private reservedMicros: number;
  private unknownCount: number;

  constructor(readonly budgetMicros: number, previous?: GoalBudgetSnapshot) {
    if (!isMicros(budgetMicros) || (previous !== undefined && (previous.budgetMicros !== budgetMicros ||
        !isMicros(previous.knownMicros) || !isMicros(previous.reservedMicros) || !isMicros(previous.unknownCount)))) {
      throw new DomainValidationError("invalid goal budget snapshot");
    }
    this.knownMicros = previous?.knownMicros ?? 0;
    this.reservedMicros = previous?.reservedMicros ?? 0;
    this.unknownCount = previous?.unknownCount ?? 0;
  }

  get snapshot(): GoalBudgetSnapshot {
    return { budgetMicros: this.budgetMicros, knownMicros: this.knownMicros, reservedMicros: this.reservedMicros,
      unknownCount: this.unknownCount, remainingMicros: Math.max(0, this.budgetMicros - this.knownMicros - this.reservedMicros) };
  }

  reserve(maxCostMicros: number): ((cost: CostObservation | undefined) => void) | undefined {
    const { remainingMicros } = this.snapshot;
    if (!isMicros(maxCostMicros) || remainingMicros <= 0 || maxCostMicros > remainingMicros) return undefined;
    this.reservedMicros += maxCostMicros;
    let settled = false;
    return (cost) => {
      if (settled) throw new DomainValidationError("goal budget reservation already settled");
      settled = true;
      if (cost?.state === "known" && isMicros(cost.micros) && cost.micros <= Number.MAX_SAFE_INTEGER - this.knownMicros) {
        this.knownMicros += cost.micros;
        this.reservedMicros -= maxCostMicros;
        return;
      }
      const floor = cost?.state === "unknown" ? Math.max(
        isMicros(cost.reservedMicros) ? cost.reservedMicros : 0,
        isMicros(cost.observedMicros) ? cost.observedMicros : 0
      ) : cost?.state === "known" && isMicros(cost.micros) ? cost.micros : 0;
      const additional = maxCostMicros === 0 && floor === 0 ? this.budgetMicros : Math.max(0, floor - maxCostMicros);
      this.reservedMicros = Math.min(Number.MAX_SAFE_INTEGER, this.reservedMicros + additional);
      this.unknownCount = Math.min(Number.MAX_SAFE_INTEGER, this.unknownCount + 1);
    };
  }
}
