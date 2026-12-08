import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { RequestError } from "../src/ledger/contracts.js";
import { Ledger } from "../src/ledger/receive.js";
import { reviewShift } from "../src/shift/review.js";
import { csv, fields, newLedger } from "./support.js";

function code(value: string) {
  return (error: unknown) => error instanceof RequestError && error.code === value;
}

const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

async function begin(ledger: Ledger, source: string, upload: string, total?: number) {
  return await ledger.beginUpload(source, upload, total ?? null);
}

/** Appends bytes as one segment and returns the result. */
async function segment(
  ledger: Ledger,
  source: string,
  upload: string,
  previous: string,
  seq: number,
  bytes: Buffer,
  options: { end?: boolean } = {},
) {
  return await ledger.appendUpload(source, upload, {
    previous, seq, digest: digest(bytes), end: options.end,
  }, (async function* () { yield bytes; })());
}

test("分段上传在跨行说明中断后从确认位置续传，只留一份来源记录", async t => {
  const { ledger } = await newLedger(t);
  const rows = [
    fields(0),
    fields(1, { note: "跨行说明\r\n第二行仍在同一字段" }),
    fields(2),
    fields(3),
  ];
  const document = csv(rows);
  const cut = document.indexOf(Buffer.from("跨行说明")) + 3;
  assert.ok(cut > 0 && cut < document.length);

  const opened = await begin(ledger, "copies", "night-a", document.length);
  assert.equal(opened.confirmed.offset, 0);
  assert.equal(opened.status, "receiving");
  assert.equal(opened.total, document.length);
  assert.equal((await reviewShift(ledger, "day")).complete.length, 0);

  const first = await segment(ledger, "copies", "night-a", opened.confirmed.version, 1, document.subarray(0, cut));
  assert.equal(first.receipt.confirmed.offset, cut);
  assert.equal(first.receipt.segments.length, 1);
  assert.equal(first.receipt.segments[0]!.length, cut);
  assert.match(first.receipt.segments[0]!.version, /^[0-9a-f]{64}$/);
  // Only complete records count while the note is still half received.
  assert.equal((await reviewShift(ledger, "day")).complete.length, 0);
  assert.equal(first.manifest, undefined);

  // The same boundary re-sent is acknowledged, not recorded twice.
  const replay = await segment(ledger, "copies", "night-a", opened.confirmed.version, 1, document.subarray(0, cut));
  assert.equal(replay.replay, true);
  assert.deepEqual(replay.receipt.segments, first.receipt.segments);

  const rest = document.subarray(cut);
  const second = await segment(ledger, "copies", "night-a", first.receipt.confirmed.version, 2, rest);
  assert.equal(second.receipt.status, "indexed");
  assert.equal(second.receipt.confirmed.offset, document.length);
  assert.deepEqual(second.receipt.segments.map(segment => segment.length), [cut, rest.length]);
  assert.equal(second.manifest?.digest, digest(document));
  assert.equal(second.manifest?.bytes, document.length);
  assert.equal(second.manifest?.status, "indexed");
  assert.equal((await reviewShift(ledger, "day")).complete.length > 0, true);

  const final = await ledger.documents.original(second.manifest!, 2);
  assert.deepEqual(final.bytes, document.subarray(final.span.start, final.span.end));
  assert.match(final.bytes.toString("utf8"), /跨行说明\r\n第二行/);
  assert.equal((await ledger.documents.list()).length, 1);
});

test("分段版本错误被隔离，确认位置保持可查", async t => {
  const { ledger } = await newLedger(t);
  const document = csv([fields(0), fields(1), fields(2), fields(3)]);
  const opened = await begin(ledger, "copies", "bad-version");
  const cut = document.indexOf(Buffer.from("S-1"));
  const step = await segment(ledger, "copies", "bad-version", opened.confirmed.version, 1, document.subarray(0, cut));
  assert.equal(step.receipt.confirmed.offset, cut);

  await assert.rejects(
    ledger.appendUpload("copies", "bad-version", { previous: "f".repeat(64), seq: 2 },
      (async function* () { yield Buffer.from("more"); })()),
    code("version_mismatch"),
  );
  const receipt = await ledger.uploadReceipt("copies", "bad-version");
  assert.equal(receipt.confirmed.offset, cut);
  assert.equal(receipt.rejected.length, 1);
  assert.equal(receipt.rejected[0]!.reason, "version_mismatch");
  assert.equal(receipt.status, "receiving");
  assert.equal((await reviewShift(ledger, "day")).complete.length, 0);

  // The live position is still usable after a rejected raid.
  const next = await segment(ledger, "copies", "bad-version", receipt.confirmed.version, 2, document.subarray(cut));
  assert.equal(next.receipt.status, "indexed");
  assert.equal(next.manifest?.digest, digest(document));
});

test("未封包和半条说明不会让待办消失，补齐后按最终原件范围可查", async t => {
  const { ledger } = await newLedger(t);
  const document = csv([fields(0), fields(1), fields(2), fields(3, { note: "最后一条\r\n注释" })]);
  const opened = await begin(ledger, "copies", "half");
  const at = document.indexOf(Buffer.from("最后一条")) + 2;
  await segment(ledger, "copies", "half", opened.confirmed.version, 1, document.subarray(0, at));
  let report = await reviewShift(ledger, "day");
  assert.deepEqual(report.complete, []);
  assert.equal(report.components[0]!.status, "incomplete");
  // Evidence only counts once the package is complete; every stage still
  // needs a record, even those whose rows arrived in full pieces.
  assert.deepEqual(report.components[0]!.findings.filter(f => f.code === "missing").map(f => f.stage),
    ["lift", "observe", "align", "weld"]);
  assert.equal((await ledger.documents.list()).length, 0);

  const rest = await segment(ledger, "copies", "half", (await ledger.uploadReceipt("copies", "half")).confirmed.version, 2,
    document.subarray(at), { end: true });
  assert.equal(rest.receipt.status, "indexed");
  report = await reviewShift(ledger, "day");
  assert.deepEqual(report.complete, ["A17"]);
  const weld = report.components[0]!.stages.weld[0]!;
  const original = await ledger.documents.original({ source: "copies", digest: rest.manifest!.digest }, weld.originals[0]!.index);
  assert.deepEqual(original.bytes, document.subarray(original.span.start, original.span.end));
  assert.match(original.bytes.toString(), /最后一条\r\n注释/);
});

test("恢复只读状态文件，不重读确认原档，并保留收件目录", async t => {
  const { ledger, root, registry } = await newLedger(t);
  const document = csv([fields(0), fields(1), fields(2)]);
  const opened = await begin(ledger, "copies", "resume");
  const cut = document.indexOf(Buffer.from("S-2"));
  await segment(ledger, "copies", "resume", opened.confirmed.version, 1, document.subarray(0, cut));

  const restarted = new Ledger(registry, root);
  await restarted.initialize();
  const receipt = await restarted.uploadReceipt("copies", "resume");
  assert.equal(receipt.confirmed.offset, cut);
  assert.equal(receipt.recoveredBytes, 0);
  const tail = await restarted.documents.readSpan(join(root, "uploads", "copies.resume", "original.csv"), { start: 0, end: cut });
  assert.deepEqual(tail, document.subarray(0, cut));
  const resumed = await segment(restarted, "copies", "resume", receipt.confirmed.version, 2, document.subarray(cut), { end: true });
  assert.equal(resumed.manifest?.digest, digest(document));
});

test("声明总长度不足或段摘要不符时确认位置不动", async t => {
  const { ledger } = await newLedger(t);
  const document = csv([fields(0), fields(1)]);
  const opened = await begin(ledger, "copies", "strict", document.length);
  const cut = document.indexOf(Buffer.from("S-1"));

  await assert.rejects(
    ledger.appendUpload("copies", "strict", {
      previous: opened.confirmed.version, seq: 1, digest: "0".repeat(64),
    }, (async function* () { yield document.subarray(0, cut); })()),
    code("segment_digest"),
  );
  let receipt = await ledger.uploadReceipt("copies", "strict");
  assert.equal(receipt.confirmed.offset, 0);
  assert.equal(receipt.rejected[0]!.reason, "digest_mismatch");

  // A duplicate segment number with different content is a conflict.
  await segment(ledger, "copies", "strict", receipt.confirmed.version, 1, document.subarray(0, cut));
  receipt = await ledger.uploadReceipt("copies", "strict");
  await assert.rejects(
    ledger.appendUpload("copies", "strict", { previous: opened.confirmed.version, seq: 1 },
      (async function* () { yield Buffer.from("different"); })()),
    code("duplicate_conflict"),
  );
  receipt = await ledger.uploadReceipt("copies", "strict");
  assert.equal(receipt.confirmed.offset, cut);
  assert.equal(receipt.rejected.at(-1)!.reason, "duplicate_conflict");

  await assert.rejects(
    ledger.appendUpload("copies", "strict", { previous: receipt.confirmed.version, seq: 2 },
      (async function* () { yield Buffer.alloc(document.length, 0x78); })()),
    code("upload_limit"),
  );
  const rest = await segment(ledger, "copies", "strict", receipt.confirmed.version, 2, document.subarray(cut));
  assert.equal(rest.manifest?.digest, digest(document));
});
