(async () => {
  "use strict";

  const M = globalThis.UpstreamRedactModel;
  const $ = (id) => document.getElementById(id);
  const mainEl = $("main");
  const scopesEl = $("scopes");
  const statusEl = $("status");
  const saveBtn = $("save");
  const revertBtn = $("revert");
  const noticeEl = $("notice");

  const theme = await magpie.ready;
  let lang = theme.lang || "en";
  let providers = [];
  let providerReadError = "";
  let optionsReadError = "";
  let config = M.loadConfig({});
  let savedCanonical = JSON.stringify(M.toOptions(config));
  let currentScope = "global";
  let saveState = "idle";
  let flash = null;
  let revision = 0;
  let lastSaveAt = 0;

  const zh = () => /^zh/i.test(lang);
  const tr = (en, cn) => (zh() ? cn : en);

  const WORDS = {
    title: ["Upstream Redact", "上游改写"],
    lede: [
      "Rewrite system prompts and tool names on requests to upstream providers.",
      "在请求发往上游提供商前改写系统提示词和工具名。",
    ],
    revert: ["Revert", "还原"],
    save: ["Save", "保存"],
    scopes: ["Scopes", "范围"],
    scopeHint: [
      "Global rules apply to every provider. Provider rules run first, then global rules.",
      "全局规则对所有提供商生效。提供商规则先执行，然后执行全局规则。",
    ],
  };

  function setWords() {
    document.querySelectorAll("[data-t]").forEach((node) => {
      const pair = WORDS[node.dataset.t];
      if (pair) node.textContent = zh() ? pair[1] : pair[0];
    });
  }

  function el(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  }

  function normalizeProviders(raw) {
    let list = raw;
    if (!Array.isArray(list) && raw && typeof raw === "object") {
      if (Array.isArray(raw.providers)) list = raw.providers;
      else if (Array.isArray(raw.data)) list = raw.data;
      else {
        list = Object.entries(raw).map(([id, value]) =>
          value && typeof value === "object" ? { id, name: value.name } : { id, name: id });
      }
    }
    if (!Array.isArray(list)) return [];

    const result = [];
    const seen = new Set();
    for (const item of list) {
      let id = "";
      let name = "";
      if (typeof item === "string") {
        id = item;
        name = item;
      } else if (item && typeof item === "object") {
        id = typeof item.id === "string" ? item.id : typeof item.provider === "string" ? item.provider : "";
        name = typeof item.name === "string" && item.name
          ? item.name
          : typeof item.label === "string" && item.label
            ? item.label
            : id;
      }
      if (!id || seen.has(id)) continue;
      seen.add(id);
      result.push({ id, name: name || id });
    }
    return result;
  }

  function currentProviderId() {
    return currentScope === "global" ? null : currentScope.slice(2);
  }

  function scopeEntries() {
    const entries = [{
      key: "global",
      providerId: null,
      name: tr("Global", "全局"),
      sub: tr("Default for all providers", "所有提供商的默认值"),
    }];
    const seen = new Set();
    for (const provider of providers) {
      if (seen.has(provider.id)) continue;
      seen.add(provider.id);
      entries.push({
        key: `p:${provider.id}`,
        providerId: provider.id,
        name: provider.name,
        sub: provider.id,
      });
    }
    for (const id of Object.keys(config.providers)) {
      if (seen.has(id)) continue;
      seen.add(id);
      entries.push({
        key: `p:${id}`,
        providerId: id,
        name: id,
        sub: tr("Saved provider", "已保存的提供商"),
        orphan: true,
      });
    }
    return entries;
  }

  function normalizeCurrentScope() {
    if (currentScope === "global") return;
    const id = currentProviderId();
    const known = providers.some((provider) => provider.id === id);
    if (!known && !Object.hasOwn(config.providers, id)) currentScope = "global";
  }

  function editableList(section) {
    const providerId = currentProviderId();
    if (providerId === null) return config.global[section];
    const local = config.providers[providerId]?.[section];
    return Array.isArray(local) ? local : null;
  }

  function editableListOrCreate(section) {
    const providerId = currentProviderId();
    if (providerId === null) return config.global[section];
    return M.ensureProviderSection(config, providerId, section);
  }

  function findRule(section, ruleId) {
    const list = editableList(section);
    return list ? list.find((rule) => rule.id === ruleId) : null;
  }

  function errorsByScope(errors) {
    const counts = new Map();
    for (const error of errors) {
      const key = error.providerId == null ? "global" : `p:${error.providerId}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return counts;
  }

  function countText(rules) {
    const total = rules.length;
    const enabled = rules.filter((rule) => rule.enabled !== false).length;
    if (!total) return tr("No rules", "暂无规则");
    if (enabled === total) {
      return zh() ? `${total} 条规则` : `${total} rule${total === 1 ? "" : "s"}`;
    }
    return tr(`${enabled} of ${total} enabled`, `已启用 ${enabled} / ${total} 条`);
  }

  function shortValue(value, max = 58) {
    const flat = String(value).replace(/\r?\n/g, "↵");
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
  }

  function ruleSummary(section, rule) {
    const empty = tr("(empty)", "（空）");
    const prefix = rule.enabled === false ? tr("(off) ", "（停用）") : "";
    if (section === "prompt") {
      const replacement = rule.replace ? shortValue(rule.replace) : empty;
      if (rule.mode === "regex") {
        const flags = String(rule.flags || "").replace(/g/g, "");
        return `${prefix}/${shortValue(rule.find)}/${flags} → ${replacement}`;
      }
      return `${prefix}${shortValue(rule.find)} → ${replacement}`;
    }
    const replacement = rule.to ? shortValue(rule.to) : empty;
    if (rule.mode === "keyword") {
      return `${prefix}${shortValue(rule.from)} → ${replacement} ${tr("inside tool names", "（工具名内）")}`;
    }
    return `${prefix}${shortValue(rule.from)} → ${replacement}`;
  }

  function renderScopes(validation) {
    const errors = errorsByScope(validation);
    const entries = scopeEntries();
    scopesEl.replaceChildren(...entries.map((entry) => {
      const button = el("button", "scope");
      button.type = "button";
      button.setAttribute("role", "tab");
      button.setAttribute("aria-selected", String(entry.key === currentScope));
      button.dataset.scope = entry.key;

      const textBox = el("span", "scope-text");
      textBox.append(el("span", "scope-name", entry.name), el("span", "scope-sub", entry.sub));
      button.append(textBox);

      const badges = el("span", "scope-badges");
      if (entry.providerId !== null && (
        M.hasProviderRules(config, entry.providerId, "prompt") ||
        M.hasProviderRules(config, entry.providerId, "tools")
      )) {
        badges.append(el("span", "badge override", tr("local", "本地")));
      }
      const errorCount = errors.get(entry.key) || 0;
      if (errorCount) badges.append(el("span", "badge error", String(errorCount)));
      if (badges.childNodes.length) button.append(badges);
      return button;
    }));
  }

  function renderNotice(errors) {
    const parts = [];
    if (errors.some((error) => error.code === "size")) {
      parts.push(tr("Options exceed Magpie's 1 MiB limit. Shorten or remove rules before saving.", "配置超过 Magpie 的 1 MiB 限制，请精简或删除规则后保存。"));
    }
    if (errors.some((error) => error.code === "count")) {
      parts.push(tr("Only the first 500 rules per section run. Remove excess rules in the marked scopes before saving.", "每组仅执行前 500 条规则，请在标记的范围内删除超出部分后保存。"));
    }
    if (providerReadError) {
      parts.push(tr(
        `Could not read the provider list: ${providerReadError}. Saved provider scopes are still shown.`,
        `无法读取提供商列表：${providerReadError}。仍会显示已保存的提供商范围。`,
      ));
    }
    if (optionsReadError) {
      parts.push(tr(
        `Could not read saved options (${optionsReadError}). Reload the page before saving.`,
        `无法读取已保存的选项（${optionsReadError}）。请重新加载页面后再保存。`,
      ));
    }
    noticeEl.hidden = parts.length === 0;
    noticeEl.textContent = parts.join(" ");
  }

  function addField(container, fieldName, labelText, options) {
    const label = el("label", options.className ? `field ${options.className}` : "field");
    label.append(el("span", "", labelText));
    const input = document.createElement(options.tag === "textarea" ? "textarea" : "input");
    if (options.tag !== "textarea") input.type = "text";
    if (options.tag === "textarea") input.rows = 1;
    input.dataset.field = fieldName;
    input.value = options.value;
    if (options.placeholder) input.placeholder = options.placeholder;
    input.spellcheck = false;
    input.autocomplete = "off";
    label.append(input);
    container.append(label);
  }

  function setRuleError(row, section, rule) {
    const message = M.validateRule(section, rule, zh()) || "";
    const errorEl = row.querySelector(".rule-error");
    if (errorEl) errorEl.textContent = message;
    row.classList.toggle("invalid", Boolean(message));
  }

  function renderRule(section, rule, index, total) {
    const row = el("div", rule.enabled === false ? "rule disabled" : "rule");
    row.dataset.ruleId = rule.id;
    row.dataset.section = section;

    const head = el("div", "rule-head");
    const enabledLabel = el("label", "check");
    const enabled = document.createElement("input");
    enabled.type = "checkbox";
    enabled.checked = rule.enabled !== false;
    enabled.dataset.action = "enabled";
    enabled.dataset.section = section;
    enabled.dataset.ruleId = rule.id;
    enabledLabel.append(enabled, document.createTextNode(tr("Enabled", "启用")));
    head.append(enabledLabel, el("span", "rule-no", `#${index + 1}`));

    const modeSelect = document.createElement("select");
    modeSelect.dataset.action = "mode";
    modeSelect.dataset.section = section;
    modeSelect.dataset.ruleId = rule.id;
    const modes = section === "prompt"
      ? [["substring", tr("Substring", "子串")], ["regex", tr("Regex", "正则")]]
      : [["full", tr("Full name", "完整名称")], ["keyword", tr("Keyword", "关键词")]];
    for (const [value, label] of modes) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      option.selected = rule.mode === value;
      modeSelect.append(option);
    }
    head.append(modeSelect);

    const actions = el("span", "rule-actions");
    const up = el("button", "icon-btn", "↑");
    up.type = "button";
    up.dataset.action = "move";
    up.dataset.direction = "up";
    up.dataset.ruleId = rule.id;
    up.disabled = index === 0;
    up.title = tr("Move up", "上移");
    up.setAttribute("aria-label", up.title);
    const down = el("button", "icon-btn", "↓");
    down.type = "button";
    down.dataset.action = "move";
    down.dataset.direction = "down";
    down.dataset.ruleId = rule.id;
    down.disabled = index === total - 1;
    down.title = tr("Move down", "下移");
    down.setAttribute("aria-label", down.title);
    const remove = el("button", "icon-btn danger", tr("Remove", "删除"));
    remove.type = "button";
    remove.dataset.action = "remove";
    remove.dataset.ruleId = rule.id;
    actions.append(up, down, remove);
    head.append(actions);
    row.append(head);

    const fields = el("div", "fields");
    if (section === "prompt") {
      addField(fields, "find", tr("Find / pattern", "查找内容 / 模式"), {
        tag: "textarea",
        value: rule.find,
        placeholder: rule.mode === "regex" ? "e.g. You are ([^.]+)\\." : "",
      });
      addField(fields, "replace", tr("Replacement", "替换为"), {
        tag: "textarea",
        value: rule.replace,
        placeholder: rule.mode === "regex" ? "e.g. You are $1." : "",
      });
      if (rule.mode === "regex") {
        addField(fields, "flags", tr("Flags", "标志"), {
          className: "flags-field",
          tag: "input",
          value: rule.flags,
          placeholder: "i m s u",
        });
      }
    } else {
      addField(fields, "from", tr("Source name or keyword", "原名称 / 关键词"), {
        tag: "input",
        value: rule.from,
        placeholder: rule.mode === "full" ? "e.g. read_file" : "e.g. mcp_",
      });
      addField(fields, "to", tr("Replacement name", "替换名称"), {
        tag: "input",
        value: rule.to,
        placeholder: rule.mode === "keyword" ? tr("empty removes it", "留空则移除") : "e.g. read",
      });
    }
    row.append(fields);
    row.append(el("div", "rule-error"));
    setRuleError(row, section, rule);
    return row;
  }

  function renderGlobalAfter(section, globalRules) {
    const box = el("div", "inherited-box");
    if (!globalRules.length) {
      box.append(el("p", "inherited-title", tr(
        "Global has no rules for this section, so only the provider rules above run.",
        "全局在该部分没有规则，因此只执行上面的提供商规则。",
      )));
      return box;
    }
    const titleRow = el("div", "inherit-row");
    titleRow.append(
      el("p", "inherited-title", `${tr("Then global rules", "随后执行全局规则")} · ${countText(globalRules)}`),
    );
    const editGlobal = el("button", "link-btn", tr("Edit global rules", "编辑全局规则"));
    editGlobal.type = "button";
    editGlobal.dataset.action = "edit-global";
    titleRow.append(editGlobal);
    box.append(titleRow);
    const list = el("ul", "preview-list");
    const limit = 6;
    for (const rule of globalRules.slice(0, limit)) {
      list.append(el("li", "", ruleSummary(section, rule)));
    }
    if (globalRules.length > limit) {
      list.append(el("li", "", tr(`…and ${globalRules.length - limit} more`, `…以及另外 ${globalRules.length - limit} 条`)));
    }
    box.append(list);
    return box;
  }

  function renderSection(providerId, section) {
    const isPrompt = section === "prompt";
    const globalRules = config.global[section];
    const localRules = providerId === null ? globalRules : M.providerRules(config, providerId, section);
    const effectiveRules = M.effectiveRules(config, providerId, section);

    const card = el("section", "card");
    const head = el("div", "card-head");
    const headText = el("div");
    headText.append(
      el("h3", "", isPrompt ? tr("System prompt", "系统提示词") : tr("Tool names", "工具名称")),
      el("p", "", isPrompt
        ? tr(
          "Rewrite system-level instructions sent upstream. User, assistant and tool content stays intact.",
          "改写发往上游的系统级指令。用户、助手和工具内容保持不变。",
        )
        : tr(
          "Rename tools on the way upstream and restore the original names in replies. The first matching rule wins, and provider rules are checked before global rules.",
          "在发往上游时重命名工具，并在回复中还原原名称。每个工具只应用第一条匹配的规则，提供商规则先于全局规则检查。",
        )),
    );
    head.append(headText, el("span", "count", countText(providerId === null ? localRules : effectiveRules)));
    card.append(head);

    if (providerId !== null) {
      card.append(el("p", "field-hint", tr(
        "Provider rules run first. Global rules for this section run afterward and still apply.",
        "提供商规则先执行，随后仍会执行该部分的全局规则。",
      )));
    }

    const hint = el("p", "field-hint", isPrompt
      ? tr(
        "Every occurrence is replaced. Regex is always global; use $1 or $<name> in the replacement. Supported flags: i, m, s, u.",
        "会替换所有匹配项。正则始终全局匹配；替换内容可使用 $1 或 $<name>。支持的标志：i、m、s、u。",
      )
      : tr(
        "Full name matches the whole tool name. Keyword replaces every occurrence inside the name; an empty replacement strips it.",
        "完整名称匹配整个工具名。关键词模式会替换工具名中的所有该关键词；替换为空会将其移除。",
      ));
    card.append(hint);
    if (!isPrompt) card.append(el("p", "field-hint", tr(
      "Final names must fit the protocol and stay within 64 characters. A conflict or invalid alias skips renaming for the entire request.",
      "最终名称须符合协议要求且不超过 64 个字符。若出现冲突或无效别名，本次请求会跳过所有工具改名。",
    )));

    const list = el("div", "rules");
    if (!localRules.length) {
      const emptyText = providerId === null
        ? tr("No rules yet. Add one to start changing requests.", "暂无规则。添加一条规则后即可开始改写请求。")
        : globalRules.length
          ? isPrompt
            ? tr("No provider prompt rules. Only the global prompt rules below run.", "没有提供商提示词规则，仅执行下方的全局提示词规则。")
            : tr("No provider tool rules. Only the global tool rules below run.", "没有提供商工具规则，仅执行下方的全局工具规则。")
          : isPrompt
            ? tr("No prompt rules here or in global, so prompt rewriting does nothing for this provider.", "此处和全局都没有提示词规则，因此该提供商不会改写提示词。")
            : tr("No tool rules here or in global, so tool renaming does nothing for this provider.", "此处和全局都没有工具规则，因此该提供商不会重命名工具。");
      list.append(el("div", "empty-box", emptyText));
    } else {
      localRules.forEach((rule, index) => list.append(renderRule(section, rule, index, localRules.length)));
    }
    card.append(list);

    const foot = el("div", "card-foot");
    const add = el("button", "add-btn", isPrompt
      ? (providerId === null ? tr("+ Add prompt rule", "+ 添加提示词规则") : tr("+ Add provider prompt rule", "+ 添加提供商提示词规则"))
      : (providerId === null ? tr("+ Add tool rule", "+ 添加工具规则") : tr("+ Add provider tool rule", "+ 添加提供商工具规则")));
    add.type = "button";
    add.dataset.action = "add";
    add.dataset.section = section;
    add.disabled = localRules.length >= M.MAX_RULES;
    foot.append(add);
    if (add.disabled) foot.append(el("span", "field-hint", tr("Limit of 500 rules reached", "已达到 500 条规则上限")));
    card.append(foot);

    if (providerId !== null) card.append(renderGlobalAfter(section, globalRules));
    return card;
  }

  function renderMain() {
    const providerId = currentProviderId();
    mainEl.replaceChildren();

    const head = el("div", "scope-head");
    if (providerId === null) {
      head.append(
        el("h2", "", tr("Global", "全局")),
        el("p", "", tr(
          "Applied to every provider after that provider's own rules for the same section.",
          "对每个提供商生效，并在该提供商同一部分的规则之后执行。",
        )),
      );
    } else {
      const entry = scopeEntries().find((item) => item.key === currentScope);
      head.append(
        el("h2", "", entry ? entry.name : providerId),
        el("p", "", tr(
          `Provider rules run first, then global rules, when ${providerId} is the upstream provider selected for a request.`,
          `当请求最终选择的上游提供商为 ${providerId} 时，先执行提供商规则，再执行全局规则。`,
        )),
      );
    }
    mainEl.append(head, renderSection(providerId, "prompt"), renderSection(providerId, "tools"));
  }

  function refreshActions() {
    const serialized = JSON.stringify(M.toOptions(config));
    const dirty = serialized !== savedCanonical;
    const errors = M.validateConfig(config, serialized);
    const saving = saveState === "saving";

    saveBtn.disabled = saving || !dirty || errors.length > 0 || Boolean(optionsReadError);
    revertBtn.disabled = saving || !dirty;

    let text = "";
    let className = "status";
    if (saving) {
      text = tr("Saving…", "正在保存…");
    } else if (flash?.error) {
      text = zh() ? flash.zh : flash.en;
      className += " error";
    } else if (errors.length) {
      text = tr(
        `${errors.length} validation error${errors.length === 1 ? "" : "s"}`,
        `${errors.length} 个校验错误`,
      );
      className += " error";
    } else if (dirty) {
      text = tr("Unsaved changes", "有未保存的更改");
    } else if (flash) {
      text = zh() ? flash.zh : flash.en;
      if (flash.ok) className += " ok";
    }
    statusEl.textContent = text;
    statusEl.className = className;
    renderNotice(errors);
    renderScopes(errors);
  }

  function renderAll() {
    normalizeCurrentScope();
    setWords();
    renderMain();
    refreshActions();
  }

  function changed() {
    revision += 1;
    flash = null;
  }

  function focusRule(section, ruleId) {
    for (const row of mainEl.querySelectorAll(".rule")) {
      if (row.dataset.section !== section || row.dataset.ruleId !== ruleId) continue;
      const field = row.querySelector("textarea, input[type=text]");
      if (field) field.focus();
      return;
    }
  }

  // -------------------------------------------------------------------------
  // Events

  scopesEl.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-scope]");
    if (!button) return;
    currentScope = button.dataset.scope;
    renderAll();
  });

  mainEl.addEventListener("input", (event) => {
    const field = event.target.closest("[data-field]");
    if (!field) return;
    const row = field.closest(".rule");
    if (!row) return;
    const section = row.dataset.section;
    const rule = findRule(section, row.dataset.ruleId);
    if (!rule) return;
    rule[field.dataset.field] = field.value;
    changed();
    setRuleError(row, section, rule);
    refreshActions();
  });

  mainEl.addEventListener("change", (event) => {
    const target = event.target;
    if (!target || !target.dataset) return;
    const action = target.dataset.action;
    if (action === "enabled" || action === "mode") {
      const section = target.dataset.section;
      const rule = findRule(section, target.dataset.ruleId);
      if (!rule) return;
      if (action === "enabled") rule.enabled = target.checked;
      else rule.mode = target.value;
      changed();
      renderAll();
    }
  });

  mainEl.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-action]");
    if (!button) return;
    const action = button.dataset.action;

    if (action === "edit-global") {
      currentScope = "global";
      renderAll();
      return;
    }

    if (action === "add") {
      const section = button.dataset.section;
      const list = editableListOrCreate(section);
      if (!list || list.length >= M.MAX_RULES) return;
      const rule = section === "prompt" ? M.newPromptRule() : M.newToolRule();
      list.push(rule);
      changed();
      renderAll();
      focusRule(section, rule.id);
      return;
    }

    const row = button.closest(".rule");
    if (!row) return;
    const section = row.dataset.section;
    const list = editableList(section);
    if (!list) return;
    const index = list.findIndex((rule) => rule.id === row.dataset.ruleId);
    if (index < 0) return;

    if (action === "remove") {
      list.splice(index, 1);
    } else if (action === "move") {
      const target = button.dataset.direction === "up" ? index - 1 : index + 1;
      if (target < 0 || target >= list.length) return;
      [list[index], list[target]] = [list[target], list[index]];
    } else {
      return;
    }
    changed();
    renderAll();
  });

  async function save() {
    if (saveState === "saving" || optionsReadError) return;
    if (M.validateConfig(config).length) return;

    saveState = "saving";
    flash = null;
    const revisionAtSave = revision;
    const payload = M.toOptions(config);
    refreshActions();

    try {
      const wait = Math.max(0, 1100 - (Date.now() - lastSaveAt));
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      lastSaveAt = Date.now();

      const returned = await magpie.options.set(payload);
      const saved = returned && typeof returned === "object" ? returned : payload;
      const loadedSaved = M.loadConfig(saved);
      savedCanonical = JSON.stringify(M.toOptions(loadedSaved));
      if (revision === revisionAtSave) config = M.loadConfig(JSON.parse(savedCanonical));
      flash = {
        en: "Saved. Applies to new requests.",
        zh: "已保存，将应用于新请求。",
        ok: true,
      };
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      flash = {
        en: `Save failed: ${message}`,
        zh: `保存失败：${message}`,
        error: true,
      };
    } finally {
      saveState = "idle";
      renderAll();
    }
  }

  saveBtn.addEventListener("click", save);
  revertBtn.addEventListener("click", () => {
    config = M.loadConfig(JSON.parse(savedCanonical));
    changed();
    renderAll();
  });

  magpie.onTheme((next) => {
    if (next && next.lang) lang = next.lang;
    renderAll();
  });

  // -------------------------------------------------------------------------
  // Initial load

  try {
    providers = normalizeProviders(await magpie.read("providers:list"));
  } catch (error) {
    providerReadError = error && error.message ? error.message : String(error);
  }

  try {
    const raw = await magpie.options.get();
    const loaded = M.loadConfig(raw);
    savedCanonical = JSON.stringify(M.toOptions(loaded));
    config = M.loadConfig(JSON.parse(savedCanonical));
  } catch (error) {
    optionsReadError = error && error.message ? error.message : String(error);
    config = M.loadConfig({});
    savedCanonical = JSON.stringify(M.toOptions(config));
  }

  renderAll();
})();
