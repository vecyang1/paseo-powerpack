// Reads `export const meta = {...}` out of a Claude Code Workflow script without running it.
//
// The Workflow tool requires meta to be a pure literal (no variables, calls or interpolation),
// so a small literal parser is enough: objects, arrays, strings in any quote, numbers,
// true/false/null/undefined, comments and trailing commas. Anything else makes the parse
// return null rather than guess.
export interface WorkflowScriptMeta {
  name: string | null;
  description: string | null;
  phases: Array<{ title: string; detail: string | null }>;
}

type Literal = string | number | boolean | null | undefined | Literal[] | { [key: string]: Literal };

class LiteralParser {
  private pos = 0;
  private readonly src: string;

  constructor(src: string) {
    this.src = src;
  }

  parse(): Literal {
    return this.value();
  }

  private fail(): never {
    throw new Error(`unsupported literal at ${this.pos}`);
  }

  private skip(): void {
    for (;;) {
      const c = this.src[this.pos];
      if (c === " " || c === "\t" || c === "\n" || c === "\r") {
        this.pos += 1;
      } else if (c === "/" && this.src[this.pos + 1] === "/") {
        const end = this.src.indexOf("\n", this.pos);
        this.pos = end < 0 ? this.src.length : end + 1;
      } else if (c === "/" && this.src[this.pos + 1] === "*") {
        const end = this.src.indexOf("*/", this.pos + 2);
        if (end < 0) this.fail();
        this.pos = end + 2;
      } else {
        return;
      }
    }
  }

  private value(): Literal {
    this.skip();
    const c = this.src[this.pos];
    if (c === "{") return this.object();
    if (c === "[") return this.array();
    if (c === '"' || c === "'" || c === "`") return this.string();
    if (c === "-" || (c !== undefined && c >= "0" && c <= "9")) return this.number();
    const word = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(this.src.slice(this.pos, this.pos + 32))?.[0];
    if (word === "true" || word === "false" || word === "null" || word === "undefined") {
      this.pos += word.length;
      return word === "true" ? true : word === "false" ? false : word === "null" ? null : undefined;
    }
    return this.fail();
  }

  private object(): { [key: string]: Literal } {
    this.pos += 1;
    const out: { [key: string]: Literal } = {};
    for (;;) {
      this.skip();
      if (this.src[this.pos] === "}") {
        this.pos += 1;
        return out;
      }
      const c = this.src[this.pos];
      let key: string;
      if (c === '"' || c === "'" || c === "`") {
        key = this.string();
      } else {
        const ident = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(this.src.slice(this.pos, this.pos + 128))?.[0];
        if (!ident) this.fail();
        key = ident;
        this.pos += ident.length;
      }
      this.skip();
      if (this.src[this.pos] !== ":") this.fail();
      this.pos += 1;
      out[key] = this.value();
      this.skip();
      if (this.src[this.pos] === ",") {
        this.pos += 1;
      } else if (this.src[this.pos] !== "}") {
        this.fail();
      }
    }
  }

  private array(): Literal[] {
    this.pos += 1;
    const out: Literal[] = [];
    for (;;) {
      this.skip();
      if (this.src[this.pos] === "]") {
        this.pos += 1;
        return out;
      }
      out.push(this.value());
      this.skip();
      if (this.src[this.pos] === ",") {
        this.pos += 1;
      } else if (this.src[this.pos] !== "]") {
        this.fail();
      }
    }
  }

  private number(): number {
    const match = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(this.src.slice(this.pos, this.pos + 64));
    if (!match) this.fail();
    this.pos += match[0].length;
    return Number(match[0]);
  }

  private string(): string {
    const quote = this.src[this.pos];
    this.pos += 1;
    let out = "";
    for (;;) {
      if (this.pos >= this.src.length) this.fail();
      const c = this.src[this.pos] as string;
      if (c === quote) {
        this.pos += 1;
        return out;
      }
      if (quote === "`" && c === "$" && this.src[this.pos + 1] === "{") this.fail();
      if (c === "\\") {
        const next = this.src[this.pos + 1];
        this.pos += 2;
        switch (next) {
          case "n":
            out += "\n";
            break;
          case "t":
            out += "\t";
            break;
          case "r":
            out += "\r";
            break;
          case "u": {
            const hex = /^[0-9a-fA-F]{4}/.exec(this.src.slice(this.pos, this.pos + 4))?.[0];
            if (!hex) this.fail();
            out += String.fromCharCode(parseInt(hex, 16));
            this.pos += 4;
            break;
          }
          case "\n":
            break;
          default:
            out += next ?? "";
        }
        continue;
      }
      out += c;
      this.pos += 1;
    }
  }
}

function asText(value: Literal): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function parseWorkflowScriptMeta(source: string): WorkflowScriptMeta | null {
  const head = /export\s+const\s+meta\s*=\s*/.exec(source);
  if (!head) return null;
  let literal: Literal;
  try {
    literal = new LiteralParser(source.slice(head.index + head[0].length)).parse();
  } catch {
    return null;
  }
  if (!literal || typeof literal !== "object" || Array.isArray(literal)) return null;
  const phases = Array.isArray(literal.phases)
    ? literal.phases
        .map((raw) => (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null))
        .filter((p): p is { [key: string]: Literal } => p !== null && asText(p.title ?? null) !== null)
        .map((p) => ({ title: asText(p.title ?? null) as string, detail: asText(p.detail ?? null) }))
    : [];
  return {
    name: asText(literal.name ?? null),
    description: asText(literal.description ?? null),
    phases,
  };
}
