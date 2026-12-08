import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { RequestError } from "../src/ledger/contracts.js";
import { Ledger } from "../src/ledger/receive.js";
import { Registry } from "../src/register/registry.js";
import { reviewShift } from "../src/shift/review.js";
import { chunks, csv, csvHeader, csvRow, everyByte, fields, fixtures, newLedger, TIMES } from "./support.js";

function requestCode(code: string) {
  return (error: unknown) => error instanceof RequestError && error.code === code;
}

test("跨来源完整交班可查到所有原件，旧材料不形成额外证据", async t => {
  const { ledger } = await newLedger(t);
  const data = await fixtures();
  const early = await ledger.ingest("desk", chunks(data.desk));
  assert.equal(early.manifest.status, "indexed");
  assert.deepEqual((await reviewShift(ledger, "day")).complete, []);

  const arrival = await ledger.ingest("field", chunks(data.field, everyByte(data.field)));
  assert.equal(arrival.replay, false);
  assert.equal(arrival.manifest.digest, createHash("sha256").update(data.field).digest("hex"));
  const report = await reviewShift(ledger, "day");
  assert.deepEqual(report.complete, ["A17"]);
  assert.deepEqual(report.components.map(row => [row.component, row.status]), [
    ["A17", "complete"], ["B28", "incomplete"], ["C31", "incomplete"],
  ]);
  const versions = report.components[0]!.stages;
  for (const [stage, list] of Object.entries(versions)) {
    assert.equal(list.length, 1, stage);
    const original = list[0]!.originals[0]!;
    const raw = await ledger.documents.original(original, original.index, original.span);
    const source = original.source === "field" ? data.field : data.desk;
    assert.deepEqual(raw.bytes, source.subarray(original.span.start, original.span.end));
    assert.match(raw.bytes.toString("utf8"), new RegExp(`^${list[0]!.evidence.id},`));
  }
  assert.match(versions.lift[0]!.evidence.note, /复核\r\n备注含 "双引号" 和 🧾/);

  const replay = await ledger.ingest("field", chunks(data.field));
  assert.equal(replay.replay, true);
  assert.deepEqual(replay.manifest, arrival.manifest);
  assert.deepEqual(await reviewShift(ledger, "day"), report);
  assert.equal((await ledger.documents.list()).length, 2);
});

test("物理文档不同的同一逻辑证据合并但保留全部字节范围", async t => {
  const { ledger } = await newLedger(t);
  const base = [fields(0, { note: '日册, "已收"' }), fields(1), fields(2), fields(3)];
  const left = await ledger.ingest("copies", chunks(csv(base)));
  const right = await ledger.ingest("field", chunks(csv([base[0]!], true)));
  assert.notEqual(left.manifest.digest, right.manifest.digest);
  const report = await reviewShift(ledger, "day");
  assert.deepEqual(report.complete, ["A17"]);
  assert.equal(report.duplicateOriginals, 1);
  const lift = report.components[0]!.stages.lift;
  assert.equal(lift.length, 1);
  assert.deepEqual(lift[0]!.originals.map(ref => ref.source), ["copies", "field"]);
  const rawLeft = await ledger.documents.original(lift[0]!.originals[0]!, 2);
  const rawRight = await ledger.documents.original(lift[0]!.originals[1]!, 2);
  assert.notDeepEqual(rawLeft.bytes, rawRight.bytes);
  assert.deepEqual(rawLeft.bytes, Buffer.from(csvRow(base[0]!)));
  assert.deepEqual(rawRight.bytes, Buffer.from(csvRow(base[0]!, true)));
});

test("权限拒绝保留分类和字节引用，无法填补缺项", async t => {
  const { ledger } = await newLedger(t);
  const permitted = [fields(0), fields(1), fields(2)];
  await ledger.ingest("copies", chunks(csv(permitted)));
  await ledger.ingest("field", chunks(csv([fields(3, { id: "BAD-SOURCE" })])));
  const deniedRows = [
    fields(3, { id: "BAD-ROLE", role: "inspector" }),
    fields(3, { id: "BAD-ACTOR", actor: "qiao" }),
    fields(3, { id: "BAD-TICKET", ticket: "unregistered" }),
    fields(3, { id: "BAD-TIME", at: "2026-11-30T16:00:00.000Z" }),
  ];
  await ledger.ingest("desk", chunks(csv(deniedRows)));
  const report = await reviewShift(ledger, "day");
  const component = report.components[0]!;
  assert.equal(component.status, "incomplete");
  assert.deepEqual(component.findings, [{ code: "missing", stage: "weld" }]);
  assert.deepEqual(report.rejected.map(row => [row.evidenceId, row.code]), [
    ["BAD-ROLE", "role_mismatch"], ["BAD-ACTOR", "role_denied"],
    ["BAD-TICKET", "unknown_ticket"], ["BAD-TIME", "outside_shift"], ["BAD-SOURCE", "source_scope"],
  ]);
  for (const rejection of report.rejected) {
    const ref = rejection.original;
    const original = await ledger.documents.original(ref, ref.index, ref.span);
    assert.match(original.bytes.toString(), new RegExp(`^${rejection.evidenceId},`));
  }
  await ledger.ingest("desk", chunks(csv([fields(3)])));
  const completed = await reviewShift(ledger, "day");
  assert.deepEqual(completed.complete, ["A17"]);
  assert.equal(completed.rejected.length, 5);
});

test("同构件冲突保留双方依据，不随文件到达顺序改变", async t => {
  const { ledger } = await newLedger(t);
  const { ledger: reversed } = await newLedger(t);
  const full = csv([fields(0), fields(1), fields(2), fields(3)]);
  const two = csv([fields(1, { id: "OTHER", finding: "hold", note: "记录待核" })]);
  await ledger.ingest("copies", chunks(full));
  assert.deepEqual((await reviewShift(ledger, "day")).complete, ["A17"]);
  await ledger.ingest("field", chunks(two));
  await reversed.ingest("field", chunks(two, everyByte(two)));
  await reversed.ingest("copies", chunks(full));
  const report = await reviewShift(ledger, "day");
  assert.deepEqual(report, await reviewShift(reversed, "day"));
  assert.deepEqual(report.complete, []);
  const component = report.components[0]!;
  assert.equal(component.status, "blocked");
  assert.deepEqual(component.findings, [
    { code: "competing_records", stage: "observe", evidenceIds: ["S-1", "OTHER"] },
    { code: "held", stage: "observe", evidenceId: "OTHER" },
  ]);
  for (const version of component.stages.observe) {
    const ref = version.originals[0]!;
    const original = await ledger.documents.original(ref, ref.index, ref.span);
    assert.match(original.bytes.toString(), new RegExp(`^${version.evidence.id},`));
  }
});

test("同身份在两个构件上冲突，但不传播到另一交班", async t => {
  const { ledger } = await newLedger(t);
  const records = [
    fields(0, { id: "SHARED" }),
    fields(0, { id: "SHARED", ticket: "T28" }),
    fields(0, { id: "SHARED", shift: "night", at: "2026-11-30T16:01:00.000Z" }),
    fields(1), fields(2), fields(3),
  ];
  await ledger.ingest("copies", chunks(csv(records)));
  const day = await reviewShift(ledger, "day");
  assert.equal(day.components[0]!.status, "blocked");
  assert.equal(day.components[1]!.status, "blocked");
  for (const result of day.components.slice(0, 2)) {
    assert.deepEqual(result.findings[0], { code: "identity_conflict", evidenceId: "SHARED" });
    assert.equal(result.stages.lift.length, 1);
  }
  const night = await reviewShift(ledger, "night");
  assert.equal(night.components[0]!.status, "incomplete");
  assert.deepEqual(night.components[0]!.findings, [
    { code: "missing", stage: "observe" }, { code: "missing", stage: "align" },
    { code: "missing", stage: "weld" },
  ]);
});

test("并列和逆序都有明确结果，文件物理行序不代表复核顺序", async t => {
  const { ledger } = await newLedger(t);
  const rows = [
    fields(3, { at: TIMES[3] }),
    fields(2, { at: TIMES[0] }),
    fields(1, { at: TIMES[1] }),
    fields(0, { at: TIMES[1] }),
  ];
  await ledger.ingest("copies", chunks(csv(rows)));
  const result = (await reviewShift(ledger, "day")).components[0]!;
  assert.equal(result.status, "blocked");
  assert.deepEqual(result.findings, [
    { code: "out_of_order", earlier: "lift", later: "observe" },
    { code: "out_of_order", earlier: "observe", later: "align" },
  ]);
  const holds = csv([fields(3, { finding: "hold", ticket: "T28", id: "E28-HOLD" })]);
  await ledger.ingest("desk", chunks(holds));
  const second = (await reviewShift(ledger, "day")).components[1]!;
  assert.equal(second.status, "blocked");
  assert.deepEqual(second.findings.map(item => item.code), ["missing", "missing", "missing", "held"]);
});

test("截断和错误表头隔离整包，早期行和截断片段仍可回查", async t => {
  const { ledger } = await newLedger(t);
  const left = csv([fields(0), fields(1), fields(2), fields(3)]);
  const end = Buffer.from('BROKEN,"未结束\r\n附记');
  const body = Buffer.concat([left, end]);
  const result = await ledger.ingest("copies", chunks(body, everyByte(body)));
  assert.equal(result.manifest.status, "quarantined");
  assert.equal(result.manifest.problem, "unterminated_quote");
  assert.deepEqual(result.manifest.counts, { indexed: 6, admitted: 4, rejected: 0 });
  const page = await ledger.documents.page(result.manifest, 4, 1);
  assert.equal(page.next, 5);
  assert.equal(page.rows[0]!.kind, "admitted");
  const last = await ledger.documents.page(result.manifest, page.next!, 1);
  assert.equal(last.next, null);
  assert.deepEqual(last.rows, [{
    kind: "fault", code: "unterminated_quote", index: 6,
    at: body.length, span: { start: left.length, end: body.length },
  }]);
  const original = await ledger.documents.original(result.manifest, 6, last.rows[0]!.span);
  assert.deepEqual(original.bytes, end);
  const wrong = await ledger.ingest("field", chunks(Buffer.from("not,header\r\n" + left.toString())));
  assert.equal(wrong.manifest.problem, "incorrect_header");
  assert.equal(wrong.manifest.counts.indexed, 1);
  assert.equal((await ledger.documents.page(wrong.manifest, 1, 10)).rows.length, 0);
  const report = await reviewShift(ledger, "day");
  assert.deepEqual(report.complete, []);
  assert.equal(report.components[0]!.stages.lift.length, 0);
  assert.deepEqual(report.quarantined.map(row => row.problem), ["unterminated_quote", "incorrect_header"]);
  assert.equal((await reviewShift(ledger, "annex")).quarantined.length, 0);
});

test("记录超限有回查依据，包体超限与中断接收均不留已提交件", async t => {
  const { ledger, root } = await newLedger(t, { recordBytes: 128, uploadBytes: 320 });
  const message = csv([fields(0, { note: "裂".repeat(45) })]);
  const result = await ledger.ingest("field", chunks(message, everyByte(message)));
  assert.equal(result.manifest.problem, "record_too_large");
  const span = { start: Buffer.byteLength(csvHeader), end: Buffer.byteLength(csvHeader) + 129 };
  const indexed = await ledger.documents.original(result.manifest, 2, span);
  assert.deepEqual(indexed.bytes, message.subarray(span.start, span.end));
  await assert.rejects(ledger.documents.original(result.manifest, 2, { start: span.start, end: span.end - 1 }),
    requestCode("span_mismatch"));
  await assert.rejects(ledger.documents.original(result.manifest, 3), requestCode("row_missing"));

  const tooBig = Buffer.alloc(321, 0x78);
  await assert.rejects(ledger.ingest("field", chunks(tooBig, [110, 320])), requestCode("upload_limit"));
  async function* interrupted() {
    yield Buffer.from(csvHeader);
    throw new Error("传输中止");
  }
  await assert.rejects(ledger.ingest("field", interrupted()), /传输中止/);
  assert.equal((await ledger.documents.list()).length, 1);
  assert.deepEqual(await readdir(join(root, "receiving")), []);
  const valid = await ledger.ingest("field", chunks(csv([fields(0)])));
  assert.equal(valid.manifest.status, "indexed");
  assert.equal((await ledger.documents.list()).length, 2);
});

test("并发重试只公开一次，重启后保留相同原件和交班结果", async t => {
  const { ledger, root, registry } = await newLedger(t);
  const data = csv([fields(0), fields(1)]);
  const [left, right] = await Promise.all([
    ledger.ingest("field", chunks(data, [3, 28])),
    ledger.ingest("field", chunks(data, everyByte(data))),
  ]);
  assert.deepEqual([left.replay, right.replay].sort(), [false, true]);
  assert.deepEqual(left.manifest, right.manifest);
  assert.equal((await ledger.documents.list()).length, 1);
  const replacement = new Ledger(registry, root);
  await replacement.initialize();
  assert.deepEqual(await reviewShift(replacement, "day"), await reviewShift(ledger, "day"));
  const raw = await replacement.documents.original(right.manifest, 3);
  assert.equal(raw.bytes.toString(), csvRow(fields(1)));
  const altered = JSON.parse(await readFile("fixtures/registry.json", "utf8"));
  altered.shifts[0].components.push("new");
  await assert.rejects(new Ledger(new Registry(altered), root).initialize(), /已绑定另一份登记/);
  assert.equal((await replacement.ingest("field", chunks(data))).replay, true);
});

test("复核工作量超过边界时拒绝部分报告", async t => {
  const { ledger } = await newLedger(t, { catalogSize: 2 });
  const row = fields(0);
  await ledger.ingest("field", chunks(csv([row])));
  await assert.rejects(reviewShift(ledger, "day", { references: 400, bytes: 1 }), requestCode("review_limit"));
  await assert.rejects(reviewShift(ledger, "day", { references: 0, bytes: 4096 }), requestCode("review_limit"));
  assert.equal((await reviewShift(ledger, "day")).components[0]!.stages.lift.length, 1);
  await ledger.ingest("field", chunks(csv([fields(1)])));
  await ledger.ingest("copies", chunks(csv([fields(2)])));
  await assert.rejects(reviewShift(ledger, "day"), requestCode("catalog_limit"));
  await assert.rejects(reviewShift(ledger, "missing"), requestCode("shift_missing"));
});
