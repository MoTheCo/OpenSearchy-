const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

class Element {
  constructor() {
    this.value = "";
    this.selectionStart = 0;
    this.hidden = true;
    this.children = [];
    this.attributes = {};
    this.handlers = {};
  }
  addEventListener(type, handler) { this.handlers[type] = handler; }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; }
  replaceChildren(...children) { this.children = children; }
  append(child) { this.children.push(child); }
  focus() { global.document.activeElement = this; }
  setSelectionRange(start) { this.selectionStart = start; }
  input(value) {
    this.value = value;
    this.selectionStart = value.length;
    this.handlers.input();
  }
  key(key) {
    let prevented = false;
    this.handlers.keydown({ key, preventDefault() { prevented = true; } });
    return prevented;
  }
}

async function setup(suggestions = null, messages) {
  global.document = { createElement: () => new Element(), activeElement: null };
  const source = fs.readFileSync("src/search-providers.js").toString("base64");
  const { initSearchProviders } = await import(`data:text/javascript;base64,${source}`);
  const input = new Element();
  const list = new Element();
  const controller = initSearchProviders(input, list, undefined, suggestions, messages);
  return { input, list, controller };
}

test("localized provider labels and suggestion labels preserve selection and full-width state", async () => {
  const messages = { providers: "Search providers", suggestions: "Search suggestions", all: "All providers", news: "News", images: "Images" };
  const submitted = [];
  const { input, list } = await setup({
    get: async () => ["cat pictures"],
    status() {},
    onSelect: () => submitted.push(input.value),
  }, messages);
  input.input("@ima");
  assert.equal(list.attributes["aria-label"], "Search providers");
  assert.equal(list.attributes["data-kind"], "providers");
  assert.equal(list.children[0].textContent, "@images · Images");
  list.children[0].handlers.click();
  assert.deepEqual(submitted, []);
  input.input("@images cat");
  await new Promise((resolve) => setTimeout(resolve, 650));
  assert.equal(list.attributes["aria-label"], "Search suggestions");
  assert.equal(list.attributes["data-kind"], "suggestions");
  assert.equal(list.children[0].textContent, "cat pictures");
  list.children[0].handlers.click();
  assert.equal(input.value, "@images cat pictures");
  assert.deepEqual(submitted, ["@images cat pictures"]);
});

test("query suggestions preserve the provider and support keyboard selection without intercepting plain Enter", async () => {
  const requests = [];
  const submitted = [];
  const { input, list } = await setup({
    get: async (query, provider) => {
      requests.push({ query, provider });
      return ["kaffee maschine", "kaffee bohnen"];
    },
    status() {},
    onSelect: () => submitted.push(input.value),
  });
  input.input("@yt kaffee");
  await new Promise((resolve) => setTimeout(resolve, 650));
  assert.deepEqual(requests, [{ query: "kaffee", provider: "youtube" }]);
  assert.equal(list.attributes["aria-label"], "Suchvorschläge");
  assert.equal(input.key("Enter"), false);
  assert.equal(input.key("ArrowDown"), true);
  assert.equal(input.key("Enter"), true);
  assert.equal(input.value, "@yt kaffee maschine");
  assert.deepEqual(submitted, ["@yt kaffee maschine"]);
  assert.equal(list.hidden, true);
});

test("provider menu and blur cancel stale autocomplete responses", async () => {
  let resolveRequest;
  const messages = [];
  const { input, list } = await setup({
    get: () => new Promise((resolve) => { resolveRequest = resolve; }),
    status: (message) => messages.push(message),
  });
  input.input("Kaffee");
  await new Promise((resolve) => setTimeout(resolve, 650));
  input.input("Kaffee @");
  resolveRequest(["Alter Vorschlag"]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(list.attributes["aria-label"], "Suchanbieter");
  assert.ok(list.children.some((item) => item.textContent.startsWith("@google")));
  input.handlers.blur();
  assert.equal(list.hidden, true);
  assert.equal(messages.at(-1), "");
});

test("suggestions filter by prefix and keyboard selection keeps the query", async () => {
  const { input, list } = await setup();
  input.input("bäckerei @am");
  assert.deepEqual(list.children.map((item) => item.textContent), ["@amazon · Amazon"]);
  assert.equal(input.attributes["aria-expanded"], "true");
  assert.equal(input.key("Enter"), true);
  assert.equal(input.value, "@amazon bäckerei");
  assert.equal(list.hidden, true);
  input.input("brot");
  assert.equal(input.value, "@amazon brot");
});

test("switching and clearing providers preserves the search text", async () => {
  const { input, list, controller } = await setup();
  controller.sync("@google pizza");
  input.input("@google pizza @");
  assert.equal(list.children[0].textContent, "Alle Anbieter");
  const amazon = list.children.find((item) => item.textContent.startsWith("@amazon"));
  amazon.handlers.click();
  assert.equal(input.value, "@amazon pizza");
  input.input("@amazon pizza @");
  list.children[0].handlers.click();
  assert.equal(input.value, "pizza");
  input.input("brot");
  assert.equal(input.value, "brot");
});

test("manual aliases, history synchronization and keyboard dismissal work", async () => {
  const { input, list, controller } = await setup();
  controller.sync("@yt videos");
  input.input("music");
  assert.equal(input.value, "@youtube music");
  input.input("@bil");
  assert.equal(list.children[0].textContent, "@images · Bilder");
  assert.equal(input.key("Escape"), true);
  assert.equal(list.hidden, true);
  assert.equal(controller.normalize("@unknown foo"), "@youtube @unknown foo");
  controller.sync("normal");
  assert.equal(controller.normalize("normal"), "normal");
});

test("DuckDuckGo is selectable and its aliases normalize", async () => {
  const { input, list, controller } = await setup();
  input.input("Kaffee @ddg");
  assert.equal(list.children[0].textContent, "@duckduckgo · DuckDuckGo");
  list.children[0].handlers.click();
  assert.equal(input.value, "@duckduckgo Kaffee");
  controller.sync("@duckduckg Kaffee");
  input.input("Brot");
  assert.equal(input.value, "@duckduckgo Brot");
});

test("chat selection keeps the draft and invokes the view switch callback", async () => {
  const { input, list } = await setup();
  const source = fs.readFileSync("src/search-providers.js").toString("base64");
  const { initSearchProviders } = await import(`data:text/javascript;base64,${source}`);
  const selections = [];
  initSearchProviders(input, list, (provider, text) => selections.push({ id: provider?.id, text }));
  input.input("@google Hallo @ch");
  assert.equal(list.children[0].textContent, "@chat · Chat");
  assert.equal(input.key("Enter"), true);
  assert.deepEqual(selections, [{ id: "chat", text: "Hallo" }]);
  assert.equal(input.value, "@chat Hallo");
});

test("chat can switch to a search provider even while models are still loading", () => {
  const elements = new Map();
  const getElement = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const events = [];
  const input = getElement("chat-input");
  input.value = "Brot @google";
  input.selectionStart = input.value.length;
  const context = vm.createContext({
    document: { getElementById: getElement, activeElement: input, body: new Element() },
    window: { dispatchEvent: (event) => events.push(event) },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    el: (_tag, className, text) => {
      const item = new Element();
      item.className = className;
      item.textContent = text;
      return item;
    },
    isUnlocked: () => true,
    vaultData: () => ({ providers: [{ id: "openai", apiKey: "test" }], agents: [] }),
    loadModels: () => new Promise(() => {}),
    searchProviders: [{ id: "chat", label: "Chat" }, { id: "google", label: "Google" }],
  });
  const source = fs.readFileSync("src/chat.js", "utf8")
    .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
  vm.runInContext(source, context);
  vm.runInContext('renderMentionMenu("google")', context);
  const menu = getElement("chat-input-wrap").children[0];
  assert.equal(menu.hidden, false);
  const option = menu.children[1].children[1];
  assert.equal(option.textContent, "@google · Google");
  option.handlers.mousedown({ preventDefault() {} });
  assert.equal(events[0].type, "search-provider-selected");
  assert.equal(events[0].detail.provider, "google");
  assert.equal(events[0].detail.text, "Brot");
  assert.equal(input.value, "Brot");
});
