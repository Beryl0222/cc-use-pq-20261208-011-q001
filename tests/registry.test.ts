import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Registry, readRegistry, isTimestamp } from "../src/register/registry.js";
import { interpret, matchesHeader, HEADER } from "../src/register/intake.js";
import type { CsvRecord } from "../src/tabular/csv.js";
import { fields, TIMES, temporary } from "./support.js";

function record(fields: string[]): CsvRecord {
  return { kind: "record", index: 2, span: { start: 72, end: 84 }, fields };
}

async function input() {
  return JSON.parse(await readFile("fixtures/registry.json", "utf8"));
}

test("相同票号由交班范围确定，来源和人员许可分别生效", async () => {
  const registry = new Registry(await input());
  const field = registry.source("field")!;
  const accepted = interpret(record(fields(0)), field, registry);
  assert.equal(accepted.kind, "admitted");
  if (accepted.kind !== "admitted") throw new Error("合成登记应允许此工序");
  assert.deepEqual(accepted.evidence, {
    id: "S-0", shift: "day", ticket: "T17", component: "A17", stage: "lift",
    actor: "lin", role: "recorder", observedAt: TIMES[0], finding: "clear", note: "",
  });
  assert.equal(registry.registration("day", "T17")?.shift, "day");
  assert.equal(registry.registration("night", "T17")?.shift, "night");
  assert.equal(registry.registration("annex", "T17"), undefined);
  assert.deepEqual(interpret(record(fields(0, { shift: "annex", ticket: "TX" })), field, registry), {
    kind: "rejected", index: 2, span: { start: 72, end: 84 },
    evidenceId: "S-0", shift: "annex", component: "D50", code: "source_scope",
  });
  assert.equal(interpret(record(fields(0, { shift: "annex", ticket: "TX" })),
    registry.source("annex")!, registry).kind, "admitted");
});

test("拒绝原因保留票号查找与授权的实际区别", async () => {
  const registry = new Registry(await input());
  const source = registry.source("copies")!;
  const rows = [
    { fields: fields(0).slice(0, -1), code: "field_count", component: undefined },
    { fields: fields(0, { finding: "unknown" }), code: "field_value", component: undefined },
    { fields: fields(0, { shift: "missing" }), code: "unknown_shift", component: undefined },
    { fields: fields(0, { ticket: "wrong" }), code: "unknown_ticket", component: undefined },
    { fields: fields(0, { at: "2026-11-30T16:00:00.000Z" }), code: "outside_shift", component: "A17" },
    { fields: fields(0, { role: "reviewer" }), code: "role_mismatch", component: "A17" },
    { fields: fields(0, { actor: "ren" }), code: "role_denied", component: "A17" },
  ];
  for (const item of rows) {
    const result = interpret(record(item.fields), source, registry);
    assert.equal(result.kind, "rejected");
    if (result.kind !== "rejected") throw new Error("应拒绝不适用的材料");
    assert.equal(result.code, item.code);
    assert.equal(result.component, item.component);
    assert.deepEqual(result.span, { start: 72, end: 84 });
  }
});

test("时间输入按 UTC 精确到毫秒，窗口含开始不含结束", async () => {
  for (const time of ["2026-02-29T00:00:00.000Z", "2026-02-01T24:00:00.000Z",
    "2026-02-01T00:00:00Z", "2026-02-01T08:00:00.000+08:00", "2026-2-1T00:00:00.000Z"]) {
    assert.equal(isTimestamp(time), false, time);
  }
  assert.equal(isTimestamp("2024-02-29T00:00:00.000Z"), true);
  const value = await input();
  const permit = value.permissions[0];
  permit.start = TIMES[0];
  permit.end = TIMES[1];
  const registry = new Registry(value);
  assert.equal(registry.permits("lin", "recorder", "yard", TIMES[0]), true);
  assert.equal(registry.permits("lin", "recorder", "yard", TIMES[1]), false);
  assert.equal(registry.permits("lin", "recorder", "yard", "2026-11-30T08:00:59.999Z"), false);
  const source = registry.source("copies")!;
  const night = interpret(record(fields(1, { shift: "night", at: "2026-11-30T16:00:00.000Z" })),
    source, registry);
  assert.equal(night.kind, "admitted");
});

test("登记非法关系在服务打开前报错，接续许可不视为重叠", async () => {
  const base = await input();
  assert.throws(() => new Registry({ ...base, shifts: [...base.shifts, base.shifts[0]] }), /交班\s+重复/);
  const badTicket = { ...base.registrations[0], component: "unknown" };
  assert.throws(() => new Registry({ ...base, registrations: [badTicket] }), /交班范围/);
  const invalidSource = { ...base.sources[0], areas: ["unregistered"] };
  assert.throws(() => new Registry({ ...base, sources: [invalidSource] }), /来源需有/);
  const duplicateRole = { ...base.permissions[0], start: TIMES[1] };
  assert.throws(() => new Registry({ ...base, permissions: [...base.permissions, duplicateRole] }), /时段重叠/);
  const adjacentRole = {
    ...base.permissions[0], start: base.permissions[0].end, end: "2026-12-02T00:00:00.000Z",
  };
  const registry = new Registry({ ...base, permissions: [...base.permissions, adjacentRole] });
  assert.equal(registry.permits("lin", "recorder", "yard", adjacentRole.start), true);
  assert.equal(registry.permits("lin", "recorder", "yard", adjacentRole.end), false);
  assert.equal(matchesHeader([...HEADER]), true);
  assert.equal(matchesHeader([...HEADER].reverse()), false);
  assert.equal(matchesHeader([...HEADER, ""]), false);
});

test("登记文件的编码与字节边界独立验证", async t => {
  const path = join(await temporary(t), "registry.json");
  await writeFile(path, Buffer.from([0xc0, 0x80]));
  await assert.rejects(readRegistry(path), /encoded data/);
  await writeFile(path, Buffer.alloc(1024 * 1024 + 1, 0x20));
  await assert.rejects(readRegistry(path), /1 MiB/);
  const json = await readFile("fixtures/registry.json");
  await writeFile(path, Buffer.concat([json, Buffer.alloc(1024 * 1024 - json.length, 0x20)]));
  const registry = await readRegistry(path);
  assert.equal(registry.shift("day")?.components.length, 3);
});
