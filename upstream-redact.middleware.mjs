// Magpie gateway middleware. This file is loaded by moejs, not Bun:
// keep it self-contained, with no Node APIs, imports, timers or network access.

const STATE_KEY = "magpieUpstreamRedact";
const MAX_RULES = 500;
const MAX_TEXT = 100000;
const MAX_GROWTH = 1024 * 1024;
const PROTOCOLS = new Set(["anthropic", "chat", "responses", "gemini"]);

export function onProvider(body, ctx) {
  // A request can be tried on several providers. Never carry a previous try's
  // aliases or stream buffers into the next one.
  ctx.state[STATE_KEY] = undefined;
  if (!body || typeof body !== "object" || !PROTOCOLS.has(ctx.protocol)) return;

  const config = ctx.options || {};
  const provider = ctx.provider?.id;
  const scope = provider !== undefined && config.providers && hasOwn(config.providers, provider)
    ? config.providers[provider]
    : undefined;
  // Provider rules run first, then global rules. Each section keeps its own
  // 500-rule cap, so a provider with 500 rules still gets every global rule.
  const promptRules = [
    ...compilePromptRules(scope?.prompt),
    ...compilePromptRules(config.global?.prompt),
  ];
  const toolRules = [
    ...compileToolRules(scope?.tools),
    ...compileToolRules(config.global?.tools),
  ];

  let result = body;
  if (promptRules.length) result = applyPromptRules(result, ctx.protocol, promptRules);
  if (toolRules.length) {
    const applied = applyToolRules(result, ctx.protocol, toolRules);
    result = applied.body;
    // Commit only after every transformation finished. A thrown hook is sent
    // unchanged by Magpie and must not leave a half-built reverse mapping.
    if (applied.state) ctx.state[STATE_KEY] = applied.state;
  }

  if (result !== body) return result;
}

export function onResponse(body, ctx) {
  const state = ctx.state[STATE_KEY];
  if (!state || !body || typeof body !== "object") return;

  const restore = (name) => state.reverse.get(name) ?? name;
  let result = body;

  switch (ctx.protocol) {
    case "anthropic":
      result = mapField(result, "content", (content) => mapAnthropicContent(content, restore));
      break;
    case "chat":
      result = mapField(result, "choices", (choices) => mapList(choices, (choice) =>
        mapField(choice, "message", (message) => mapChatMessage(message, restore))));
      break;
    case "responses":
      result = mapField(result, "output", (items) => mapList(items, (item) => mapResponsesItem(item, restore)));
      break;
    case "gemini":
      result = mapField(result, "candidates", (candidates) => mapList(candidates, (candidate) =>
        mapField(candidate, "content", (content) => mapGeminiContent(content, restore, false))));
      break;
  }
  if (result !== body) return result;
}

export function onEvent(event, ctx) {
  const state = ctx.state[STATE_KEY];
  if (!state || !event || typeof event !== "object") return;

  const restore = (name) => state.reverse.get(name) ?? name;
  let result = event;

  switch (ctx.protocol) {
    case "anthropic":
      if (event.type === "content_block_start") {
        result = mapField(event, "content_block", (block) => mapAnthropicBlock(block, restore));
      }
      break;
    case "chat":
      result = mapField(event, "choices", (choices) => {
        // A final usage-only chunk can be the last JSON before [DONE].
        if (event.usage && Array.isArray(choices) && !choices.length && state.streams.size) {
          const flushed = [];
          for (const [index, stream] of state.streams) {
            const delta = flushChatStreamNames({}, stream, state.reverse);
            if (delta.tool_calls) flushed.push({ index: index ?? 0, delta, finish_reason: null });
          }
          state.streams.clear();
          if (flushed.length) return flushed;
        }
        return mapList(choices, (choice) => mapChatStreamChoice(choice, state));
      });
      break;
    case "responses":
      if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
        result = mapField(event, "item", (item) => mapResponsesItem(item, restore));
      }
      result = mapField(result, "response", (response) => mapField(response, "output", (items) =>
        mapList(items, (item) => mapResponsesItem(item, restore))));
      break;
    case "gemini":
      result = mapField(result, "candidates", (candidates) => mapList(candidates, (candidate) =>
        mapField(candidate, "content", (content) => mapGeminiContent(content, restore, false))));
      break;
  }
  if (result !== event) return result;
}

// ---------------------------------------------------------------------------
// Options

function limitedRules(raw) {
  if (raw.length <= MAX_RULES) return raw;
  console.log("upstream-redact: only the first 500 rules in an oversized section are active");
  return raw.slice(0, MAX_RULES);
}

function compilePromptRules(raw) {
  const rules = [];
  if (!Array.isArray(raw)) return rules;

  for (const item of limitedRules(raw)) {
    if (!item || typeof item !== "object" || item.enabled === false) continue;
    const mode = item.mode;
    if (mode !== "substring" && mode !== "regex") continue;

    const find = typeof item.find === "string" ? item.find : "";
    const replace = typeof item.replace === "string" ? item.replace : "";
    if (!find || find.length > MAX_TEXT || replace.length > MAX_TEXT) continue;

    if (mode === "substring") {
      rules.push({ mode, find, replace });
      continue;
    }

    const flags = normalizeFlags(item.flags);
    if (flags === null) continue;
    try {
      rules.push({ mode, pattern: new RegExp(find, `g${flags}`), replace });
    } catch {
      continue;
    }
  }
  return rules;
}

function compileToolRules(raw) {
  const rules = [];
  if (!Array.isArray(raw)) return rules;

  for (const item of limitedRules(raw)) {
    if (!item || typeof item !== "object" || item.enabled === false) continue;
    if (item.mode !== "full" && item.mode !== "keyword") continue;

    const from = typeof item.from === "string" ? item.from : "";
    const to = typeof item.to === "string" ? item.to : "";
    if (!from || from.length > MAX_TEXT || to.length > MAX_TEXT) continue;
    if (item.mode === "full" && !to) continue;
    rules.push({ mode: item.mode, from, to });
  }
  return rules;
}

function normalizeFlags(value) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || !/^[gimsu]*$/.test(value)) return null;
  let flags = "";
  for (const flag of value) {
    if (flag !== "g" && !flags.includes(flag)) flags += flag;
  }
  return flags;
}

// ---------------------------------------------------------------------------
// System prompts

function applyPromptRules(body, protocol, rules) {
  const budget = { remaining: MAX_GROWTH };
  const replaceText = (text) => replacePromptText(text, rules, budget);
  let result = body;

  switch (protocol) {
    case "anthropic":
      result = mapField(result, "system", (system) => replaceContent(system, replaceText));
      break;
    case "chat":
      result = mapField(result, "messages", (messages) => mapList(messages, (message) =>
        mapSystemContent(message, replaceText)));
      break;
    case "responses":
      result = mapField(result, "instructions", replaceText);
      result = mapField(result, "input", (items) => mapList(items, (item) =>
        mapSystemContent(item, replaceText)));
      break;
    case "gemini":
      for (const key of ["systemInstruction", "system_instruction"]) {
        result = mapField(result, key, (instruction) => replaceGeminiInstruction(instruction, replaceText));
      }
      break;
  }
  return result;
}

function replacePromptText(text, rules, budget) {
  if (typeof text !== "string" || !text) return text;
  let result = text;
  for (const rule of rules) {
    try {
      let remaining = budget.remaining;
      if (rule.mode === "substring") {
        if (!result.includes(rule.find)) continue;
        const parts = result.split(rule.find);
        remaining -= (parts.length - 1) * Math.max(0, rule.replace.length - rule.find.length);
        if (remaining < 0) throw new RangeError();
        result = parts.join(rule.replace);
      } else {
        rule.pattern.lastIndex = 0;
        result = result.replace(rule.pattern, (...args) => {
          const limit = args[0].length + remaining;
          const value = expandReplacement(rule.replace, args, limit);
          remaining -= Math.max(0, value.length - args[0].length);
          if (remaining < 0) throw new RangeError();
          return value;
        });
      }
      budget.remaining = remaining;
    } catch {
      console.log("upstream-redact: skipped prompt rule due to expansion limit or replacement error");
    }
  }
  return result;
}

// Bound capture and context expansion before allocating the replacement string.
function expandReplacement(template, args, limit) {
  if (!template.includes("$")) return template;
  const last = args[args.length - 1];
  const groups = typeof last === "object" ? last : null;
  const offsetIndex = args.length - (groups ? 3 : 2);
  const offset = args[offsetIndex];
  const input = args[offsetIndex + 1];
  const tokens = groups ? /\$(?:[$&`']|\d\d?|<[^>]*>)/g : /\$(?:[$&`']|\d\d?)/g;
  return template.replace(tokens, (token) => {
    let value = token;
    switch (token[1]) {
      case "$": value = "$"; break;
      case "&": value = args[0]; break;
      case "`": value = input.slice(0, offset); break;
      case "'": value = input.slice(offset + args[0].length); break;
      case "<": value = groups[token.slice(2, -1)] ?? ""; break;
      default: {
        const n = Number(token.slice(1));
        if (n > 0 && n < offsetIndex) value = args[n] ?? "";
        else if (token.length === 3 && Number(token[1]) > 0 && Number(token[1]) < offsetIndex) {
          value = (args[Number(token[1])] ?? "") + token[2];
        }
      }
    }
    limit -= value.length;
    if (limit < 0) throw new RangeError();
    return value;
  });
}

function replaceContent(content, replaceText) {
  if (typeof content === "string") return replaceText(content);
  if (!Array.isArray(content)) return content;

  let changed = false;
  const result = content.map((block) => {
    if (!block || typeof block !== "object") return block;
    if (block.type !== undefined && block.type !== "text" && block.type !== "input_text") return block;
    const text = replaceText(block.text);
    if (text === block.text) return block;
    changed = true;
    return { ...block, text };
  });
  return changed ? result : content;
}

function mapSystemContent(message, replaceText) {
  if (!message || (message.role !== "system" && message.role !== "developer")) return message;
  return mapField(message, "content", (content) => replaceContent(content, replaceText));
}

function replaceGeminiInstruction(instruction, replaceText) {
  if (typeof instruction === "string") return replaceText(instruction);
  return mapField(instruction, "parts", (parts) => mapList(parts, (part) => {
    if (!part || typeof part !== "object" || typeof part.text !== "string") return part;
    const text = replaceText(part.text);
    return text === part.text ? part : { ...part, text };
  }));
}

// ---------------------------------------------------------------------------
// Tool names: request collection and rewriting

function applyToolRules(body, protocol, rules) {
  const names = new Set();
  mapRequestToolNames(body, protocol, (name) => {
    if (typeof name === "string" && name) names.add(name);
    return name;
  });
  if (!names.size) return { body, state: null };

  const mapping = buildToolMapping(names, rules, protocol);
  if (!mapping) {
    console.log("upstream-redact: tool renaming skipped because of invalid or ambiguous names");
    return { body, state: null };
  }
  if (!mapping.aliases.size) return { body, state: null };

  const result = mapRequestToolNames(body, protocol, (name) => mapping.aliases.get(name) ?? name);
  return {
    body: result,
    state: { reverse: mapping.reverse, upstream: mapping.upstream, streams: new Map() },
  };
}

function buildToolMapping(names, rules, protocol) {
  const valid = protocol === "gemini" ? /^[a-zA-Z_][a-zA-Z0-9_.:-]{0,63}$/ : /^[a-zA-Z0-9_-]{1,64}$/;
  const aliases = new Map();
  for (const original of names) {
    let alias = original;
    for (const rule of rules) {
      if (rule.mode === "full") {
        if (original !== rule.from) continue;
        alias = rule.to;
        break;
      }
      if (!original.includes(rule.from)) continue;
      if (rule.to.length > 64) return null;
      alias = original.split(rule.from).join(rule.to);
      break;
    }
    if (!alias) return null;
    if (alias !== original) {
      if (!valid.test(alias)) return null;
      aliases.set(original, alias);
    }
  }

  const reverse = new Map();
  for (const [original, alias] of aliases) {
    // An alias equal to an unchanged original is ambiguous on the way back.
    // An alias equal to another renamed original is fine: that original is
    // sent under its own alias, and reverse maps this alias to this original.
    if (names.has(alias) && !aliases.has(alias)) return null;
    if (reverse.has(alias)) return null;
    reverse.set(alias, original);
  }
  return { aliases, reverse, upstream: Array.from(names, (name) => aliases.get(name) ?? name) };
}

function mapRequestToolNames(body, protocol, rename) {
  let result = body;
  switch (protocol) {
    case "anthropic":
      result = mapField(result, "tools", (tools) => mapList(tools, (tool) => mapName(tool, rename)));
      result = mapField(result, "tool_choice", (choice) =>
        choice?.type === "tool" ? mapName(choice, rename) : choice);
      result = mapField(result, "messages", (messages) => mapList(messages, (message) =>
        mapField(message, "content", (content) => mapAnthropicContent(content, rename))));
      break;
    case "chat":
      result = mapField(result, "tools", (tools) => mapList(tools, (tool) => mapChatTool(tool, rename)));
      result = mapField(result, "tool_choice", (choice) => mapChatChoice(choice, rename));
      result = mapField(result, "messages", (messages) => mapList(messages, (message) =>
        mapField(message, "tool_calls", (calls) => mapList(calls, (call) => mapChatTool(call, rename)))));
      break;
    case "responses":
      result = mapField(result, "tools", (tools) => mapList(tools, (tool) => mapResponsesTool(tool, rename)));
      result = mapField(result, "tool_choice", (choice) => mapResponsesChoice(choice, rename));
      result = mapField(result, "input", (items) => mapList(items, (item) => mapResponsesItem(item, rename)));
      break;
    case "gemini":
      result = mapField(result, "tools", (tools) => mapList(tools, (tool) => mapGeminiTool(tool, rename)));
      for (const key of ["toolConfig", "tool_config"]) {
        result = mapField(result, key, (config) => mapGeminiConfig(config, rename));
      }
      result = mapField(result, "contents", (contents) => mapList(contents, (content) =>
        mapGeminiContent(content, rename, true)));
      break;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Protocol field mapping

function mapName(object, rename) {
  return mapField(object, "name", rename);
}

function mapAnthropicContent(content, rename) {
  return mapList(content, (block) => mapAnthropicBlock(block, rename));
}

function mapAnthropicBlock(block, rename) {
  switch (block?.type) {
    case "tool_use": return mapName(block, rename);
    case "tool_reference": return mapField(block, "tool_name", rename);
    case "tool_result":
    case "tool_search_tool_result":
      return mapField(block, "content", (content) => {
        if (content?.type === "tool_search_tool_search_result") {
          return mapField(content, "tool_references", (refs) => mapAnthropicContent(refs, rename));
        }
        return mapAnthropicContent(content, rename);
      });
    default: return block;
  }
}

function mapChatTool(tool, rename) {
  if ((tool?.type === "function" || tool?.type === undefined) && tool?.function) {
    return mapField(tool, "function", (definition) => mapName(definition, rename));
  }
  if ((tool?.type === "custom" || tool?.type === undefined) && tool?.custom) {
    return mapField(tool, "custom", (definition) => mapName(definition, rename));
  }
  return tool;
}

function mapChatChoice(choice, rename) {
  if (choice?.type === "allowed_tools") {
    const mapAllowed = (value) => mapField(value, "tools", (tools) => mapList(tools, (tool) => mapChatTool(tool, rename)));
    return mapField(mapAllowed(choice), "allowed_tools", mapAllowed);
  }
  return mapChatTool(choice, rename);
}

function mapChatMessage(message, rename) {
  return mapField(message, "tool_calls", (calls) => mapList(calls, (call) => mapChatTool(call, rename)));
}

function mapResponsesTool(tool, rename) {
  return tool?.type === "function" || tool?.type === "custom" ? mapName(tool, rename) : tool;
}

function mapResponsesChoice(choice, rename) {
  if (choice?.type === "allowed_tools") {
    return mapField(choice, "tools", (tools) => mapList(tools, (tool) => mapResponsesTool(tool, rename)));
  }
  return mapResponsesTool(choice, rename);
}

function mapResponsesItem(item, rename) {
  return item?.type === "function_call" || item?.type === "custom_tool_call"
    ? mapName(item, rename)
    : item;
}

function mapGeminiTool(tool, rename) {
  let result = tool;
  for (const key of ["functionDeclarations", "function_declarations"]) {
    result = mapField(result, key, (declarations) => mapList(declarations, (declaration) =>
      mapName(declaration, rename)));
  }
  return result;
}

function mapGeminiConfig(config, rename) {
  let result = config;
  for (const key of ["functionCallingConfig", "function_calling_config"]) {
    result = mapField(result, key, (calling) => {
      let next = calling;
      for (const namesKey of ["allowedFunctionNames", "allowed_function_names"]) {
        next = mapField(next, namesKey, (names) => mapList(names, rename));
      }
      return next;
    });
  }
  return result;
}

function mapGeminiContent(content, rename, request) {
  return mapField(content, "parts", (parts) => mapList(parts, (part) => {
    let result = part;
    for (const key of ["functionCall", "function_call"]) {
      result = mapField(result, key, (call) => mapName(call, rename));
    }
    if (request) {
      for (const key of ["functionResponse", "function_response"]) {
        result = mapField(result, key, (response) => mapName(response, rename));
      }
    }
    return result;
  }));
}

// ---------------------------------------------------------------------------
// Chat Completions streams: names can be split over several deltas

function mapChatStreamChoice(choice, state) {
  if (!choice || typeof choice !== "object") return choice;
  const delta = choice.delta;
  let stream = state.streams.get(choice.index);
  if (!stream && Array.isArray(delta?.tool_calls)) {
    stream = { tools: new Map() };
    state.streams.set(choice.index, stream);
  }
  if (!stream) return choice;

  let nextDelta = mapField(delta, "tool_calls", (calls) =>
    mapList(calls, (call) => mapChatStreamCall(call, stream, state)));

  if (choice.finish_reason != null) {
    nextDelta = flushChatStreamNames(nextDelta, stream, state.reverse);
    state.streams.delete(choice.index);
  }
  if (nextDelta === delta) return choice;
  return { ...choice, delta: nextDelta };
}

function mapChatStreamCall(call, stream, state) {
  if (!call || typeof call !== "object") return call;
  const kind = call.function ? "function" : call.custom ? "custom" : undefined;
  if (!kind || (call.type !== undefined && call.type !== kind)) return call;
  const index = call.index ?? 0;
  return mapField(call, kind, (part) => mapChatStreamName(part, stream.tools, index, kind, state));
}

function mapChatStreamName(part, calls, index, kind, state) {
  if (!part || typeof part !== "object") return part;
  const pending = calls.get(index);
  if (pending?.done) return part;

  const fragment = part.name;
  const input = kind === "custom" ? part.input : part.arguments;
  const inputStarted = typeof input === "string" && input.length > 0;
  if (!pending && (typeof fragment !== "string" || fragment.length === 0)) return part;
  if (pending && typeof fragment !== "string" && !inputStarted) return part;

  const name = (pending?.name ?? "") + (typeof fragment === "string" ? fragment : "");
  // Only names actually sent upstream can extend a complete alias.
  const candidates = state.reverse.has(name) ? state.upstream : Array.from(state.reverse.keys());
  const complete = inputStarted || !candidates.some((candidate) =>
    candidate.length > name.length && candidate.startsWith(name));
  calls.set(index, complete ? { done: true } : { name, kind });
  const value = complete ? (state.reverse.get(name) ?? name) : "";
  return value === fragment ? part : { ...part, name: value };
}

function flushChatStreamNames(delta, stream, reverse) {
  let result = delta;
  for (const [index, pending] of stream.tools) {
    if (pending.done) continue;
    const name = reverse.get(pending.name) ?? pending.name;
    const calls = Array.isArray(result?.tool_calls) ? result.tool_calls.slice() : [];
    const position = calls.findIndex((call) => call?.index === index);
    if (position < 0) {
      calls.push({ index, [pending.kind]: { name } });
    } else {
      const call = calls[position];
      calls[position] = { ...call, [pending.kind]: { ...call[pending.kind], name } };
    }
    result = { ...result, tool_calls: calls };
  }
  return result;
}

// ---------------------------------------------------------------------------
// Small copy-on-write helpers

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function mapField(object, key, transform) {
  if (!object || typeof object !== "object") return object;
  const value = transform(object[key]);
  return value === object[key] ? object : { ...object, [key]: value };
}

function mapList(list, transform) {
  if (!Array.isArray(list)) return list;
  let result;
  for (let index = 0; index < list.length; index++) {
    const value = transform(list[index]);
    if (value !== list[index]) {
      if (!result) result = list.slice();
      result[index] = value;
    }
  }
  return result ?? list;
}
