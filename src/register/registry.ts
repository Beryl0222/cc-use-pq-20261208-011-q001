import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

export const STAGES = ["lift", "observe", "align", "weld"] as const;
export type Stage = typeof STAGES[number];

export const STAGE_ROLE = {
  lift: "recorder",
  observe: "observer",
  align: "inspector",
  weld: "reviewer",
} as const satisfies Record<Stage, string>;

export type Role = typeof STAGE_ROLE[Stage];
const ROLES: readonly string[] = Object.values(STAGE_ROLE);

export interface Shift {
  id: string;
  area: string;
  start: string;
  end: string;
  components: string[];
}

export interface Registration {
  shift: string;
  ticket: string;
  component: string;
}

export interface Permission {
  actor: string;
  role: Role;
  area: string;
  start: string;
  end: string;
}

export interface Source {
  id: string;
  stages: Stage[];
  areas: string[];
}

export function isId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);
}

export function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value;
}

export function inWindow(timestamp: string, window: {start: string; end: string}): boolean {
  return window.start <= timestamp && timestamp < window.end;
}

export function isStage(value: string): value is Stage {
  return (STAGES as readonly string[]).includes(value);
}

type Data = Record<string, unknown>;

function object(value: unknown, context: string): Data {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`登记 ${context} 应为对象`);
  }
  return value as Data;
}

function id(value: unknown, context: string): string {
  if (!isId(value)) throw new Error(`登记 ${context} 的编号无效`);
  return value;
}

function list(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`登记 ${context} 应为数组`);
  return value as unknown[];
}

function unique<T>(values: T[], context: string): T[] {
  if (new Set(values).size !== values.length) throw new Error(`登记 ${context} 有重复项`);
  return values;
}

function ids(value: unknown, context: string): string[] {
  return unique(list(value, context).map(item => id(item, context)), context);
}

function timeWindow(row: Data, context: string): {start: string; end: string} {
  const { start, end } = row;
  if (!isTimestamp(start) || !isTimestamp(end) || start >= end) {
    throw new Error(`登记 ${context} 的有效时间范围无效`);
  }
  return { start, end };
}

function put<T>(map: Map<string, T>, key: string, value: T, context: string): void {
  if (map.has(key)) throw new Error(`登记 ${context} 重复：${key}`);
  map.set(key, value);
}

export class Registry {
  readonly fingerprint: string;
  private readonly shifts = new Map<string, Shift>();
  private readonly registrations = new Map<string, Registration>();
  private readonly permissions = new Map<string, Permission[]>();
  private readonly sources = new Map<string, Source>();

  constructor(input: unknown) {
    const data = object(input, "文件");
    this.fingerprint = createHash("sha256").update(JSON.stringify(data)).digest("hex");
    for (const item of list(data.shifts, "交班")) {
      const row = object(item, "交班");
      const shift: Shift = {
        id: id(row.id, "交班"),
        area: id(row.area, "作业段"),
        ...timeWindow(row, "交班"),
        components: ids(row.components, "构件"),
      };
      if (!shift.components.length) throw new Error("交班需要至少一个登记构件");
      put(this.shifts, shift.id, shift, "交班");
    }
    for (const item of list(data.registrations, "作业票")) {
      const row = object(item, "作业票");
      const registration: Registration = {
        shift: id(row.shift, "作业票交班"),
        ticket: id(row.ticket, "作业票"),
        component: id(row.component, "作业票构件"),
      };
      if (!this.shifts.get(registration.shift)?.components.includes(registration.component)) {
        throw new Error("作业票构件必须属于登记的交班范围");
      }
      const key = this.ticketKey(registration.shift, registration.ticket);
      put(this.registrations, key, registration, "作业票");
    }
    const areas = new Set([...this.shifts.values()].map(shift => shift.area));
    for (const item of list(data.permissions, "许可")) {
      const row = object(item, "许可");
      if (typeof row.role !== "string" || !ROLES.includes(row.role)) {
        throw new Error("登记角色无效");
      }
      const permission: Permission = {
        actor: id(row.actor, "人员"),
        role: row.role as Role,
        area: id(row.area, "许可作业段"),
        ...timeWindow(row, "许可"),
      };
      if (!areas.has(permission.area)) throw new Error("许可作业段未登记");
      const key = this.permissionKey(permission.actor, permission.role, permission.area);
      const windows = this.permissions.get(key) ?? [];
      if (windows.some(previous =>
        permission.start < previous.end && previous.start < permission.end)) {
        throw new Error("同一人员、角色及作业段的许可时段重叠");
      }
      windows.push(permission);
      this.permissions.set(key, windows);
    }
    for (const item of list(data.sources, "来源")) {
      const row = object(item, "来源");
      const stages: Stage[] = [];
      for (const stage of list(row.stages, "来源工序")) {
        if (typeof stage !== "string" || !isStage(stage)) throw new Error("来源工序无效");
        stages.push(stage);
      }
      const source: Source = {
        id: id(row.id, "来源"),
        stages: unique(stages, "来源工序"),
        areas: ids(row.areas, "来源作业段"),
      };
      if (!source.stages.length || !source.areas.length || source.areas.some(area => !areas.has(area))) {
        throw new Error("来源需有工序和已登记的作业段");
      }
      put(this.sources, source.id, source, "来源");
    }
  }

  shift(id: string): Shift | undefined {
    return this.shifts.get(id);
  }

  source(id: string): Source | undefined {
    return this.sources.get(id);
  }

  registration(shift: string, ticket: string): Registration | undefined {
    return this.registrations.get(this.ticketKey(shift, ticket));
  }

  permits(actor: string, role: Role, area: string, timestamp: string): boolean {
    const windows = this.permissions.get(this.permissionKey(actor, role, area)) ?? [];
    return windows.some(window => inWindow(timestamp, window));
  }

  private ticketKey(shift: string, ticket: string): string {
    return `${shift}/${ticket}`;
  }

  private permissionKey(actor: string, role: Role, area: string): string {
    return `${actor}/${role}/${area}`;
  }
}

export async function readRegistry(path: string): Promise<Registry> {
  const limit = 1024 * 1024;
  const file = await open(path, "r");
  try {
    const data = Buffer.allocUnsafe(limit + 1);
    let size = 0;
    while (size < data.length) {
      const { bytesRead } = await file.read(data, size, data.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > limit) throw new Error("登记文件超过 1 MiB");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    return new Registry(JSON.parse(decoder.decode(data.subarray(0, size))));
  } finally {
    await file.close();
  }
}
