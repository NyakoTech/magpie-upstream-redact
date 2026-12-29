import test from "node:test";
import assert from "node:assert/strict";

import { onProvider, onResponse, onEvent } from "../upstream-redact.middleware.mjs";

function options({ prompt = [], tools = [], providers = {} } = {}) {
  return {
    version: 1,
    global: { prompt, tools },
    providers,
  };
}

function request(body, { protocol = "chat", provider = "factory", opts, state = {} } = {}) {
  const ctx = {
    protocol,
    provider: provider === undefined ? undefined : { id: provider },
    options: opts,
    state,
  };
  const result = onProvider(body, ctx);
  return { body: result ?? body, state: ctx.state, ctx };
}

function response(body, { protocol = "chat", state }) {
  return onResponse(body, { protocol, state }) ?? body;
}

function event(value, { protocol = "chat", state }) {
  return onEvent(value, { protocol, state }) ?? value;
}

test("substring rules replace every occurrence with literal replacement text", () => {
  const body = {
    messages: [
      { role: "system", content: "OMP helps OMP users." },
      { role: "developer", content: [{ type: "text", text: "OMP developer" }, { type: "image_url", image_url: { url: "x" } }] },
      { role: "user", content: "OMP user stays." },
      { role: "assistant", content: "OMP assistant stays." },
    ],
  };
  const before = structuredClone(body);
  const { body: out, state } = request(body, {
    protocol: "chat",
    opts: options({ prompt: [{ mode: "substring", find: "OMP", replace: "$& Agent" }] }),
  });

  assert.deepEqual(body, before, "input must not be mutated");
  assert.equal(out.messages[0].content, "$& Agent helps $& Agent users.");
  assert.deepEqual(out.messages[1].content, [
    { type: "text", text: "$& Agent developer" },
    { type: "image_url", image_url: { url: "x" } },
  ]);
  assert.equal(out.messages[2].content, "OMP user stays.");
  assert.equal(out.messages[3].content, "OMP assistant stays.");
  assert.equal(state.magpieUpstreamRedact, undefined);
});

test("regex rules support capture groups, flags, named groups and sequential replacement", () => {
  const { body: out } = request({
    messages: [{ role: "system", content: "you are omp. YOU ARE droid. code 42" }],
  }, {
    opts: options({
      prompt: [
        { mode: "regex", find: "you are ([^.]+)\\.", flags: "i", replace: "You are $1's assistant." },
        { mode: "regex", find: "(?<what>code) (\\d+)", flags: "", replace: "$<what> $2!" },
      ],
    }),
  });
  assert.equal(out.messages[0].content, "You are omp's assistant. You are droid's assistant. code 42!");
});

test("invalid prompt rules are skipped without disabling valid ones", () => {
  const { body: out } = request({
    messages: [{ role: "system", content: "alpha beta" }],
  }, {
    opts: options({
      prompt: [
        { mode: "regex", find: "(", flags: "", replace: "bad" },
        { mode: "regex", find: "alpha", flags: "z", replace: "bad" },
        { enabled: false, mode: "substring", find: "alpha", replace: "off" },
        { mode: "substring", find: "alpha", replace: "A" },
        { mode: "regex", find: "A", flags: "g", replace: "AA" },
      ],
    }),
  });
  assert.equal(out.messages[0].content, "AA beta");
});

test("Anthropic prompt rewriting covers system string and text blocks", () => {
  const body = {
    system: [{ type: "text", text: "OMP system", cache_control: { type: "ephemeral" } }, { type: "image", source: {} }],
    messages: [{ role: "user", content: [{ type: "text", text: "OMP user" }] }],
  };
  const { body: out } = request(body, {
    protocol: "anthropic",
    opts: options({ prompt: [{ mode: "substring", find: "OMP", replace: "Neutral" }] }),
  });
  assert.deepEqual(out.system, [
    { type: "text", text: "Neutral system", cache_control: { type: "ephemeral" } },
    { type: "image", source: {} },
  ]);
  assert.equal(out.messages[0].content[0].text, "OMP user");
});

test("Responses prompt rewriting covers instructions and system/developer messages", () => {
  const body = {
    instructions: "OMP instructions",
    input: [
      { role: "system", content: [{ type: "input_text", text: "OMP system" }] },
      { role: "developer", content: "OMP developer" },
      { role: "user", content: [{ type: "input_text", text: "OMP user" }] },
      { type: "function_call", name: "tool", arguments: "{}" },
    ],
  };
  const { body: out } = request(body, {
    protocol: "responses",
    opts: options({ prompt: [{ mode: "substring", find: "OMP", replace: "Neutral" }] }),
  });
  assert.equal(out.instructions, "Neutral instructions");
  assert.equal(out.input[0].content[0].text, "Neutral system");
  assert.equal(out.input[1].content, "Neutral developer");
  assert.equal(out.input[2].content[0].text, "OMP user");
  assert.deepEqual(out.input[3], body.input[3]);
});

test("Gemini prompt rewriting covers camelCase and snake_case system instructions", () => {
  const body = {
    systemInstruction: { parts: [{ text: "OMP camel" }, { functionCall: { name: "x" } }] },
    system_instruction: { parts: [{ text: "OMP snake" }] },
    contents: [{ role: "user", parts: [{ text: "OMP user" }] }],
  };
  const { body: out } = request(body, {
    protocol: "gemini",
    opts: options({ prompt: [{ mode: "substring", find: "OMP", replace: "Neutral" }] }),
  });
  assert.equal(out.systemInstruction.parts[0].text, "Neutral camel");
  assert.deepEqual(out.systemInstruction.parts[1], { functionCall: { name: "x" } });
  assert.equal(out.system_instruction.parts[0].text, "Neutral snake");
  assert.equal(out.contents[0].parts[0].text, "OMP user");
});

test("full-name and keyword tool rules rewrite declarations, choices and history, then restore replies", () => {
  const opts = options({
    tools: [
      { mode: "full", from: "read_file", to: "rf" },
      { mode: "keyword", from: "mcp_", to: "x_" },
      { mode: "keyword", from: "_", to: "-" },
      { mode: "full", from: "read_file", to: "too-late" },
    ],
  });
  const body = {
    tools: [
      { type: "function", function: { name: "read_file", parameters: {} } },
      { type: "custom", custom: { name: "mcp_search", format: {} } },
      { type: "function", function: { name: "other_tool" } },
      { type: "web_search" },
    ],
    tool_choice: {
      type: "allowed_tools",
      allowed_tools: {
        mode: "auto",
        tools: [{ type: "function", function: { name: "read_file" } }, { type: "function", function: { name: "other_tool" } }],
      },
    },
    messages: [
      { role: "user", content: "read_file and mcp_search" },
      { role: "assistant", content: null, tool_calls: [
        { id: "1", type: "function", function: { name: "read_file", arguments: "{}" } },
        { id: "2", type: "custom", custom: { name: "mcp_search", input: "{}" } },
        { id: "3", type: "function", function: { name: "other_tool", arguments: "{}" } },
      ] },
      { role: "tool", tool_call_id: "1", content: "read_file output" },
    ],
  };
  const { body: out, state } = request(body, { protocol: "chat", opts });

  assert.deepEqual(out.tools.map((tool) => tool.function?.name ?? tool.custom?.name ?? tool.type), ["rf", "x_search", "other-tool", "web_search"]);
  assert.deepEqual(out.tool_choice.allowed_tools.tools.map((tool) => tool.function.name), ["rf", "other-tool"]);
  assert.equal(out.tool_choice.allowed_tools.mode, "auto");
  const flat = request({ tool_choice: { type: "allowed_tools", tools: body.tool_choice.allowed_tools.tools } }, { opts });
  assert.equal(flat.body.tool_choice.tools[0].function.name, "rf");
  assert.deepEqual(out.messages[1].tool_calls.map((call) => call.function?.name ?? call.custom?.name), ["rf", "x_search", "other-tool"]);
  assert.equal(out.messages[0].content, "read_file and mcp_search", "plain text is not renamed");
  assert.equal(out.messages[2].content, "read_file output", "tool output text is not renamed");

  const reply = {
    choices: [{
      message: {
        role: "assistant",
        content: "calling rf",
        tool_calls: [
          { id: "a", type: "function", function: { name: "rf", arguments: "{}" } },
          { id: "b", type: "custom", custom: { name: "x_search", input: "{}" } },
          { id: "c", type: "function", function: { name: "other-tool", arguments: "{}" } },
          { id: "d", type: "function", function: { name: "not_an_alias", arguments: "{}" } },
        ],
      },
    }],
  };
  const restored = response(reply, { protocol: "chat", state });
  assert.deepEqual(restored.choices[0].message.tool_calls.map((call) => call.function?.name ?? call.custom?.name), [
    "read_file", "mcp_search", "other_tool", "not_an_alias",
  ]);
  assert.equal(restored.choices[0].message.content, "calling rf");
});

test("Anthropic tools, forced choice and historical calls are round-tripped", () => {
  const opts = options({ tools: [{ mode: "keyword", from: "read_", to: "r_" }] });
  const body = {
    tools: [{ name: "read_file", input_schema: {} }, { name: "write_file", input_schema: {} }],
    tool_choice: { type: "tool", name: "read_file" },
    messages: [{
      role: "assistant",
      content: [
        { type: "text", text: "read_file stays in text" },
        { type: "tool_use", id: "t1", name: "read_file", input: {} },
        { type: "tool_result", tool_use_id: "t1", content: "read_file output" },
      ],
    }],
  };
  const { body: out, state } = request(body, { protocol: "anthropic", opts });
  assert.deepEqual(out.tools.map((tool) => tool.name), ["r_file", "write_file"]);
  assert.equal(out.tool_choice.name, "r_file");
  assert.equal(out.messages[0].content[1].name, "r_file");
  assert.equal(out.messages[0].content[0].text, "read_file stays in text");
  assert.equal(out.messages[0].content[2].content, "read_file output");

  const reply = {
    content: [
      { type: "text", text: "r_file" },
      { type: "tool_use", id: "t2", name: "r_file", input: { path: "x" } },
    ],
  };
  const restored = response(reply, { protocol: "anthropic", state });
  assert.equal(restored.content[0].text, "r_file");
  assert.equal(restored.content[1].name, "read_file");
  assert.deepEqual(restored.content[1].input, { path: "x" });
});

test("Responses tools, choices, history and replies are round-tripped", () => {
  const opts = options({ tools: [{ mode: "full", from: "read_file", to: "rf" }] });
  const body = {
    tools: [
      { type: "function", name: "read_file", parameters: {} },
      { type: "custom", name: "read_file", format: {} },
      { type: "web_search" },
    ],
    tool_choice: { type: "allowed_tools", tools: [{ type: "function", name: "read_file" }] },
    input: [
      { type: "function_call", call_id: "1", name: "read_file", arguments: "{}" },
      { type: "custom_tool_call", call_id: "2", name: "read_file", input: "{}" },
      { type: "function_call_output", call_id: "1", output: "read_file" },
    ],
  };
  const { body: out, state } = request(body, { protocol: "responses", opts });
  assert.deepEqual(out.tools.map((tool) => tool.name ?? tool.type), ["rf", "rf", "web_search"]);
  assert.equal(out.tool_choice.tools[0].name, "rf");
  assert.deepEqual(out.input.map((item) => item.name ?? item.output), ["rf", "rf", "read_file"]);

  const reply = {
    output: [
      { type: "message", content: [{ type: "output_text", text: "rf" }] },
      { type: "function_call", call_id: "3", name: "rf", arguments: "{}" },
      { type: "custom_tool_call", call_id: "4", name: "rf", input: "{}" },
    ],
  };
  const restored = response(reply, { protocol: "responses", state });
  assert.equal(restored.output[0].content[0].text, "rf");
  assert.equal(restored.output[1].name, "read_file");
  assert.equal(restored.output[2].name, "read_file");
});

test("Gemini tool declarations, config, history and replies are round-tripped", () => {
  const opts = options({ tools: [{ mode: "keyword", from: "mcp_", to: "x_" }] });
  const body = {
    tools: [{ functionDeclarations: [{ name: "mcp_search" }], function_declarations: [{ name: "mcp_other" }] }],
    toolConfig: { functionCallingConfig: { allowedFunctionNames: ["mcp_search"] } },
    tool_config: { function_calling_config: { allowed_function_names: ["mcp_other"] } },
    contents: [{
      role: "model",
      parts: [
        { functionCall: { name: "mcp_search", args: {} } },
        { function_call: { name: "mcp_other", args: {} } },
        { functionResponse: { name: "mcp_search", response: { text: "mcp_search" } } },
        { function_response: { name: "mcp_other", response: {} } },
        { text: "mcp_search" },
      ],
    }],
  };
  const { body: out, state } = request(body, { protocol: "gemini", opts });
  assert.equal(out.tools[0].functionDeclarations[0].name, "x_search");
  assert.equal(out.tools[0].function_declarations[0].name, "x_other");
  assert.deepEqual(out.toolConfig.functionCallingConfig.allowedFunctionNames, ["x_search"]);
  assert.deepEqual(out.tool_config.function_calling_config.allowed_function_names, ["x_other"]);
  assert.deepEqual(out.contents[0].parts.map((part) => part.functionCall?.name ?? part.function_call?.name ?? part.functionResponse?.name ?? part.function_response?.name ?? part.text), [
    "x_search", "x_other", "x_search", "x_other", "mcp_search",
  ]);

  const reply = {
    candidates: [{
      content: {
        parts: [
          { text: "x_search" },
          { functionCall: { name: "x_search", args: {} } },
          { function_call: { name: "x_other", args: {} } },
        ],
      },
    }],
  };
  const restored = response(reply, { protocol: "gemini", state });
  assert.equal(restored.candidates[0].content.parts[0].text, "x_search");
  assert.equal(restored.candidates[0].content.parts[1].functionCall.name, "mcp_search");
  assert.equal(restored.candidates[0].content.parts[2].function_call.name, "mcp_other");
});

test("a collision with an unchanged original disables all tool renaming but keeps prompt rules", () => {
  const opts = options({
    prompt: [{ mode: "substring", find: "OMP", replace: "Neutral" }],
    tools: [
      { mode: "full", from: "alpha", to: "beta" },
      { mode: "keyword", from: "gamma", to: "delta" },
    ],
  });
  const body = {
    messages: [
      { role: "system", content: "OMP" },
      { role: "assistant", content: null, tool_calls: [{ type: "function", function: { name: "alpha" } }] },
    ],
    tools: [
      { type: "function", function: { name: "alpha" } },
      { type: "function", function: { name: "beta" } },
      { type: "function", function: { name: "gamma_one" } },
    ],
  };
  const { body: out, state } = request(body, { protocol: "chat", opts });
  assert.equal(out.messages[0].content, "Neutral");
  assert.deepEqual(out.tools.map((tool) => tool.function.name), ["alpha", "beta", "gamma_one"]);
  assert.equal(out.messages[1].tool_calls[0].function.name, "alpha");
  assert.equal(state.magpieUpstreamRedact, undefined);
});

test("duplicate aliases and empty aliases disable tool renaming", () => {
  const duplicate = request({
    tools: [{ type: "function", function: { name: "a" } }, { type: "function", function: { name: "b" } }],
  }, {
    opts: options({ tools: [{ mode: "full", from: "a", to: "same" }, { mode: "full", from: "b", to: "same" }] }),
  });
  assert.deepEqual(duplicate.body.tools.map((tool) => tool.function.name), ["a", "b"]);
  assert.equal(duplicate.state.magpieUpstreamRedact, undefined);

  const empty = request({
    tools: [{ type: "function", function: { name: "read" } }],
  }, {
    opts: options({ tools: [{ mode: "keyword", from: "read", to: "" }] }),
  });
  assert.equal(empty.body.tools[0].function.name, "read");
  assert.equal(empty.state.magpieUpstreamRedact, undefined);
});

test("swaps and chains of renamed names remain unambiguous", () => {
  const swapped = request({
    tools: [{ type: "function", function: { name: "a" } }, { type: "function", function: { name: "b" } }],
  }, {
    opts: options({ tools: [{ mode: "full", from: "a", to: "b" }, { mode: "full", from: "b", to: "a" }] }),
  });
  assert.deepEqual(swapped.body.tools.map((tool) => tool.function.name), ["b", "a"]);
  const swappedReply = response({
    choices: [{ message: { tool_calls: [
      { type: "function", function: { name: "b" } },
      { type: "function", function: { name: "a" } },
    ] } }],
  }, { protocol: "chat", state: swapped.state });
  assert.deepEqual(swappedReply.choices[0].message.tool_calls.map((call) => call.function.name), ["a", "b"]);

  const chained = request({
    tools: [{ type: "function", function: { name: "a" } }, { type: "function", function: { name: "b" } }],
  }, {
    opts: options({ tools: [{ mode: "full", from: "a", to: "b" }, { mode: "full", from: "b", to: "c" }] }),
  });
  assert.deepEqual(chained.body.tools.map((tool) => tool.function.name), ["b", "c"]);
  const chainedReply = response({
    choices: [{ message: { tool_calls: [
      { type: "function", function: { name: "b" } },
      { type: "function", function: { name: "c" } },
    ] } }],
  }, { protocol: "chat", state: chained.state });
  assert.deepEqual(chainedReply.choices[0].message.tool_calls.map((call) => call.function.name), ["a", "b"]);
});

test("provider sections run before global rules and empty provider sections do not disable global", () => {
  const opts = options({
    prompt: [
      { mode: "substring", find: "GLOBAL_PROMPT", replace: "global prompt" },
      { mode: "substring", find: "MID", replace: "DONE" },
    ],
    tools: [
      { mode: "full", from: "global_tool", to: "gt" },
      { mode: "full", from: "shared", to: "global_shared" },
    ],
    providers: {
      factory: {
        prompt: [
          { mode: "substring", find: "FACTORY_PROMPT", replace: "factory prompt" },
          { mode: "substring", find: "STEP", replace: "MID" },
        ],
        tools: [
          { mode: "full", from: "shared", to: "provider_shared" },
        ],
      },
      bare: {
        prompt: [],
        tools: [],
      },
    },
  });

  const factory = request({
    messages: [{ role: "system", content: "STEP FACTORY_PROMPT GLOBAL_PROMPT" }],
    tools: [
      { type: "function", function: { name: "global_tool" } },
      { type: "function", function: { name: "shared" } },
    ],
  }, { protocol: "chat", provider: "factory", opts });
  assert.equal(factory.body.messages[0].content, "DONE factory prompt global prompt");
  assert.deepEqual(factory.body.tools.map((tool) => tool.function.name), ["gt", "provider_shared"]);

  const bare = request({
    messages: [{ role: "system", content: "GLOBAL_PROMPT" }],
    tools: [{ type: "function", function: { name: "global_tool" } }],
  }, { protocol: "chat", provider: "bare", opts });
  assert.equal(bare.body.messages[0].content, "global prompt");
  assert.equal(bare.body.tools[0].function.name, "gt");

  const unknown = request({
    messages: [{ role: "system", content: "GLOBAL_PROMPT" }],
  }, { protocol: "chat", provider: "missing", opts });
  assert.equal(unknown.body.messages[0].content, "global prompt");
});

test("state is reset for each provider try so a failed try cannot affect the next reply", () => {
  const opts = options({
    tools: [],
    providers: {
      factory: { tools: [{ mode: "full", from: "read_file", to: "rf" }] },
      other: { tools: [] },
    },
  });
  const state = {};
  const body = { tools: [{ type: "function", function: { name: "read_file" } }] };

  const first = request(body, { protocol: "chat", provider: "factory", opts, state });
  assert.equal(first.body.tools[0].function.name, "rf");
  assert.ok(state.magpieUpstreamRedact);

  const second = request(body, { protocol: "chat", provider: "other", opts, state });
  assert.equal(second.body.tools[0].function.name, "read_file");
  assert.equal(state.magpieUpstreamRedact, undefined);

  const reply = { choices: [{ message: { tool_calls: [{ type: "function", function: { name: "rf" } }] } }] };
  const out = response(reply, { protocol: "chat", state });
  assert.equal(out.choices[0].message.tool_calls[0].function.name, "rf");
});

test("Anthropic streams restore tool names on content_block_start", () => {
  const { state } = request({
    tools: [{ name: "read_file" }],
  }, {
    protocol: "anthropic",
    opts: options({ tools: [{ mode: "full", from: "read_file", to: "rf" }] }),
  });
  const start = { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "rf", input: {} } };
  const out = event(start, { protocol: "anthropic", state });
  assert.equal(out.content_block.name, "read_file");
  const delta = { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"name\":\"rf\"}" } };
  assert.equal(event(delta, { protocol: "anthropic", state }), delta);
});

test("Responses streams restore tool names on items and the final response", () => {
  const { state } = request({
    tools: [{ type: "function", name: "read_file" }],
  }, {
    protocol: "responses",
    opts: options({ tools: [{ mode: "full", from: "read_file", to: "rf" }] }),
  });
  const added = event({
    type: "response.output_item.added",
    item: { type: "function_call", name: "rf" },
  }, { protocol: "responses", state });
  assert.equal(added.item.name, "read_file");

  const done = event({
    type: "response.output_item.done",
    item: { type: "custom_tool_call", name: "rf" },
  }, { protocol: "responses", state });
  assert.equal(done.item.name, "read_file");

  const completed = event({
    type: "response.completed",
    response: { output: [{ type: "function_call", name: "rf" }] },
  }, { protocol: "responses", state });
  assert.equal(completed.response.output[0].name, "read_file");
});

test("Gemini streams restore tool names in candidate parts", () => {
  const { state } = request({
    tools: [{ functionDeclarations: [{ name: "mcp_search" }] }],
  }, {
    protocol: "gemini",
    opts: options({ tools: [{ mode: "keyword", from: "mcp_", to: "x_" }] }),
  });
  const chunk = {
    candidates: [{
      content: {
        parts: [
          { text: "x_search" },
          { functionCall: { name: "x_search", args: {} } },
          { function_call: { name: "x_search", args: {} } },
        ],
      },
    }],
  };
  const out = event(chunk, { protocol: "gemini", state });
  assert.equal(out.candidates[0].content.parts[0].text, "x_search");
  assert.equal(out.candidates[0].content.parts[1].functionCall.name, "mcp_search");
  assert.equal(out.candidates[0].content.parts[2].function_call.name, "mcp_search");
});

test("Chat streams buffer split tool names, preserve arguments and restore parallel calls", () => {
  const opts = options({
    tools: [
      { mode: "full", from: "read_file", to: "rf" },
      { mode: "keyword", from: "mcp_", to: "x_" },
    ],
  });
  const { state } = request({
    tools: [
      { type: "function", function: { name: "read_file" } },
      { type: "function", function: { name: "mcp_search" } },
    ],
  }, { protocol: "chat", opts });

  const names = [];
  const args = [];
  function send(delta, extra = {}) {
    const chunk = event({ choices: [{ index: 0, delta, ...extra }] }, { protocol: "chat", state });
    for (const call of chunk.choices?.[0]?.delta?.tool_calls ?? []) {
      if (call.function?.name !== undefined) names.push(call.function.name);
      if (call.function?.arguments !== undefined) args.push(call.function.arguments);
    }
    return chunk;
  }

  send({ tool_calls: [{ index: 0, type: "function", function: { name: "r" } }] });
  send({ tool_calls: [{ index: 0, type: "function", function: { name: "f" } }] });
  send({ tool_calls: [{ index: 0, type: "function", function: { arguments: "{\"path\":" } }] });
  send({ tool_calls: [{ index: 0, type: "function", function: { arguments: "\"a\"}" } }] });
  send({ tool_calls: [{ index: 1, type: "function", function: { name: "x_" } }] });
  send({ tool_calls: [{ index: 1, type: "function", function: { name: "sea" } }] });
  send({ tool_calls: [{ index: 1, type: "function", function: { name: "rch" } }] });
  send({ tool_calls: [{ index: 1, type: "function", function: { arguments: "{\"q\":1}" } }] });
  send({}, { finish_reason: "tool_calls" });

  assert.equal(names.join(""), "read_filemcp_search");
  assert.deepEqual(args, ["{\"path\":", "\"a\"}", "{\"q\":1}"]);
});

test("Chat stream restores a shorter alias only when it cannot grow into another name", () => {
  const opts = options({
    tools: [
      { mode: "full", from: "first_tool", to: "x" },
      { mode: "full", from: "second_tool", to: "xy" },
      { mode: "full", from: "third_tool", to: "z" },
    ],
  });
  const { state } = request({
    tools: [
      { type: "function", function: { name: "first_tool" } },
      { type: "function", function: { name: "second_tool" } },
      { type: "function", function: { name: "third_tool" } },
      { type: "function", function: { name: "zebra" } },
    ],
  }, { protocol: "chat", opts });

  function send(delta, extra = {}) {
    const chunk = event({ choices: [{ index: 0, delta, ...extra }] }, { protocol: "chat", state });
    return chunk.choices?.[0]?.delta?.tool_calls ?? [];
  }

  // "x" is a prefix of alias "xy": hold it.
  let calls = send({ tool_calls: [{ index: 0, type: "function", function: { name: "x" } }] });
  assert.equal(calls[0].function.name, "");
  calls = send({ tool_calls: [{ index: 0, type: "function", function: { name: "y" } }] });
  assert.equal(calls[0].function.name, "second_tool");

  // "z" is an alias, but also the start of unchanged original "zebra".
  // Arguments prove the name has ended, so it is safe to restore then.
  calls = send({ tool_calls: [{ index: 1, type: "function", function: { name: "z" } }] });
  assert.equal(calls[0].function.name, "");
  calls = send({ tool_calls: [{ index: 1, type: "function", function: { arguments: "{" } }] });
  assert.equal(calls[0].function.name, "third_tool");
  assert.equal(calls[0].function.arguments, "{");
});

test("Chat stream flushes a held-back complete alias on the finish chunk", () => {
  const opts = options({
    tools: [
      { mode: "full", from: "first_tool", to: "x" },
      { mode: "full", from: "second_tool", to: "xy" },
    ],
  });
  const { state } = request({
    tools: [
      { type: "function", function: { name: "first_tool" } },
      { type: "function", function: { name: "second_tool" } },
    ],
  }, { protocol: "chat", opts });

  const first = event({
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, type: "function", function: { name: "x" } }] } }],
  }, { protocol: "chat", state });
  assert.equal(first.choices[0].delta.tool_calls[0].function.name, "");

  const finish = event({
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  }, { protocol: "chat", state });
  assert.deepEqual(finish.choices[0].delta.tool_calls, [
    { index: 0, function: { name: "first_tool" } },
  ]);
  assert.equal(finish.choices[0].finish_reason, "stop");
});

test("Chat custom tool streams use input as the start of arguments", () => {
  const opts = options({ tools: [{ mode: "full", from: "run_shell", to: "rs" }] });
  const { state } = request({
    tools: [{ type: "custom", custom: { name: "run_shell" } }],
  }, { protocol: "chat", opts });

  const first = event({
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, type: "custom", custom: { name: "r" } }] } }],
  }, { protocol: "chat", state });
  assert.equal(first.choices[0].delta.tool_calls[0].custom.name, "");

  const second = event({
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, type: "custom", custom: { name: "s", input: "ls" } }] } }],
  }, { protocol: "chat", state });
  assert.equal(second.choices[0].delta.tool_calls[0].custom.name, "run_shell");
  assert.equal(second.choices[0].delta.tool_calls[0].custom.input, "ls");
});

test("hooks are no-ops without rules, without options and for unknown protocols", () => {
  const body = { messages: [{ role: "system", content: "OMP" }], tools: [{ type: "function", function: { name: "a" } }] };
  const empty = request(body, { protocol: "chat", opts: undefined });
  assert.equal(empty.body, body);
  assert.equal(empty.state.magpieUpstreamRedact, undefined);

  const unknown = request(body, { protocol: "unknown", opts: options({ prompt: [{ mode: "substring", find: "OMP", replace: "x" }] }) });
  assert.equal(unknown.body, body);

  const noState = onResponse({ output: [] }, { protocol: "responses", state: {} });
  assert.equal(noState, undefined);
  const noEvent = onEvent({ type: "x" }, { protocol: "anthropic", state: {} });
  assert.equal(noEvent, undefined);
});

test("Anthropic tool references round-trip in history, search results and streams", () => {
  const protocol = "anthropic";
  const ref = (tool_name) => ({ type: "tool_reference", tool_name });
  const search = (name) => ({ type: "tool_search_tool_result", content: {
    type: "tool_search_tool_search_result", tool_references: [ref(name)],
  } });
  const content = [{ type: "tool_result", content: [ref("read"), { type: "text", text: "read" }] }, search("read")];
  const opts = options({ tools: [{ mode: "full", from: "read", to: "r" }] });
  const { body, state } = request({ messages: [{ role: "user", content }] }, { protocol, opts });
  assert.deepEqual(body.messages[0].content[0].content, [ref("r"), { type: "text", text: "read" }]);
  assert.deepEqual(body.messages[0].content[1], search("r"));
  assert.deepEqual(response({ content: [search("r")] }, { protocol, state }).content, [search("read")]);
  assert.deepEqual(event({ type: "content_block_start", content_block: search("r") }, { protocol, state }).content_block, search("read"));
});

test("provider and global rules are read together, ignoring unrelated providers", () => {
  const opts = { global: { prompt: [{ mode: "regex", find: "y", replace: "z" }] }, providers: {
    get other() { throw Error("unrelated provider"); },
    ["__proto__"]: { prompt: [{ mode: "regex", find: "x", replace: "y" }] },
  } };
  const { body } = request({ system: [{ text: "xx" }, { text: "x" }] }, { protocol: "anthropic", provider: "__proto__", opts });
  assert.deepEqual(body.system, [{ text: "zz" }, { text: "z" }]);
});

test("expansion limits discard only the oversized step, including capture expansions", () => {
  for (const mode of ["substring", "regex"]) {
    const opts = options({ prompt: [
      { mode, find: mode === "regex" ? "(x)" : "x", replace: mode === "regex" ? "$1".repeat(40000) : "y".repeat(40000) },
      { mode: "substring", find: "x", replace: "z" },
    ] });
    const { body } = request({ system: "x".repeat(30) }, { protocol: "anthropic", opts });
    assert.equal(body.system, "z".repeat(30));
  }
});

test("bounded regex replacement retains JavaScript token semantics", () => {
  const find = "(?<a>x)(y)?";
  const replace = "$$|$1|$2|$01|$10|$03|$&|$`|$'|$<a>|$<missing>";
  const opts = options({ prompt: [{ mode: "regex", find, replace }] });
  const system = "ax bxy!";
  assert.equal(request({ system }, { protocol: "anthropic", opts }).body.system, system.replace(new RegExp(find, "g"), replace));
});

test("protocol-specific alias validation skips invalid mappings atomically", () => {
  for (const to of ["name.with.dot", "bad name", "x".repeat(65)]) {
    const opts = options({ tools: [{ mode: "full", from: "a", to }, { mode: "full", from: "b", to: "valid" }] });
    const input = { tools: [{ name: "a" }, { name: "b" }] };
    assert.equal(request(input, { protocol: "anthropic", opts }).body, input);
    const gemini = request({ tools: [{ functionDeclarations: input.tools }] }, { protocol: "gemini", opts });
    assert.equal(gemini.body.tools[0].functionDeclarations[0].name, to.includes(".") ? to : "a");
  }
});

test("Chat flushes ambiguous aliases on a terminal usage chunk without finish_reason", () => {
  const opts = options({ tools: [{ mode: "full", from: "read", to: "x" }] });
  const { state } = request({ tools: ["read", "xy"].map(name => ({ function: { name } })) }, { opts });
  event({ choices: [{ index: 1, delta: { tool_calls: [{ index: 2, function: { name: "x" } }] } }] }, { state });
  const terminal = { choices: [], usage: { total_tokens: 17 } };
  const result = event(terminal, { state });
  assert.equal(result.choices[0].index, 1);
  assert.deepEqual(result.choices[0].delta.tool_calls, [{ index: 2, function: { name: "read" } }]);
  assert.deepEqual(result.usage, terminal.usage);
  assert.equal(event(terminal, { state }), terminal);
});
