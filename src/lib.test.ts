import { test, expect, describe } from "bun:test";
import {
  isValidName,
  normalizeName,
  normalizeEntryNames,
  isValidCode,
  generateCode,
  parseConfig,
  backfillCodes,
  collectEntries,
  findMissingCodes,
  renderTs,
  renderGo,
  renderRust,
  langFromPath,
  hasMarker,
  TS_MARKER,
  GO_MARKER,
  RUST_MARKER,
  PROJECT_URL,
  REGENERATE_COMMAND,
  ALPHABET,
  CODE_LENGTH,
  type Entry,
} from "./lib.ts";

describe("isValidName", () => {
  test("accepts lowercase snake case", () => {
    expect(isValidName("user_not_authorized")).toBe(true);
    expect(isValidName("http_404")).toBe(true);
    expect(isValidName("http404")).toBe(true);
  });

  test("rejects uppercase, camel, leading digit, repeated separators, hyphen, empty", () => {
    expect(isValidName("USER_NOT_AUTHORIZED")).toBe(false);
    expect(isValidName("UserNotAuthorized")).toBe(false);
    expect(isValidName("404_error")).toBe(false);
    expect(isValidName("foo__bar")).toBe(false);
    expect(isValidName("foo_")).toBe(false);
    expect(isValidName("foo-bar")).toBe(false);
    expect(isValidName("")).toBe(false);
  });
});

describe("normalizeName", () => {
  test("formats names as lowercase snake case", () => {
    expect(normalizeName("USER_NOT_AUTHORIZED")).toBe("user_not_authorized");
    expect(normalizeName("UserNotAuthorized")).toBe("user_not_authorized");
    expect(normalizeName("payment-failed")).toBe("payment_failed");
    expect(normalizeName(" HTTP 404 ")).toBe("http_404");
  });
});

describe("isValidCode", () => {
  test("accepts 6-char alphabet", () => {
    expect(isValidCode("ABCDEF")).toBe(true);
    expect(isValidCode("K7M2QP")).toBe(true);
  });

  test("rejects ambiguous chars and bad length", () => {
    expect(isValidCode("ABCDEO")).toBe(false); // O banned
    expect(isValidCode("ABCDE1")).toBe(false); // 1 banned
    expect(isValidCode("ABCDE")).toBe(false);
    expect(isValidCode("ABCDEFG")).toBe(false);
  });
});

describe("normalizeEntryNames", () => {
  test("lowercases entry names in common and scopes", () => {
    const input = `{
  "common": {
    "UserNotAuthorized": { "description": "x" }
  },
  "scopes": {
    "server": {
      "DATABASE_UNAVAILABLE": { "code": "ABCDEF" }
    }
  }
}
`;
    const { content, changed } = normalizeEntryNames(input);
    expect(changed).toBe(2);
    expect(content).toContain(`"user_not_authorized"`);
    expect(content).toContain(`"database_unavailable"`);
    expect(content).not.toContain("UserNotAuthorized");
    expect(content).not.toContain("DATABASE_UNAVAILABLE");
    expect(parseConfig(content).common?.user_not_authorized?.description).toBe(
      "x",
    );
    expect(
      parseConfig(content).scopes?.server?.database_unavailable?.code,
    ).toBe("ABCDEF");
  });

  test("rejects entry name normalization collisions", () => {
    const input = `{ "common": { "FOO": {}, "foo": {} } }`;
    expect(() => normalizeEntryNames(input)).toThrow(
      /would both normalize to "foo"/,
    );
  });

  test("leaves names that cannot become valid lower snake case for validation", () => {
    const input = `{ "common": { "404_ERROR": {} } }`;
    const { content, changed } = normalizeEntryNames(input);
    expect(changed).toBe(0);
    expect(() => parseConfig(content)).toThrow(/name must match/);
  });
});

describe("generateCode", () => {
  test("length and alphabet", () => {
    const code = generateCode(new Set());
    expect(code).toHaveLength(CODE_LENGTH);
    for (const ch of code) expect(ALPHABET).toContain(ch);
  });

  test("avoids collisions", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const c = generateCode(seen);
      expect(seen.has(c)).toBe(false);
      seen.add(c);
    }
  });
});

describe("langFromPath", () => {
  test("infers ts, go, and rust", () => {
    expect(langFromPath("src/errors.ts")).toBe("ts");
    expect(langFromPath("internal/errs/errors.go")).toBe("go");
    expect(langFromPath("src/errors.rs")).toBe("rs");
  });

  test("throws on unknown extension", () => {
    expect(() => langFromPath("errors.py")).toThrow();
    expect(() => langFromPath("errors")).toThrow();
  });
});

describe("parseConfig", () => {
  test("parses a populated config", () => {
    const content = `{
			"common": { "foo": { "code": "ABCDEF", "description": "foo" } },
			"scopes": { "server": { "bar": {} } },
			"outputs": [{ "path": "errors.ts" }, { "path": "errs.go", "scopes": ["server"] }]
		}`;
    const cfg = parseConfig(content);
    expect(cfg.common?.foo?.code).toBe("ABCDEF");
    expect(cfg.scopes?.server?.bar).toEqual({});
    expect(cfg.outputs).toHaveLength(2);
  });

  test("rejects comments and trailing commas", () => {
    const content = `{
			// leading comment
			"common": {
				"foo": { "description": "hi", },
			},
		}`;
    expect(() => parseConfig(content)).toThrow(/not valid JSON/);
  });

  test("rejects invalid entry name", () => {
    const content = `{ "common": { "UPPERCASE": {} } }`;
    expect(() => parseConfig(content)).toThrow(/match/);
  });

  test("rejects invalid code", () => {
    const content = `{ "common": { "foo": { "code": "badcod" } } }`;
    expect(() => parseConfig(content)).toThrow(/code/);
  });

  test("rejects duplicate codes across common and scopes", () => {
    expect(() =>
      parseConfig(`{
			"common": { "foo": { "code": "ABCDEF" } },
			"scopes": { "server": { "bar": { "code": "ABCDEF" } } }
		}`),
    ).toThrow(/duplicate code "ABCDEF" at common\.foo\.code and scopes\.server\.bar\.code/);
  });

  test("rejects path without .ts, .go, or .rs", () => {
    const content = `{ "outputs": [{ "path": "errors.py" }] }`;
    expect(() => parseConfig(content)).toThrow(/\.ts, \.go, or \.rs/);
  });

  test("allows empty config", () => {
    expect(parseConfig(`{}`)).toEqual({});
  });
});

describe("findMissingCodes", () => {
  test("finds entries missing a code in common and scopes", () => {
    const cfg = parseConfig(`{
			"common": { "a": {}, "b": { "code": "ABCDEF" } },
			"scopes": { "s": { "c": {} } }
		}`);
    const missing = findMissingCodes(cfg);
    expect(missing.map((m) => m.path)).toEqual([
      ["common", "a", "code"],
      ["scopes", "s", "c", "code"],
    ]);
  });
});

describe("backfillCodes", () => {
  test("injects codes only for missing entries", () => {
    const input = `{
  "common": {
    "foo": { "description": "needs a code" },
    "bar": { "code": "ABCDEF" }
  }
}
`;
    const cfg = parseConfig(input);
    const { content, added } = backfillCodes(input, cfg);
    expect(added).toBe(1);
    expect(content).toContain(`"code": "ABCDEF"`);
    const after = parseConfig(content);
    expect(after.common?.foo?.code).toMatch(/^[A-Z2-9]{6}$/);
    expect(after.common?.bar?.code).toBe("ABCDEF");
  });

  test("no-ops when everything has a code", () => {
    const input = `{ "common": { "foo": { "code": "ABCDEF" } } }`;
    const { content, added } = backfillCodes(input, parseConfig(input));
    expect(added).toBe(0);
    expect(content).toBe(input);
  });
});

describe("collectEntries", () => {
  test("merges common with listed scopes, sorted by name", () => {
    const cfg = parseConfig(`{
			"common": { "z_last": { "code": "ABCDEF", "description": "z" } },
			"scopes": {
				"server": { "a_first": { "code": "GHJKMN" } },
				"client": { "never": { "code": "PQRSTU" } }
			}
		}`);
    const { entries, warnings } = collectEntries(cfg, {
      path: "x.ts",
      scopes: ["server"],
    });
    expect(entries).toEqual([
      { name: "a_first", code: "GHJKMN" },
      { name: "z_last", code: "ABCDEF", description: "z" },
    ]);
    expect(warnings).toEqual([]);
  });

  test("scope entry overrides common with same name, emits warning", () => {
    const cfg = parseConfig(`{
			"common": { "foo": { "code": "ABCDEF", "description": "common" } },
			"scopes": { "server": { "foo": { "code": "GHJKMN", "description": "server" } } }
		}`);
    const { entries, warnings } = collectEntries(cfg, {
      path: "x.ts",
      scopes: ["server"],
    });
    expect(entries).toEqual([
      { name: "foo", code: "GHJKMN", description: "server" },
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/overrides/);
  });

  test("errors on unknown scope", () => {
    const cfg = parseConfig(`{ "common": {} }`);
    expect(() =>
      collectEntries(cfg, { path: "x.ts", scopes: ["nope"] }),
    ).toThrow(/unknown scope/);
  });

  test("errors if an entry has no code (must call generate first)", () => {
    const cfg = parseConfig(`{ "common": { "foo": {} } }`);
    expect(() => collectEntries(cfg, { path: "x.ts" })).toThrow(
      /missing a code/,
    );
  });
});

describe("renderTs", () => {
  test("renders enum with PascalCase members and JSDoc", () => {
    const entries: Entry[] = [
      { name: "a", code: "AAAAAA" },
      { name: "user_not_authorized", code: "BBBBBB", description: "bee" },
    ];
    const out = renderTs(entries);
    expect(out).toContain(TS_MARKER);
    expect(out).toContain("/* eslint-disable */");
    expect(out).toContain("/* oxlint-disable */");
    expect(out).not.toContain("prettier-ignore");
    expect(out).not.toContain("oxfmt-ignore");
    expect(out).toContain(`A = "AAAAAA",`);
    expect(out).toContain(`UserNotAuthorized = "BBBBBB",`);
    expect(out).not.toContain("user_not_authorized");
    expect(out).toContain("/** bee */");
    expect(hasMarker(out, TS_MARKER)).toBe(true);
  });

  test("header names the source config, regenerate command, and docs", () => {
    const out = renderTs([{ name: "a", code: "AAAAAA" }], {
      source: "../../errkit.json",
    });
    expect(out.split("\n")[0]).toBe(TS_MARKER);
    expect(out).toContain(
      "// Generated by errkit from ../../errkit.json. Do not edit this file directly —",
    );
    expect(out).toContain(
      `// to add or change an error, edit ../../errkit.json and run: ${REGENERATE_COMMAND}`,
    );
    expect(REGENERATE_COMMAND).toBe("bunx errkit generate");
    expect(out).toContain(`// Docs: ${PROJECT_URL}`);
    expect(hasMarker(out, TS_MARKER)).toBe(true);
  });

  test("header defaults to errkit.json and cannot inject comment lines", () => {
    const out = renderTs([{ name: "a", code: "AAAAAA" }], {
      source: "errkit.json\n// injected",
    });
    expect(out).toContain("from errkit.json // injected.");
    expect(out).not.toContain("\n// injected");
    const plain = renderTs([{ name: "a", code: "AAAAAA" }]);
    expect(plain).toContain("from errkit.json.");
  });

  test("multiline descriptions stay inside the JSDoc comment", () => {
    const out = renderTs([
      {
        name: "a",
        code: "AAAAAA",
        description: "first\nsecond */ evil = 1; /*",
      },
    ]);
    expect(out).toContain("/** first second * / evil = 1; /* */");
    expect(out).not.toContain("\n*/ evil");
  });

  test("rejects entries that generate the same TypeScript enum member", () => {
    expect(() =>
      renderTs([
        { name: "http404", code: "AAAAAA" },
        { name: "http_404", code: "BBBBBB" },
      ]),
    ).toThrow(/both generate TypeScript enum member Http404/);
  });
});

describe("renderGo", () => {
  test("renders const block with package name and PascalCase constants", () => {
    const entries: Entry[] = [
      { name: "a", code: "AAAAAA" },
      { name: "user_not_authorized", code: "BBBBBB", description: "bee" },
    ];
    const out = renderGo(entries, "errs");
    expect(out).toContain(GO_MARKER);
    expect(out).toContain("package errs");
    expect(out).toContain("type Code string");
    expect(out).not.toContain("func (e Code) Error()");
    expect(out).toContain(`A Code = "AAAAAA"`);
    expect(out).toContain(`UserNotAuthorized Code = "BBBBBB"`);
    expect(out).not.toContain("ErrUserNotAuthorized");
    expect(out).not.toContain("user_not_authorized");
    expect(out).toContain("// bee");
    expect(hasMarker(out, GO_MARKER)).toBe(true);
  });

  test("header keeps the marker first and names source, command, and docs", () => {
    const out = renderGo([{ name: "a", code: "AAAAAA" }], "errs", {
      source: "../../errkit.json",
    });
    expect(out.split("\n")[0]).toBe(GO_MARKER);
    expect(out).toContain("// Generated by errkit from ../../errkit.json.");
    expect(out).toContain(`run: ${REGENERATE_COMMAND}`);
    expect(out).toContain(`// Docs: ${PROJECT_URL}`);
    expect(out.indexOf("package errs")).toBeGreaterThan(out.indexOf(GO_MARKER));
    expect(hasMarker(out, GO_MARKER)).toBe(true);
  });

  test("multiline descriptions are commented line by line", () => {
    const out = renderGo(
      [
        {
          name: "a",
          code: "AAAAAA",
          description: "first\nsecond",
        },
      ],
      "errs",
    );
    expect(out).toContain("\t// first\n\t// second");
    expect(out).not.toContain("\nsecond");
  });

  test("empty entries still produces valid file", () => {
    const out = renderGo([], "errs");
    expect(out).toContain("package errs");
    expect(out).toContain("const ()");
  });

  test("rejects entries that generate the same Go constant", () => {
    expect(() =>
      renderGo(
        [
          { name: "http404", code: "AAAAAA" },
          { name: "http_404", code: "BBBBBB" },
        ],
        "errs",
      ),
    ).toThrow(/both generate Go constant Http404/);
  });

  test("rejects entries that generate the reserved Go Code identifier", () => {
    expect(() => renderGo([{ name: "code", code: "AAAAAA" }], "errs")).toThrow(
      /reserved Go constant name Code/,
    );
  });
});

describe("renderRust", () => {
  test("renders enum variants, docs, and conversions", () => {
    const entries: Entry[] = [
      { name: "a", code: "AAAAAA" },
      { name: "http_404", code: "BBBBBB", description: "bee" },
    ];
    const out = renderRust(entries);
    expect(out).toContain(RUST_MARKER);
    expect(out).toContain("pub enum Err {");
    expect(out).toContain("A,");
    expect(out).toContain("Http404,");
    expect(out).not.toContain("http_404");
    expect(out).toContain("/// bee");
    expect(out).toContain("pub const ALL: &'static [Self]");
    expect(out).toContain("pub const fn as_str(self) -> &'static str");
    expect(out).toContain(`Self::Http404 => "BBBBBB",`);
    expect(out).toContain("pub fn from_code(code: &str) -> Option<Self>");
    expect(out).toContain("impl fmt::Display for Err");
    expect(out).toContain("impl std::error::Error for Err {}");
    expect(hasMarker(out, RUST_MARKER)).toBe(true);
  });

  test("header names the source config, regenerate command, and docs", () => {
    const out = renderRust([{ name: "a", code: "AAAAAA" }], {
      source: "../errkit.json",
    });
    expect(out.split("\n")[0]).toBe(RUST_MARKER);
    expect(out).toContain("// Generated by errkit from ../errkit.json.");
    expect(out).toContain(`run: ${REGENERATE_COMMAND}`);
    expect(out).toContain(`// Docs: ${PROJECT_URL}`);
    expect(hasMarker(out, RUST_MARKER)).toBe(true);
  });

  test("empty entries still produces valid enum", () => {
    const out = renderRust([]);
    expect(out).toContain("pub enum Err {");
    expect(out).toContain("impl Err {");
    expect(out).toContain("pub const ALL: &'static [Self] = &[];");
    expect(out).toContain("as_str");
  });

  test("rejects entries that generate the same rust variant", () => {
    expect(() =>
      renderRust([
        { name: "http404", code: "AAAAAA" },
        { name: "http_404", code: "BBBBBB" },
      ]),
    ).toThrow(/both generate Rust variant Http404/);
  });

  test("rejects entries that generate reserved rust variants", () => {
    expect(() => renderRust([{ name: "self", code: "AAAAAA" }])).toThrow(
      /reserved Rust variant name Self/,
    );
  });
});
