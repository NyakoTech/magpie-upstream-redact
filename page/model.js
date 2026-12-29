// Pure configuration and validation helpers for the management page.
// Loaded as a classic script in the browser and through new Function in tests.
(function (root) {
  "use strict";

  const MAX_RULES = 500;
  const MAX_TEXT = 100000;
  const MAX_OPTIONS = 1024 * 1024;
  const PROMPT_MODES = ["substring", "regex"];
  const TOOL_MODES = ["full", "keyword"];
  const SECTIONS = ["prompt", "tools"];
  let idCounter = 0;

  function isObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
  }

  function text(value) {
    return typeof value === "string" ? value : "";
  }

  function newId(prefix) {
    idCounter += 1;
    return `${prefix}${Date.now().toString(36)}_${idCounter.toString(36)}`;
  }

  function newPromptRule(mode) {
    return {
      id: newId("p"),
      enabled: true,
      mode: mode === "regex" ? "regex" : "substring",
      find: "",
      flags: "",
      replace: "",
    };
  }

  function newToolRule(mode) {
    return {
      id: newId("t"),
      enabled: true,
      mode: mode === "keyword" ? "keyword" : "full",
      from: "",
      to: "",
    };
  }

  function loadPromptRule(raw) {
    const rule = isObject(raw) ? raw : {};
    return {
      id: text(rule.id) || newId("p"),
      enabled: rule.enabled !== false,
      mode: PROMPT_MODES.includes(rule.mode) ? rule.mode : "substring",
      find: text(rule.find),
      flags: text(rule.flags),
      replace: text(rule.replace),
    };
  }

  function loadToolRule(raw) {
    const rule = isObject(raw) ? raw : {};
    return {
      id: text(rule.id) || newId("t"),
      enabled: rule.enabled !== false,
      mode: TOOL_MODES.includes(rule.mode) ? rule.mode : "full",
      from: text(rule.from),
      to: text(rule.to),
    };
  }

  function loadRules(section, raw) {
    if (!Array.isArray(raw)) return [];
    return raw.map((rule) =>
      section === "prompt" ? loadPromptRule(rule) : loadToolRule(rule));
  }

  // Keep every provider section the user saved, even if it has no rules yet.
  // A missing section means "inherit global"; an array (including []) means
  // "override". Unknown top-level keys are preserved when saving.
  function loadConfig(raw) {
    const source = isObject(raw) ? raw : {};
    const globalSource = isObject(source.global) ? source.global : {};
    const providers = Object.create(null);

    if (isObject(source.providers)) {
      for (const [id, entry] of Object.entries(source.providers)) {
        if (!isObject(entry)) continue;
        const scope = {};
        if (Array.isArray(entry.prompt)) scope.prompt = loadRules("prompt", entry.prompt);
        if (Array.isArray(entry.tools)) scope.tools = loadRules("tools", entry.tools);
        providers[id] = scope;
      }
    }

    const extra = Object.create(null);
    for (const [key, value] of Object.entries(source)) {
      if (key !== "version" && key !== "global" && key !== "providers") extra[key] = value;
    }

    return {
      version: 1,
      global: {
        prompt: loadRules("prompt", globalSource.prompt),
        tools: loadRules("tools", globalSource.tools),
      },
      providers,
      extra,
    };
  }

  function savePromptRule(rule) {
    return {
      id: text(rule.id),
      enabled: rule.enabled !== false,
      mode: PROMPT_MODES.includes(rule.mode) ? rule.mode : "substring",
      find: text(rule.find),
      flags: text(rule.flags),
      replace: text(rule.replace),
    };
  }

  function saveToolRule(rule) {
    return {
      id: text(rule.id),
      enabled: rule.enabled !== false,
      mode: TOOL_MODES.includes(rule.mode) ? rule.mode : "full",
      from: text(rule.from),
      to: text(rule.to),
    };
  }

  function toOptions(config) {
    const providers = Object.create(null);
    for (const [id, scope] of Object.entries(config.providers || {})) {
      if (!isObject(scope)) continue;
      const saved = {};
      if (Array.isArray(scope.prompt)) saved.prompt = scope.prompt.map(savePromptRule);
      if (Array.isArray(scope.tools)) saved.tools = scope.tools.map(saveToolRule);
      if (Object.keys(saved).length) providers[id] = saved;
    }

    return {
      ...(config.extra || {}),
      version: 1,
      global: {
        prompt: (config.global?.prompt || []).map(savePromptRule),
        tools: (config.global?.tools || []).map(saveToolRule),
      },
      providers: { ...providers },
    };
  }

  function cloneRules(section, rules) {
    const loader = section === "prompt" ? loadPromptRule : loadToolRule;
    return (Array.isArray(rules) ? rules : []).map((rule) => {
      const copy = loader(rule);
      copy.id = newId(section === "prompt" ? "p" : "t");
      return copy;
    });
  }

  function effectiveRules(config, providerId, section) {
    if (providerId !== null && providerId !== undefined) {
      const local = config.providers?.[providerId]?.[section];
      if (Array.isArray(local)) return local;
    }
    return config.global?.[section] || [];
  }

  function isInherited(config, providerId, section) {
    if (providerId === null || providerId === undefined) return false;
    return !Array.isArray(config.providers?.[providerId]?.[section]);
  }

  function overrideSection(config, providerId, section) {
    if (!isObject(config.providers[providerId])) config.providers[providerId] = {};
    config.providers[providerId][section] = cloneRules(section, config.global[section]);
  }

  function inheritSection(config, providerId, section) {
    const scope = config.providers?.[providerId];
    if (!scope) return;
    delete scope[section];
    if (!Object.keys(scope).length) delete config.providers[providerId];
  }

  function hasOverride(config, providerId) {
    const scope = config.providers?.[providerId];
    if (!scope) return false;
    return Array.isArray(scope.prompt) || Array.isArray(scope.tools);
  }

  function validatePromptRule(rule, zh) {
    if (!rule || rule.enabled === false) return null;
    if (!PROMPT_MODES.includes(rule.mode)) return zh ? "请选择有效的提示词模式。" : "Choose a valid prompt mode.";
    const find = text(rule.find);
    const replace = text(rule.replace);
    const flags = text(rule.flags);
    if (!find) return zh ? "请填写查找内容或正则表达式。" : "Find or pattern is required.";
    if (find.length > MAX_TEXT) return zh ? "查找内容超过 100000 字符。" : "Find or pattern is too long.";
    if (replace.length > MAX_TEXT) return zh ? "替换内容超过 100000 字符。" : "Replacement is too long.";
    if (rule.mode !== "regex") return null;
    if (!/^[gimsu]*$/.test(flags)) return zh ? "仅支持 i、m、s、u 标志，g 始终启用。" : "Flags may contain only i, m, s and u (g is always on).";
    let seen = "";
    for (const flag of flags) {
      if (seen.includes(flag)) return zh ? "正则标志重复。" : "A regex flag is repeated.";
      seen += flag;
    }
    try {
      new RegExp(find, flags.includes("g") ? flags : `g${flags}`);
    } catch (error) {
      return zh ? "正则表达式无效，请检查语法。" : `Invalid regular expression: ${error.message}`;
    }
    return null;
  }

  function validateToolRule(rule, zh) {
    if (!rule || rule.enabled === false) return null;
    if (!TOOL_MODES.includes(rule.mode)) return zh ? "请选择有效的工具名模式。" : "Choose a valid tool mode.";
    const from = text(rule.from);
    const to = text(rule.to);
    if (!from) return zh ? "请填写原名称或关键词。" : "Source name or keyword is required.";
    if (from.length > MAX_TEXT) return zh ? "原名称或关键词超过 100000 字符。" : "Source name or keyword is too long.";
    if (rule.mode === "full" && !to) return zh ? "完整名称模式下必须填写替换名称。" : "Replacement name is required in full-name mode.";
    if (to.length > 64 || !/^[a-zA-Z0-9_.:-]*$/.test(to) ||
        (rule.mode === "full" && /[.:]/.test(to) && !/^[a-zA-Z_]/.test(to))) {
      return zh ? "替换名称无效。最多 64 个字符，可使用英文字母、数字、下划线和连字符。点和冒号仅限 Gemini，完整名称须以字母或下划线开头。"
        : "Invalid replacement name. Use up to 64 letters, digits, underscores or hyphens. Dots and colons require Gemini and a name starting with a letter or underscore.";
    }
    return null;
  }

  function validateRule(section, rule, zh = false) {
    return section === "prompt" ? validatePromptRule(rule, zh) : validateToolRule(rule, zh);
  }

  function validateConfig(config, serialized = JSON.stringify(toOptions(config))) {
    const errors = [];
    // Go's JSON encoder also escapes the two Unicode line separators.
    const encoded = serialized.replace(/\u2028|\u2029/g, "\\u2028");
    if (new TextEncoder().encode(encoded).length > MAX_OPTIONS) {
      errors.push({ code: "size", scope: "global", message: "Options exceed 1 MiB." });
    }
    for (const [providerId, scope] of [[null, config.global], ...Object.entries(config.providers || {})]) {
      const location = { scope: providerId ?? "global", providerId };
      for (const section of SECTIONS) {
        if (!Array.isArray(scope[section])) continue;
        if (scope[section].length > MAX_RULES) {
          errors.push({ ...location, section, code: "count", message: "Section exceeds 500 rules." });
        }
        for (const rule of scope[section]) {
          const message = validateRule(section, rule);
          if (message) errors.push({ ...location, section, ruleId: rule.id, message });
        }
      }
    }
    return errors;
  }

  root.UpstreamRedactModel = {
    MAX_RULES,
    MAX_TEXT,
    PROMPT_MODES,
    TOOL_MODES,
    SECTIONS,
    newPromptRule,
    newToolRule,
    loadConfig,
    toOptions,
    cloneRules,
    effectiveRules,
    isInherited,
    overrideSection,
    inheritSection,
    hasOverride,
    validateRule,
    validateConfig,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
