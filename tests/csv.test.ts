import assert from "node:assert/strict";
import { test } from "node:test";
import { CsvParser, parseCsv } from "../src/tabular/csv.js";
import type { CsvEvent, CsvLimits } from "../src/tabular/csv.js";
import { chunks, csvRow, everyByte } from "./support.js";

async function collect(data: Buffer, cuts: number[] = [], options?: CsvLimits) {
  const output: CsvEvent[] = [];
  for await (const event of parseCsv(chunks(data, cuts), options)) output.push(event);
  return output;
}

test("整块、逐字节及单一任意切分产生相同语义和原始位置", async () => {
  const line1 = Buffer.from(csvRow(["立柱甲", '交,接 "原文"\r\n另行 🧾', ""]));
  const line2 = Buffer.from(csvRow(["", '""', "词"]));
  const data = Buffer.concat([line1, line2]);
  const expected = [
    { kind: "record", index: 1, span: { start: 0, end: line1.length },
      fields: ["立柱甲", '交,接 "原文"\r\n另行 🧾', ""] },
    { kind: "record", index: 2, span: { start: line1.length, end: data.length },
      fields: ["", '""', "词"] },
  ];
  assert.deepEqual(await collect(data), expected);
  assert.deepEqual(await collect(data, everyByte(data)), expected);
  for (let cut = 0; cut <= data.length; cut++) {
    assert.deepEqual(await collect(data, [cut]), expected, `字节边界 ${cut}`);
  }
  const doubled = data.indexOf(Buffer.from('""')) + 1;
  const embedded = data.indexOf(Buffer.from("\r\n")) + 1;
  const utf8 = data.indexOf(Buffer.from("🧾")) + 2;
  assert.deepEqual(await collect(data, [1, doubled, embedded, utf8, line1.length - 1]), expected);
});

test("原始范围字节和字段编码不同，且跨行只计一条记录", async () => {
  const a = Buffer.from('"甲\n乙\r丙","丁\r\n戊"\r\n');
  const b = Buffer.from('",",""""\r\n');
  const data = Buffer.concat([a, b]);
  const records = await collect(data, [a.length - 1, a.length, a.length + 2]);
  assert.equal(records.length, 2);
  assert.deepEqual(records[0], {
    kind: "record", index: 1, span: { start: 0, end: a.length },
    fields: ["甲\n乙\r丙", "丁\r\n戊"],
  });
  assert.deepEqual(records[1], {
    kind: "record", index: 2, span: { start: a.length, end: data.length },
    fields: [",", '"'],
  });
  for (const [index, record] of records.entries()) {
    assert.deepEqual(data.subarray(record.span.start, record.span.end), index === 0 ? a : b);
  }
  assert.equal(data.length > data.toString("utf8").length, true);
});

test("完整记录先发出，随后 EOF 截断诊断与切分独立", async () => {
  const first = Buffer.from("ok,完结\r\n");
  for (const [tail, code] of [
    ['"未关\r\n说明', "unterminated_quote"],
    ['"完整引号"', "truncated_record"],
    ["丢行尾", "truncated_record"],
    ["剩半个行尾\r", "truncated_record"],
    ["有分隔符,", "truncated_record"],
  ] as const) {
    const input = Buffer.concat([first, Buffer.from(tail)]);
    const expected = [
      { kind: "record", index: 1, span: { start: 0, end: first.length }, fields: ["ok", "完结"] },
      { kind: "fault", index: 2, span: { start: first.length, end: input.length },
        code, at: input.length },
    ];
    assert.deepEqual(await collect(input), expected, tail);
    assert.deepEqual(await collect(input, everyByte(input)), expected, tail);
  }
});

test("结构错误定位到触发字节，后续伪行不参与解析", async () => {
  for (const [prefix, code, at] of [
    ['abc"xyz', "unexpected_quote", 3],
    ['"ab"x', "after_quote", 4],
    ["abc\n", "expected_crlf", 3],
    ["a\rx", "expected_crlf", 2],
    ['"a" \r\n', "after_quote", 3],
  ] as const) {
    const input = Buffer.from(prefix + "\r\nwould,look,valid\r\n");
    const expected = [
      { kind: "fault", index: 1, span: { start: 0, end: at + 1 }, code, at },
    ];
    assert.deepEqual(await collect(input), expected);
    assert.deepEqual(await collect(input, everyByte(input)), expected);
  }
});

test("非法 UTF-8 不被替换为合法的替换符，原字节仍可定位", async () => {
  const malformed = [
    Buffer.from([0xc0, 0xaf]),
    Buffer.from([0xed, 0xa0, 0x80]),
    Buffer.from([0xf4, 0x90, 0x80, 0x80]),
    Buffer.from([0xe4, 0xb8]),
  ];
  for (const bytes of malformed) {
    const prefix = Buffer.from('x,"');
    const input = Buffer.concat([prefix, bytes, Buffer.from('"\r\n')]);
    const expected = {
      kind: "fault", index: 1, span: { start: 0, end: input.length - 1 },
      code: "invalid_utf8", at: 2,
    };
    assert.deepEqual(await collect(input), [expected]);
    assert.deepEqual(await collect(input, everyByte(input)), [expected]);
  }
  const replacement = Buffer.from("�\r\n");
  assert.deepEqual(await collect(replacement), [{
    kind: "record", index: 1, span: { start: 0, end: replacement.length }, fields: ["�"],
  }]);
});

test("大小上限计原字节，包含引号、分隔和行尾", async () => {
  const data = Buffer.from('"甲",""""\r\n');
  const exact = { recordBytes: data.length, fields: 2 };
  const overflow = { recordBytes: data.length - 1, fields: 2 };
  const normal = await collect(data, everyByte(data), exact);
  assert.deepEqual(normal, [{
    kind: "record", index: 1, span: { start: 0, end: data.length }, fields: ["甲", '"'],
  }]);
  const failure = {
    kind: "fault", index: 1, span: { start: 0, end: data.length },
    code: "record_too_large", at: data.length - 1,
  };
  assert.deepEqual(await collect(data, [], overflow), [failure]);
  assert.deepEqual(await collect(data, everyByte(data), overflow), [failure]);
  assert.deepEqual(await collect(Buffer.from("a,,\r\n"), [], exact), [{
    kind: "fault", index: 1, span: { start: 0, end: 3 }, code: "too_many_fields", at: 2,
  }]);
});

test("长未闭合记录在达到上限后立即停止增长和发出诊断", () => {
  const capacity = 32;
  const parser = new CsvParser({ recordBytes: capacity, fields: 2 });
  assert.deepEqual([...parser.push(Buffer.from('"' + "a".repeat(capacity - 1)))], []);
  assert.equal(parser.retainedFieldBytes, capacity - 1);
  const extra = Buffer.alloc(1024 * 128, 0x61);
  assert.deepEqual([...parser.push(extra)], [{
    kind: "fault", index: 1, span: { start: 0, end: capacity + 1 },
    code: "record_too_large", at: capacity,
  }]);
  assert.equal(parser.retainedFieldBytes, 0);
  assert.deepEqual([...parser.push(Buffer.from("\r\n"))], []);
  assert.equal(parser.finish(), undefined);
});

test("空块不改变开始偏移，空字段和空输入有确定行为", async () => {
  assert.deepEqual(await collect(Buffer.alloc(0), [0, 0]), []);
  const data = Buffer.from("\r\n,\r\n");
  const expected = [
    { kind: "record", index: 1, span: { start: 0, end: 2 }, fields: [""] },
    { kind: "record", index: 2, span: { start: 2, end: 5 }, fields: ["", ""] },
  ];
  assert.deepEqual(await collect(data, [0, 1, 1, 2, 2, 5]), expected);
  const parser = new CsvParser();
  assert.equal(parser.finish(), undefined);
  assert.deepEqual([...parser.push(data)], []);
});

test("合法多记录使用多种不规则分块保持完全一致", async () => {
  const alphabet = ["a", ",", '"', "\r", "\n", "中", "🧾", ""];
  let state = 1781;
  const next = (maximum: number) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 8) % maximum;
  };
  const values = Array.from({ length: 45 }, () =>
    Array.from({ length: 4 }, () => Array.from({ length: next(24) }, () =>
      alphabet[next(alphabet.length)]).join("")),
  );
  const data = Buffer.from(values.map(row => csvRow(row, true)).join(""));
  const baseline = await collect(data);
  assert.deepEqual(baseline.map(row => row.kind === "record" ? row.fields : row), values);
  for (let trial = 0; trial < 10; trial++) {
    const cuts: number[] = [];
    for (let at = next(15) + 1; at < data.length; at += next(23) + 1) cuts.push(at);
    assert.deepEqual(await collect(data, cuts), baseline);
  }
});
