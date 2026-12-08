import { STAGES } from "../register/registry.js";
import type { Stage } from "../register/registry.js";
import type { Evidence, Reference, RejectionCode } from "../register/intake.js";
import { RequestError } from "../ledger/contracts.js";
import type { Ledger } from "../ledger/receive.js";

export interface EvidenceVersion {
  evidence: Evidence;
  originals: Reference[];
}

export interface Rejection {
  code: RejectionCode;
  component?: string;
  evidenceId?: string;
  original: Reference;
}

export type Finding =
  | { code: "missing"; stage: Stage }
  | { code: "competing_records"; stage: Stage; evidenceIds: string[] }
  | { code: "identity_conflict"; evidenceId: string }
  | { code: "held"; stage: Stage; evidenceId: string }
  | { code: "out_of_order"; earlier: Stage; later: Stage };

export interface ComponentReview {
  component: string;
  status: "complete" | "incomplete" | "blocked";
  findings: Finding[];
  stages: Record<Stage, EvidenceVersion[]>;
}

export interface ShiftReview {
  shift: string;
  area: string;
  start: string;
  end: string;
  complete: string[];
  components: ComponentReview[];
  rejected: Rejection[];
  quarantined: Array<{ source: string; digest: string; problem: string }>;
  duplicateOriginals: number;
}

export interface ReviewBudget {
  references: number;
  bytes: number;
}

const DEFAULT_BUDGET = { references: 8192, bytes: 8 * 1024 * 1024 };

type Versions = Map<string, Map<string, EvidenceVersion>>;

function emptyStages(): ComponentReview["stages"] {
  return { lift: [], observe: [], align: [], weld: [] };
}

function examine(
  component: string,
  stages: ComponentReview["stages"],
  identityConflicts: ReadonlySet<string>,
): ComponentReview {
  const findings: Finding[] = [];
  for (const evidenceId of identityConflicts) findings.push({ code: "identity_conflict", evidenceId });
  for (const stage of STAGES) {
    const values = stages[stage];
    if (values.length === 0) findings.push({ code: "missing", stage });
    if (values.length > 1) {
      findings.push({
        code: "competing_records",
        stage,
        evidenceIds: [...new Set(values.map(value => value.evidence.id))],
      });
    }
    for (const value of values) {
      if (value.evidence.finding === "hold") {
        findings.push({ code: "held", stage, evidenceId: value.evidence.id });
      }
    }
  }
  let previous: Evidence | undefined;
  for (const stage of STAGES) {
    const candidates = stages[stage];
    if (candidates.length !== 1) continue;
    const next = candidates[0]!.evidence;
    if (previous && previous.observedAt >= next.observedAt) {
      findings.push({ code: "out_of_order", earlier: previous.stage, later: next.stage });
    }
    previous = next;
  }
  let status: ComponentReview["status"] = "complete";
  if (findings.some(finding => finding.code !== "missing")) status = "blocked";
  else if (findings.length) status = "incomplete";
  return { component, status, findings, stages };
}

function addVersion(versions: Versions, evidence: Evidence, reference: Reference): void {
  let group = versions.get(evidence.id);
  if (!group) {
    group = new Map();
    versions.set(evidence.id, group);
  }
  const key = JSON.stringify(evidence);
  const existing = group.get(key);
  if (existing) existing.originals.push(reference);
  else group.set(key, { evidence, originals: [reference] });
}

function distribute(
  versions: Versions,
  components: Map<string, ComponentReview["stages"]>,
): { conflicts: Map<string, Set<string>>; duplicateOriginals: number } {
  let duplicateOriginals = 0;
  const conflicts = new Map<string, Set<string>>();
  for (const [id, group] of versions) {
    for (const value of group.values()) {
      const { component, stage } = value.evidence;
      const stages = components.get(component);
      if (!stages) throw new Error("登记构件与归档证据不一致");
      stages[stage].push(value);
      duplicateOriginals += value.originals.length - 1;
      if (group.size > 1) {
        const ids = conflicts.get(component) ?? new Set();
        ids.add(id);
        conflicts.set(component, ids);
      }
    }
  }
  return { conflicts, duplicateOriginals };
}

export async function reviewShift(
  ledger: Ledger,
  shiftId: string,
  budget: ReviewBudget = DEFAULT_BUDGET,
): Promise<ShiftReview> {
  const shift = ledger.registry.shift(shiftId);
  if (!shift) throw new RequestError(404, "shift_missing", "交班范围未登记");
  const versions: Versions = new Map();
  const rejected: Rejection[] = [];
  const quarantined: ShiftReview["quarantined"] = [];
  let referenceCount = 0;
  let referenceBytes = 0;
  const catalog = await ledger.documents.list();
  for (const id of catalog) {
    const source = ledger.registry.source(id.source);
    if (!source) throw new Error("档案来源未登记");
    const manifest = await ledger.documents.manifest(id);
    if (manifest.status === "quarantined") {
      if (source.areas.includes(shift.area)) {
        quarantined.push({ ...id, problem: manifest.problem ?? "archive_quarantine" });
      }
      continue;
    }
    for await (const row of ledger.documents.rows(id)) {
      if (row.kind !== "admitted" && row.kind !== "rejected") continue;
      const scope = row.kind === "admitted" ? row.evidence.shift : row.shift;
      if (scope !== shift.id) continue;
      referenceCount++;
      referenceBytes += row.span.end - row.span.start;
      if (referenceCount > budget.references || referenceBytes > budget.bytes) {
        throw new RequestError(422, "review_limit", "交班依据超过单次复核容量");
      }
      const reference: Reference = { ...id, index: row.index, span: row.span };
      if (row.kind === "admitted") addVersion(versions, row.evidence, reference);
      else rejected.push({
        code: row.code,
        ...(row.component ? { component: row.component } : {}),
        ...(row.evidenceId ? { evidenceId: row.evidenceId } : {}),
        original: reference,
      });
    }
  }
  const components = new Map(shift.components.map(component => [component, emptyStages()]));
  const { conflicts, duplicateOriginals } = distribute(versions, components);
  const results = Array.from(components, ([component, stages]) =>
    examine(component, stages, conflicts.get(component) ?? new Set()));
  return {
    shift: shift.id,
    area: shift.area,
    start: shift.start,
    end: shift.end,
    complete: results.filter(result => result.status === "complete").map(result => result.component),
    components: results,
    rejected,
    quarantined,
    duplicateOriginals,
  };
}
