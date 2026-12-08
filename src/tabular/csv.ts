export interface Span {
  start: number;
  end: number;
}

export interface CsvRecord {
  kind: "record";
  index: number;
  span: Span;
  fields: string[];
}

export interface CsvFault {
  kind: "fault";
  index: number;
  span: Span;
  at: number;
  code: CsvFaultCode;
}

type CsvFaultCode =
  | "record_too_large"
  | "too_many_fields"
  | "invalid_utf8"
  | "unexpected_quote"
  | "after_quote"
  | "expected_crlf"
  | "unterminated_quote"
  | "truncated_record";

export type CsvEvent = CsvRecord | CsvFault;
type State = "start" | "plain" | "quoted" | "afterQuote" | "afterCr";

const STATES: readonly State[] = ["start", "plain", "quoted", "afterQuote", "afterCr"];

/**
 * Every piece of parser progress at an exact byte boundary, including the
 * bytes of any record still under construction.  Persisting it lets a
 * resumed upload continue without replaying confirmed bytes.
 */
export interface CsvParserState {
  state: State;
  offset: number;
  start: number;
  fieldStart: number;
  index: number;
  fieldSize: number;
  fields: string[];
  content: string;
  ended: boolean;
}

export interface CsvLimits {
  recordBytes: number;
  fields: number;
}

export const DEFAULT_CSV: Readonly<CsvLimits> = {
  recordBytes: 64 * 1024,
  fields: 32,
};

const COMMA = 0x2c;
const QUOTE = 0x22;
const CR = 0x0d;
const LF = 0x0a;

export class CsvParser {
  private readonly content: Buffer;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  private state: State = "start";
  private offset = 0;
  private start = 0;
  private fieldStart = 0;
  private index = 1;
  private fieldSize = 0;
  private fields: string[] = [];
  private ended = false;

  constructor(private readonly limits: CsvLimits = DEFAULT_CSV) {
    if (!Number.isSafeInteger(limits.recordBytes) || limits.recordBytes < 2 ||
        !Number.isSafeInteger(limits.fields) || limits.fields < 1) {
      throw new RangeError("CSV 容量设置无效");
    }
    this.content = Buffer.allocUnsafe(limits.recordBytes);
  }

  get retainedFieldBytes(): number {
    return this.fieldSize;
  }

  /**
   * Captures parser progress.  `content` holds only the bytes of the field
   * under construction, already bounded by `recordBytes`; bytes of complete
   * records are never retained.
   */
  checkpoint(): CsvParserState {
    return {
      state: this.state,
      offset: this.offset,
      start: this.start,
      fieldStart: this.fieldStart,
      index: this.index,
      fieldSize: this.fieldSize,
      fields: [...this.fields],
      content: this.content.subarray(0, this.fieldSize).toString("base64"),
      ended: this.ended,
    };
  }

  static restore(state: CsvParserState, limits: CsvLimits = DEFAULT_CSV): CsvParser {
    if (!STATES.includes(state.state) ||
        !Number.isSafeInteger(state.offset) || state.offset < 0 ||
        !Number.isSafeInteger(state.start) || state.start < 0 || state.start > state.offset ||
        !Number.isSafeInteger(state.fieldStart) || state.fieldStart < state.start ||
        state.fieldStart > state.offset ||
        !Number.isSafeInteger(state.index) || state.index < 1 ||
        !Number.isSafeInteger(state.fieldSize) || state.fieldSize < 0 ||
        state.fieldSize > limits.recordBytes ||
        !Array.isArray(state.fields) || !state.fields.every(field => typeof field === "string") ||
        typeof state.ended !== "boolean" || typeof state.content !== "string") {
      throw new RangeError("CSV 解析进度无效");
    }
    const content = Buffer.from(state.content, "base64");
    if (content.length !== state.fieldSize) throw new RangeError("CSV 解析进度与保留字节不符");
    const parser = new CsvParser(limits);
    parser.state = state.state;
    parser.offset = state.offset;
    parser.start = state.start;
    parser.fieldStart = state.fieldStart;
    parser.index = state.index;
    parser.fieldSize = state.fieldSize;
    parser.fields = [...state.fields];
    parser.ended = state.ended;
    content.copy(parser.content, 0);
    return parser;
  }

  *push(bytes: Uint8Array): IterableIterator<CsvEvent> {
    if (this.ended) return;
    for (const byte of bytes) {
      const at = this.offset++;
      const event = this.offset - this.start > this.limits.recordBytes
        ? this.fault("record_too_large", at)
        : this.advance(byte, at);
      if (event) yield event;
      if (this.ended) return;
    }
  }

  finish(): CsvFault | undefined {
    if (this.ended) return;
    if (this.state === "quoted") return this.fault("unterminated_quote", this.offset);
    if (this.start !== this.offset) return this.fault("truncated_record", this.offset);
    this.ended = true;
    return undefined;
  }

  private advance(byte: number, at: number): CsvEvent | undefined {
    switch (this.state) {
      case "afterCr":
        if (byte !== LF) return this.fault("expected_crlf", at);
        return this.record();
      case "quoted":
        if (byte === QUOTE) this.state = "afterQuote";
        else this.store(byte);
        return undefined;
      case "afterQuote":
        if (byte === QUOTE) {
          this.store(byte);
          this.state = "quoted";
          return undefined;
        }
        if (byte === COMMA || byte === CR) return this.delimit(byte, at);
        return this.fault("after_quote", at);
      case "start":
        if (byte === QUOTE) {
          this.state = "quoted";
          return undefined;
        }
        break;
      case "plain":
        if (byte === QUOTE) return this.fault("unexpected_quote", at);
        break;
    }
    if (byte === COMMA || byte === CR) return this.delimit(byte, at);
    if (byte === LF) return this.fault("expected_crlf", at);
    this.store(byte);
    this.state = "plain";
    return undefined;
  }

  private store(byte: number): void {
    this.content[this.fieldSize++] = byte;
  }

  private delimit(byte: number, at: number): CsvFault | undefined {
    try {
      this.fields.push(this.decoder.decode(this.content.subarray(0, this.fieldSize)));
    } catch {
      return this.fault("invalid_utf8", this.fieldStart);
    }
    this.fieldSize = 0;
    if (byte === COMMA) {
      if (this.fields.length === this.limits.fields) return this.fault("too_many_fields", at);
      this.state = "start";
      this.fieldStart = this.offset;
    } else {
      this.state = "afterCr";
    }
    return undefined;
  }

  private record(): CsvRecord {
    const event: CsvRecord = {
      kind: "record",
      index: this.index++,
      span: { start: this.start, end: this.offset },
      fields: this.fields,
    };
    this.start = this.offset;
    this.fieldStart = this.offset;
    this.state = "start";
    this.fields = [];
    return event;
  }

  private fault(code: CsvFaultCode, at: number): CsvFault {
    this.ended = true;
    this.fields = [];
    this.fieldSize = 0;
    return {
      kind: "fault",
      index: this.index,
      span: { start: this.start, end: this.offset },
      at,
      code,
    };
  }
}

export async function* parseCsv(
  input: AsyncIterable<Uint8Array>,
  limits: CsvLimits = DEFAULT_CSV,
): AsyncIterableIterator<CsvEvent> {
  const parser = new CsvParser(limits);
  for await (const bytes of input) {
    for (const event of parser.push(bytes)) {
      yield event;
      if (event.kind === "fault") return;
    }
  }
  const fault = parser.finish();
  if (fault) yield fault;
}
