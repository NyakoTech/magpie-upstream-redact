import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..");
const pageDir = join(dir, "page");
const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
const readPage = (name) => readFileSync(join(pageDir, name), "utf8");

// model.js is a classic script, as the page loads it.
const scope = {};
new Function("globalThis", readPage("model.js"))(scope);
const M = scope.UpstreamRedactModel;

test("manifest describes a middleware plus page package with only the provider-list read", () => {
  assert.equal(pkg.name, "magpie-upstream-redact");
  assert.equal(pkg.main, undefined);
  assert.equal(pkg.exports, undefined);
  assert.equal(pkg.magpie.middleware, "./upstream-redact.middleware.mjs");
  assert.equal(pkg.magpie.page.file, "page/index.html");
  assert.deepEqual(pkg.magpie.permissions, ["providers:list"]);
  assert.ok(existsSync(join(dir, pkg.magpie.middleware)));
  assert.ok(existsSync(join(dir, pkg.magpie.page.file)));
  assert.ok(existsSync(join(dir, pkg.magpie.page.icon)));
  assert.deepEqual(pkg.magpie.options, {
    version: 1,
    global: { prompt: [], tools: [] },
    providers: {},
  });
});

test("middleware is self-contained for moejs", () => {
  const source = readFileSync(join(dir, "upstream-redact.middleware.mjs"), "utf8");
  assert.doesNotMatch(source, /^\s*import\s/m);
  assert.doesNotMatch(source, /\brequire\s*\(|\bprocess\.|\bfetch\s*\(|\bsetTimeout\s*\(|\bsetInterval\s*\(/);
});

test("page has no inline scripts, external URLs or network access", () => {
  const html = readPage("index.html");
  assert.match(html, /<script src="_magpie\/bridge\.js"><\/script>/);
  for (const match of html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)) {
    assert.match(match[1], /\ssrc="/);
    assert.equal(match[2].trim(), "");
  }
  for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    if (match[1].startsWith("_magpie/")) continue;
    assert.doesNotMatch(match[1], /^(?:[a-z]+:|\/|\.\.)/i);
    assert.ok(readdirSync(pageDir).includes(match[1]), `${match[1]} should exist in page/`);
  }

  const reads = new Set();
  for (const file of readdirSync(pageDir).filter((name) => name.endsWith(".js"))) {
    const source = readPage(file);
    for (const match of source.matchAll(/magpie\.read\(\s*"([^"]+)"/g)) reads.add(match[1]);
    assert.doesNotMatch(source, /\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource|importScripts|localStorage|sessionStorage/);
  }
  assert.deepEqual([...reads], ["providers:list"]);
});

test("loading empty options produces empty global lists and no providers", () => {
  const config = M.loadConfig(undefined);
  assert.deepEqual(config.global, { prompt: [], tools: [] });
  assert.deepEqual(Object.keys(config.providers), []);
  assert.deepEqual(M.toOptions(config), {
    version: 1,
    global: { prompt: [], tools: [] },
    providers: {},
  });
});

test("load and save preserve rules, disabled state, extra keys and provider section presence", () => {
  const raw = {
    version: 1,
    futureFlag: true,
    global: {
      prompt: [{ id: "p1", enabled: false, mode: "regex", find: "a(b)", flags: "im", replace: "x$1" }],
      tools: [{ id: "t1", mode: "keyword", from: "mcp_", to: "" }],
    },
    providers: {
      factory: { prompt: [] },
      other: { prompt: [{ id: "p2", mode: "substring", find: "a", replace: "b" }], tools: [] },
    },
  };
  const config = M.loadConfig(raw);
  assert.equal(config.global.prompt[0].enabled, false);
  assert.equal(config.global.tools[0].to, "");
  assert.deepEqual(config.providers.factory, { prompt: [] });
  assert.deepEqual(config.providers.other.tools, []);

  const saved = M.toOptions(config);
  assert.equal(saved.futureFlag, true);
  assert.deepEqual(saved.global.prompt, raw.global.prompt);
  assert.deepEqual(saved.global.tools, [{ ...raw.global.tools[0], enabled: true }]);
  assert.deepEqual(saved.providers.factory, { prompt: [] });
  assert.deepEqual(saved.providers.other.tools, []);
  assert.equal(saved.providers.other.prompt[0].id, "p2");
});

test("malformed provider sections are ignored instead of becoming overrides", () => {
  const config = M.loadConfig({
    global: { prompt: [{ mode: "substring", find: "a", replace: "b" }] },
    providers: { broken: { prompt: "not an array", tools: null } },
  });
  assert.deepEqual(config.providers.broken, {});
  assert.equal(M.isInherited(config, "broken", "prompt"), true);
  assert.equal(M.effectiveRules(config, "broken", "prompt"), config.global.prompt);
});

test("effective rules inherit by default and provider arrays override independently", () => {
  const config = M.loadConfig({
    global: {
      prompt: [{ mode: "substring", find: "G", replace: "g" }],
      tools: [{ mode: "full", from: "a", to: "b" }],
    },
    providers: {
      factory: { prompt: [] },
      toolsOnly: { tools: [{ mode: "full", from: "c", to: "d" }] },
    },
  });

  assert.equal(M.isInherited(config, null, "prompt"), false);
  assert.equal(M.isInherited(config, "missing", "prompt"), true);
  assert.equal(M.isInherited(config, "factory", "prompt"), false);
  assert.equal(M.isInherited(config, "factory", "tools"), true);
  assert.deepEqual(M.effectiveRules(config, "factory", "prompt"), []);
  assert.equal(M.effectiveRules(config, "factory", "tools"), config.global.tools);
  assert.equal(M.effectiveRules(config, "toolsOnly", "prompt"), config.global.prompt);
  assert.equal(M.effectiveRules(config, "toolsOnly", "tools"), config.providers.toolsOnly.tools);
});

test("overriding copies global rules with new ids; inheriting removes empty provider entries", () => {
  const config = M.loadConfig({
    global: {
      prompt: [{ id: "p1", mode: "substring", find: "a", replace: "b" }],
      tools: [{ id: "t1", mode: "full", from: "x", to: "y" }],
    },
  });
  M.overrideSection(config, "factory", "prompt");
  assert.equal(config.providers.factory.prompt.length, 1);
  assert.notEqual(config.providers.factory.prompt[0].id, "p1");
  assert.notEqual(config.providers.factory.prompt[0], config.global.prompt[0]);
  assert.equal(M.hasOverride(config, "factory"), true);
  assert.equal(M.isInherited(config, "factory", "tools"), true);

  config.providers.factory.prompt[0].find = "changed";
  assert.equal(config.global.prompt[0].find, "a");

  M.inheritSection(config, "factory", "prompt");
  assert.equal(Object.hasOwn(config.providers, "factory"), false);
  assert.equal(M.hasOverride(config, "factory"), false);
});

test("prompt validation checks required fields, flags and regex syntax, and skips disabled rules", () => {
  assert.match(M.validateRule("prompt", { enabled: true, mode: "substring", find: "", replace: "" }), /required/i);
  assert.equal(M.validateRule("prompt", { enabled: false, mode: "regex", find: "(", flags: "z", replace: "" }), null);
  assert.match(M.validateRule("prompt", { enabled: true, mode: "regex", find: "(", flags: "", replace: "" }), /Invalid regular expression/);
  assert.match(M.validateRule("prompt", { enabled: true, mode: "regex", find: "a", flags: "z", replace: "" }), /Flags/);
  assert.match(M.validateRule("prompt", { enabled: true, mode: "regex", find: "a", flags: "ii", replace: "" }), /repeated/);
  assert.equal(M.validateRule("prompt", { enabled: true, mode: "regex", find: "(?<x>a)", flags: "gims", replace: "$<x>$1" }), null);
  assert.equal(M.validateRule("prompt", { enabled: true, mode: "substring", find: "$&", replace: "$$" }), null);
});

test("tool validation requires a source, and a replacement only in full-name mode", () => {
  assert.match(M.validateRule("tools", { enabled: true, mode: "full", from: "", to: "x" }), /required/i);
  assert.match(M.validateRule("tools", { enabled: true, mode: "full", from: "a", to: "" }), /Replacement name is required/);
  assert.equal(M.validateRule("tools", { enabled: true, mode: "keyword", from: "mcp_", to: "" }), null);
  assert.equal(M.validateRule("tools", { enabled: false, mode: "full", from: "", to: "" }), null);
  assert.match(M.validateRule("tools", { enabled: true, mode: "keyword", from: "", to: "x" }), /required/i);
});

test("validateConfig reports errors for global and provider rules, including hidden scopes", () => {
  const config = M.loadConfig({
    global: {
      prompt: [{ id: "bad-global", enabled: true, mode: "regex", find: "(", flags: "", replace: "" }],
      tools: [{ id: "good", mode: "keyword", from: "a", to: "" }],
    },
    providers: {
      factory: { tools: [{ id: "bad-provider", enabled: true, mode: "full", from: "a", to: "" }] },
    },
  });
  const errors = M.validateConfig(config);
  assert.deepEqual(errors.map((error) => [error.scope, error.section, error.ruleId]), [
    ["global", "prompt", "bad-global"],
    ["factory", "tools", "bad-provider"],
  ]);
});

test("cloneRules creates an independent copy with fresh ids", () => {
  const rules = [
    { id: "p1", enabled: false, mode: "regex", find: "a", flags: "i", replace: "b" },
    { id: "p2", enabled: true, mode: "substring", find: "c", replace: "d" },
  ];
  const copy = M.cloneRules("prompt", rules);
  assert.deepEqual(copy.map((rule) => rule.find), ["a", "c"]);
  assert.notEqual(copy[0].id, "p1");
  assert.notEqual(copy[1].id, "p2");
  copy[0].find = "changed";
  assert.equal(rules[0].find, "a");
});

test("special provider IDs survive saving and cannot change the object prototype", () => {
  const config = M.loadConfig({});
  for (const id of ["__proto__", "constructor", "global"]) {
    M.overrideSection(config, id, "tools");
    assert.equal(({}).tools, undefined);
    const saved = JSON.parse(JSON.stringify(M.toOptions(config)));
    assert.deepEqual(saved.providers[id], { tools: [] });
    assert.equal(M.isInherited(M.loadConfig(saved), id, "tools"), false);
    M.inheritSection(config, id, "tools");
    assert.equal(M.isInherited(config, id, "tools"), true);
  }
});

test("oversized sections retain every rule until explicitly reduced", () => {
  const tools = Array.from({ length: 501 }, (_, i) => ({ mode: "full", from: `a${i}`, to: `b${i}` }));
  const c = M.loadConfig({ providers: { a: { tools } } });
  assert.equal(M.toOptions(c).providers.a.tools[500].from, "a500");
  assert.equal(M.validateConfig(c)[0].code, "count");
  c.providers.a.tools.shift();
  assert.deepEqual(M.validateConfig(c), []);
});

test("option size uses compact UTF-8 JSON including non-ASCII text", () => {
  const c = M.loadConfig({ extraText: "" });
  const bytes = Buffer.byteLength(JSON.stringify(M.toOptions(c)));
  c.extra.extraText = "中" + "x".repeat(1024 * 1024 - bytes - 3);
  assert.deepEqual(M.validateConfig(c), []);
  c.extra.extraText += "x";
  assert.equal(M.validateConfig(c)[0].code, "size");
});

test("localized validation handles regex and tool aliases", () => {
  assert.match(M.validateRule("prompt", {mode:"regex", find:"("}, true), /正则/);
  for (const to of ["has spaces", "x".repeat(65), ".name"]) {
    assert.match(M.validateRule("tools", {mode:"full", from:"a", to}, true), /名称/);
  }
  assert.equal(M.validateRule("tools", {mode:"full", from:"a", to:"a.b"}), null);
});
