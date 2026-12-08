import type { CsvRecord, Span } from "../tabular/csv.js";
import { inWindow, isId, isStage, isTimestamp, STAGE_ROLE } from "./registry.js";
import type { Registry, Role, Source, Stage } from "./registry.js";

export const HEADER = [
  "evidence", "shift", "ticket", "stage", "actor", "role", "observed_at", "finding", "note",
] as const;

export type Finding = "clear" | "hold";

export interface Evidence {
  id: string;
  shift: string;
  ticket: string;
  component: string;
  stage: Stage;
  actor: string;
  role: Role;
  observedAt: string;
  finding: Finding;
  note: string;
}

export interface Reference {
  source: string;
  digest: string;
  index: number;
  span: Span;
}

export interface Admitted {
  kind: "admitted";
  index: number;
  span: Span;
  evidence: Evidence;
}

export type RejectionCode =
  | "field_count"
  | "field_value"
  | "unknown_shift"
  | "unknown_ticket"
  | "outside_shift"
  | "source_scope"
  | "role_mismatch"
  | "role_denied";

export interface Rejected {
  kind: "rejected";
  index: number;
  span: Span;
  code: RejectionCode;
  evidenceId?: string;
  shift?: string;
  component?: string;
}

export type IntakeRecord = Admitted | Rejected;

export function matchesHeader(fields: string[]): boolean {
  return fields.length === HEADER.length && HEADER.every((name, index) => fields[index] === name);
}

export function interpret(row: CsvRecord, source: Source, registry: Registry): IntakeRecord {
  const [evidenceId, shiftId, ticket, stage, actor, role, observedAt, finding, note] = row.fields;
  const anchor = { index: row.index, span: row.span };
  const claimed = {
    ...(isId(evidenceId) ? { evidenceId } : {}),
    ...(isId(shiftId) ? { shift: shiftId } : {}),
  };
  const reject = (code: RejectionCode, component?: string): Rejected => ({
    kind: "rejected",
    ...anchor,
    ...claimed,
    ...(component ? { component } : {}),
    code,
  });
  if (row.fields.length !== HEADER.length) return reject("field_count");
  if (!isId(evidenceId) || !isId(shiftId) || !isId(ticket) || !isId(actor) ||
      !stage || !isStage(stage) || !isTimestamp(observedAt) || note === undefined ||
      (finding !== "clear" && finding !== "hold")) {
    return reject("field_value");
  }
  const shift = registry.shift(shiftId);
  if (!shift) return reject("unknown_shift");
  const registration = registry.registration(shiftId, ticket);
  if (!registration) return reject("unknown_ticket");
  const { component } = registration;
  if (!inWindow(observedAt, shift)) return reject("outside_shift", component);
  if (!source.stages.includes(stage) || !source.areas.includes(shift.area)) {
    return reject("source_scope", component);
  }
  const expectedRole = STAGE_ROLE[stage];
  if (role !== expectedRole) return reject("role_mismatch", component);
  if (!registry.permits(actor, expectedRole, shift.area, observedAt)) {
    return reject("role_denied", component);
  }
  return {
    kind: "admitted",
    ...anchor,
    evidence: {
      id: evidenceId,
      shift: shiftId,
      ticket,
      component,
      stage,
      actor,
      role: expectedRole,
      observedAt,
      finding,
      note,
    },
  };
}
