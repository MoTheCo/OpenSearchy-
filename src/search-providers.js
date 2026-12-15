export const providers = [
  { id: "chat", label: "Chat" },
  { id: "google", label: "Google" },
  { id: "youtube", label: "YouTube", aliases: ["yt"] },
  { id: "amazon", label: "Amazon" },
  { id: "ebay", label: "eBay" },
  { id: "bing", label: "Bing" },
  { id: "duckduckgo", label: "DuckDuckGo", aliases: ["ddg", "duckduckg"] },
  { id: "yahoo", label: "Yahoo" },
  { id: "walmart", label: "Walmart" },
  { id: "news", label: "News" },
  { id: "maps", label: "Maps" },
  { id: "images", label: "Bilder", aliases: ["bilder"] },
];

function providerPrefix(value) {
  const match = value.match(/^@([a-z]+)(?:\s+|$)/i);
  if (!match) return null;
  const name = match[1].toLowerCase();
  const provider = providers.find((item) => item.id === name || item.aliases?.includes(name));
  return provider ? { provider, length: match[0].length } : null;
}

export function initSearchProviders(input, list, onSelect = () => {}, suggestions = null, messages = {
  providers: "Suchanbieter", suggestions: "Suchvorschläge", all: "Alle Anbieter", news: "News", images: "Bilder",
}) {
  let selected = null;
  let options = [];
  let active = -1;
  let mention = null;
  let generation = 0;
  let timer = null;
  let pending = null;

  function close() {
    generation++;
    clearTimeout(timer);
    pending?.abort();
    pending = null;
    list.hidden = true;
    list.replaceChildren();
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    suggestions?.status("");
    options = [];
    active = -1;
    mention = null;
  }

  function select(index) {
    const option = options[index];
    if (!option) return;
    if (option.query !== undefined) {
      const prefix = providerPrefix(input.value);
      input.value = (prefix ? input.value.slice(0, prefix.length) : "") + option.query;
      close();
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      suggestions?.onSelect?.();
      return;
    }
    if (!mention) return;
    let remaining = input.value.slice(0, mention.start) + input.value.slice(mention.end);
    const prefix = providerPrefix(remaining);
    if (prefix) remaining = remaining.slice(prefix.length);
    remaining = remaining.trim();
    selected = option.provider;
    input.value = selected ? `@${selected.id} ${remaining}` : remaining;
    close();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    onSelect(selected, remaining);
    if (selected?.id !== "chat") update();
  }

  function render() {
    list.replaceChildren();
    options.forEach((option, index) => {
      const item = document.createElement("li");
      item.id = `search-provider-option-${index}`;
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(index === active));
      const label = option.provider && (messages[option.provider.id] ?? option.provider.label);
      item.textContent = option.query !== undefined
        ? option.query
        : option.provider ? `@${option.provider.id} · ${label}` : messages.all;
      item.addEventListener("mousedown", (event) => event.preventDefault());
      item.addEventListener("click", () => select(index));
      list.append(item);
    });
    list.hidden = false;
    input.setAttribute("aria-expanded", "true");
    if (active >= 0) input.setAttribute("aria-activedescendant", `search-provider-option-${active}`);
    else input.removeAttribute("aria-activedescendant");
  }

  function scheduleSuggestions() {
    if (!suggestions || selected?.id === "chat") return;
    const prefix = providerPrefix(input.value);
    if (!prefix && input.value.trimStart().startsWith("@")) return;
    const query = input.value.slice(prefix?.length ?? 0).trim();
    if (query.length < 2 || input.value.length > 200) return;
    const request = generation;
    const prefixLength = prefix?.length ?? 0;
    timer = setTimeout(async () => {
      const controller = new AbortController();
      pending = controller;
      try {
        const values = await suggestions.get(query, prefix?.provider.id ?? "", controller.signal);
        if (request !== generation) return;
        options = values.filter((value) => value.length + prefixLength <= 200).map((query) => ({ query }));
        if (!options.length) return;
        active = -1;
        list.setAttribute("aria-label", messages.suggestions);
        list.setAttribute("data-kind", "suggestions");
        render();
      } catch (error) {
        if (request === generation && error.name !== "AbortError") {
          suggestions.status(`${messages.suggestions}: ${error.message}`);
        }
      } finally {
        if (request === generation) pending = null;
      }
    }, 600);
  }

  function update() {
    const caret = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, caret);
    const match = before.match(/(?:^|\s)@([a-z]*)$/i);
    if (match) {
      const start = caret - match[1].length - 1;
      const tail = input.value.slice(caret).match(/^[a-z]*/i)[0];
      mention = { start, end: caret + tail.length };
      const term = match[1].toLowerCase();
      options = providers
        .filter((provider) => provider.id.startsWith(term)
          || provider.label.toLowerCase().startsWith(term)
          || messages[provider.id]?.toLowerCase().startsWith(term)
          || provider.aliases?.some((alias) => alias.startsWith(term)))
        .map((provider) => ({ provider }));
      if (selected && !term) options.unshift({ provider: null });
      if (options.length) {
        active = 0;
        generation++;
        clearTimeout(timer);
        pending?.abort();
        pending = null;
        suggestions?.status("");
        list.setAttribute("aria-label", messages.providers);
        list.setAttribute("data-kind", "providers");
        render();
      } else {
        close();
      }
      return;
    }

    close();
    const prefix = providerPrefix(input.value);
    if (prefix) {
      selected = prefix.provider;
    } else if (selected && !input.value.trimStart().startsWith("@")) {
      const prefixText = `@${selected.id} `;
      input.value = prefixText + input.value;
      input.setSelectionRange(caret + prefixText.length, caret + prefixText.length);
    }
    scheduleSuggestions();
  }

  input.addEventListener("input", update);
  input.addEventListener("click", update);
  input.addEventListener("focus", update);
  input.addEventListener("keydown", (event) => {
    if (list.hidden) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      active = active < 0
        ? (event.key === "ArrowDown" ? 0 : options.length - 1)
        : (active + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
      render();
    } else if (event.key === "Enter" && active >= 0) {
      event.preventDefault();
      select(active);
    } else if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  });
  input.addEventListener("blur", close);

  return {
    sync(value) {
      selected = providerPrefix(value)?.provider ?? null;
      close();
    },
    normalize(value) {
      if (!selected || providerPrefix(value)) return value;
      return `@${selected.id} ${value}`.trim();
    },
    close,
  };
}
