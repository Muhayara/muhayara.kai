import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";

type CalcToken =
  | { readonly kind: "num"; readonly value: number }
  | { readonly kind: "op"; readonly value: "+" | "-" | "*" | "/" | "%" | "^" }
  | { readonly kind: "lparen" }
  | { readonly kind: "rparen" }
  | { readonly kind: "comma" }
  | { readonly kind: "ident"; readonly value: string };

const CONSTANTS: Readonly<Record<string, number>> = {
  pi: Math.PI,
  e: Math.E,
};

const FUNCTIONS: Readonly<Record<string, (...nums: number[]) => number>> = {
  sqrt: (x) => Math.sqrt(x),
  abs: (x) => Math.abs(x),
  round: (x) => Math.round(x),
  floor: (x) => Math.floor(x),
  ceil: (x) => Math.ceil(x),
  sin: (x) => Math.sin(x),
  cos: (x) => Math.cos(x),
  tan: (x) => Math.tan(x),
  log: (x) => Math.log10(x),
  ln: (x) => Math.log(x),
  min: (...xs) => Math.min(...xs),
  max: (...xs) => Math.max(...xs),
  pow: (a, b) => a ** b,
};

function tokenizeExpression(expr: string): CalcToken[] {
  if (expr.length > 300) {
    throw new Error("Ekspresi terlalu panjang (maksimal 300 karakter).");
  }

  // Normalisasi simbol umum kalkulator Indonesia (×, ÷, koma desimal bila tidak di dalam fungsi)
  const normalized = expr.replace(/×/g, "*").replace(/÷/g, "/").replace(/\*\*/g, "^");
  const tokens: CalcToken[] = [];
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if (/[0-9.]/.test(ch)) {
      let raw = "";
      let dotCount = 0;
      while (i < normalized.length && /[0-9._]/.test(normalized[i]!)) {
        const c = normalized[i]!;
        if (c === "_") {
          i += 1;
          continue;
        }
        if (c === ".") dotCount += 1;
        if (dotCount > 1) {
          throw new Error(`Format angka desimal tidak valid di sekitar "${raw}${c}".`);
        }
        raw += c;
        i += 1;
      }
      const num = Number(raw);
      if (!Number.isFinite(num)) {
        throw new Error(`Angka tidak valid: "${raw}".`);
      }
      tokens.push({ kind: "num", value: num });
      continue;
    }

    if (/[a-zA-Z]/.test(ch)) {
      let ident = "";
      while (i < normalized.length && /[a-zA-Z0-9]/.test(normalized[i]!)) {
        ident += normalized[i]!;
        i += 1;
      }
      tokens.push({ kind: "ident", value: ident.toLowerCase() });
      continue;
    }

    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "%" || ch === "^") {
      tokens.push({ kind: "op", value: ch });
      i += 1;
      continue;
    }

    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      i += 1;
      continue;
    }

    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      i += 1;
      continue;
    }

    if (ch === ",") {
      tokens.push({ kind: "comma" });
      i += 1;
      continue;
    }

    throw new Error(`Karakter tidak diizinkan dalam kalkulator: "${ch}".`);
  }

  if (tokens.length === 0) {
    throw new Error("Ekspresi matematika kosong.");
  }

  return tokens;
}

/**
 * Safe pure-TypeScript recursive-descent evaluator (0 `eval`, 0 `new Function`).
 * Grammar:
 *   Expr   := AddSub
 *   AddSub := MulDiv ( ('+' | '-') MulDiv )*
 *   MulDiv := Power  ( ('*' | '/' | '%') Power )*
 *   Power  := Unary  ( '^' Power )?   (right-associative)
 *   Unary  := ('+' | '-') Unary | Primary
 *   Primary:= NUMBER | CONST | FUNC '(' Expr (',' Expr)* ')' | '(' Expr ')'
 */
export function evaluateSafeMathExpression(rawExpr: string): number {
  const tokens = tokenizeExpression(rawExpr);
  let pos = 0;
  let depth = 0;

  const peek = (): CalcToken | undefined => tokens[pos];
  const consume = (): CalcToken => {
    const tok = tokens[pos];
    if (!tok) throw new Error("Ekspresi terpotong secara tidak terduga.");
    pos += 1;
    return tok;
  };

  const parseExpr = (): number => {
    depth += 1;
    if (depth > 48) {
      throw new Error("Tanda kurung terlalu dalam.");
    }
    try {
      return parseAddSub();
    } finally {
      depth -= 1;
    }
  };

  const parseAddSub = (): number => {
    let left = parseMulDiv();
    while (true) {
      const next = peek();
      if (next?.kind === "op" && (next.value === "+" || next.value === "-")) {
        consume();
        const right = parseMulDiv();
        left = next.value === "+" ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  };

  const parseMulDiv = (): number => {
    let left = parsePower();
    while (true) {
      const next = peek();
      if (next?.kind === "op" && (next.value === "*" || next.value === "/" || next.value === "%")) {
        consume();
        const right = parsePower();
        if ((next.value === "/" || next.value === "%") && right === 0) {
          throw new Error("Pembagian dengan nol (division by zero) tidak valid.");
        }
        left =
          next.value === "*"
            ? left * right
            : next.value === "/"
              ? left / right
              : left % right;
      } else {
        break;
      }
    }
    return left;
  };

  const parsePower = (): number => {
    const base = parseUnary();
    const next = peek();
    if (next?.kind === "op" && next.value === "^") {
      consume();
      const exp = parsePower();
      return base ** exp;
    }
    return base;
  };

  const parseUnary = (): number => {
    const next = peek();
    if (next?.kind === "op" && (next.value === "+" || next.value === "-")) {
      consume();
      const val = parseUnary();
      return next.value === "-" ? -val : val;
    }
    return parsePrimary();
  };

  const parsePrimary = (): number => {
    const tok = consume();

    if (tok.kind === "num") {
      return tok.value;
    }

    if (tok.kind === "lparen") {
      const inner = parseExpr();
      const closing = peek();
      if (closing?.kind !== "rparen") {
        throw new Error("Tanda kurung tutup ')' belum lengkap.");
      }
      consume();
      return inner;
    }

    if (tok.kind === "ident") {
      if (peek()?.kind === "lparen") {
        const fn = FUNCTIONS[tok.value];
        if (!fn) {
          throw new Error(`Fungsi "${tok.value}" tidak dikenal.`);
        }
        consume(); // '('
        if (peek()?.kind === "rparen") {
          throw new Error(`Fungsi "${tok.value}" membutuhkan argumen angka.`);
        }
        const fnArgs: number[] = [parseExpr()];
        while (peek()?.kind === "comma") {
          consume();
          fnArgs.push(parseExpr());
        }
        if (peek()?.kind !== "rparen") {
          throw new Error(`Tanda kurung tutup ')' pada fungsi "${tok.value}" hilang.`);
        }
        consume();
        return fn(...fnArgs);
      }

      const constantVal = CONSTANTS[tok.value];
      if (constantVal === undefined) {
        throw new Error(`Variabel/konstanta "${tok.value}" tidak dikenal.`);
      }
      return constantVal;
    }

    throw new Error(" Urutan operator atau tanda kurung tidak valid.".trim());
  };

  const result = parseExpr();
  if (pos < tokens.length) {
    throw new Error("Terdapat token berlebih di akhir ekspresi.");
  }
  if (!Number.isFinite(result)) {
    throw new Error("Hasil perhitungan di luar batas angka (Infinity / NaN).");
  }

  // Rapikan presisi floating point IEEE-754 (mis. 0.1 + 0.2 => 0.3)
  return Number(result.toPrecision(14));
}

export function createCalcCommand(defaultPrefix: string = "."): Command {
  return {
    name: "calc",
    aliases: ["hitung", "math"],
    category: "tools",
    description: "Kalkulator ilmiah cepat & aman (mendukung +, -, *, /, %, ^, tanda kurung, sqrt, sin, cos, log).",
    usage: "calc <ekspresi matematika>",
    permission: "whitelist",
    cooldownMs: 1_000,
    async run(ctx, _args, rawArgs) {
      const expr = rawArgs.trim() || ctx.quoted?.text?.trim() || "";
      if (!expr) {
        markInvalidInput();
        await ctx.reply(
          [
            "🧮 *Kalkulator Ilmiah*",
            `Contoh: \`${defaultPrefix}calc (12500 * 12) + (15% * 50000)\` atau \`${defaultPrefix}calc sqrt(144) + 2^8\``,
            "Fungsi didukung: `sqrt`, `abs`, `round`, `floor`, `ceil`, `sin`, `cos`, `tan`, `log`, `ln`, `min`, `max`, `pi`, `e`.",
          ].join("\n"),
        );
        return;
      }

      // Dukung notasi persen sederhana seperti `15%` => `(15/100)`
      const percentExpanded = expr.replace(/(\d+(?:\.\d+)?)\s*%(?!\s*\d)/g, "($1/100)");

      try {
        const value = evaluateSafeMathExpression(percentExpanded);
        const formattedId = new Intl.NumberFormat("id-ID", {
          maximumFractionDigits: 10,
        }).format(value);

        await ctx.reply(
          [
            "🧮 *Hasil Perhitungan*",
            `• Ekspresi: \`${expr}\``,
            `• Hasil: *${formattedId}*` + (String(value) !== formattedId.replace(/\./g, "") ? ` (\`${value}\`)` : ""),
          ].join("\n"),
        );
      } catch (err) {
        markInvalidInput();
        await ctx.reply(`⚠️ *Kalkulator:* ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}
