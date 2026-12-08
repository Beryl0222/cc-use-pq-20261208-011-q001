import { STAGES } from "../register/registry.js";
import type { Stage } from "../register/registry.js";
import type { Reference } from "../register/intake.js";
import { RequestError } from "../ledger/contracts.js";
import type { ComponentReview, Finding, ShiftReview } from "./review.js";

interface DeskOptions {
  contains?: string;
  status?: ComponentReview["status"];
  after?: string;
  limit: number;
}

interface Action {
  task: "resolve-conflict" | "review-hold" | "check-order" | "obtain-evidence";
  stages: Stage[];
  reason: Finding["code"];
  references: Reference[];
}

function references(row: ComponentReview, stages: readonly Stage[], ids?: Set<string>): Reference[] {
  const selected: Reference[] = [];
  for (const stage of stages) {
    for (const item of row.stages[stage]) {
      if (ids === undefined || ids.has(item.evidence.id)) {
        selected.push(...item.originals);
      }
    }
  }
  return selected;
}

function actionFor(row: ComponentReview, finding: Finding): Action {
  switch (finding.code) {
    case "identity_conflict":
      return {task:"resolve-conflict", stages:[], reason:finding.code,
        references:references(row, STAGES, new Set([finding.evidenceId]))};
    case "competing_records":
      return {task:"resolve-conflict", stages:[finding.stage], reason:finding.code,
        references:references(row, [finding.stage], new Set(finding.evidenceIds))};
    case "held":
      return {task:"review-hold", stages:[finding.stage], reason:finding.code,
        references:references(row, [finding.stage], new Set([finding.evidenceId]))};
    case "out_of_order": {
      const stages = [finding.earlier, finding.later];
      return {task:"check-order", stages, reason:finding.code, references:references(row, stages)};
    }
    case "missing":
      return {task:"obtain-evidence", stages:[finding.stage], reason:finding.code, references:[]};
  }
}

const urgency: Record<Action["task"], number> = {
  "resolve-conflict":0, "review-hold":1, "check-order":2, "obtain-evidence":3,
};

function deskRow(row: ComponentReview) {
  const actions = row.findings.map(finding => actionFor(row, finding));
  actions.sort((a,b) => urgency[a.task] - urgency[b.task]);
  return {
    component:row.component,
    status:row.status,
    actions,
    acceptedStages:STAGES.filter(stage => row.stages[stage].length === 1),
  };
}

function textOrder(a: string, b: string): number {
  return a < b ? -1 : Number(a > b);
}

export function deskReport(review: ShiftReview, options: DeskOptions) {
  if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 100) {
    throw new RequestError(400, "desk_limit", "交班待办一次查询 1 到 100 个构件");
  }
  const candidates = review.components.filter(row =>
    (options.status === undefined || options.status === row.status) &&
    (options.contains === undefined || row.component.includes(options.contains)),
  );
  const ordered = candidates.sort((a,b) => textOrder(a.component, b.component));
  if (options.after && !ordered.some(row => row.component === options.after)) {
    throw new RequestError(400, "desk_cursor", "该续页位置不属于当前筛选条件");
  }
  const start = options.after ? ordered.findIndex(row => row.component === options.after) + 1 : 0;
  const page = ordered.slice(start, start + options.limit);
  return {
    shift: review.shift,
    area: review.area,
    total: ordered.length,
    next: start + page.length < ordered.length ? page.at(-1)!.component : null,
    components: page.map(deskRow),
    quarantineCount: review.quarantined.length,
  };
}
