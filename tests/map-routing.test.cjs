const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.handlers = {};
    this.textContent = "";
    this.value = "";
  }
  append(...nodes) {
    this.children.push(...nodes);
    if (this.tag === "select" && !this.value && nodes[0]?.tag === "option") this.value = nodes[0].value;
  }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(name, value) { this[name] = value; }
  addEventListener(name, handler) { this.handlers[name] = handler; }
}

function setup() {
  const context = vm.createContext({
    URL, URLSearchParams, console,
    document: { createElement: (tag) => new Element(tag) },
    navigator: { clipboard: { writeText: async (value) => { context.copied = value; } } },
    L: { DomEvent: { disableClickPropagation() {}, disableScrollPropagation() {} } },
    requireVault: async () => true,
    vaultData: () => ({ searchSettings: { serpApiKey: "secret" } }),
    searchDirections: async () => ({ directions: [] }),
  });
  const dom = fs.readFileSync("src/dom.js", "utf8").replace(/^export /gm, "");
  const routing = fs.readFileSync("src/map-routing.js", "utf8")
    .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
  vm.runInContext(dom + "\n" + routing, context);
  const popup = vm.runInContext('createRoutePopup({lat: 52.5, lon: 13.4, display_name: "Zieladresse"})', context);
  const form = popup.children[1];
  const origin = form.children[0].children[0];
  const modes = form.children[1];
  const mode = { set value(v) { modes.children.find((b) => b["aria-label"] === ({ driving: "Auto", transit: "Öffentliche Verkehrsmittel", walking: "Zu Fuß" })[v]).handlers.click(); } };
  return { context, popup, form, origin, mode, submit: form.children[2], status: form.children[4], result: form.children[5] };
}

const submit = (form) => form.handlers.submit({ preventDefault() {} });

test("transit route displays each stop and alighting station and shares the selected mode", async () => {
  const ui = setup();
  let request;
  ui.context.searchDirections = async (args) => {
    request = args;
    return { directions: [{
      formatted_duration: "20 Min.", trips: [{
        travel_mode: "Transit", title: "Bus 42",
        start_stop: { name: "Start", time: "12:00" },
        stops: [{ name: "Mitte", time: "12:05" }, { name: "Park" }],
        end_stop: { name: "Ziel", time: "12:20" },
      }],
    }] };
  };
  ui.origin.value = "Startstraße 1 & 2";
  ui.mode.value = "transit";
  await submit(ui.form);
  assert.equal(request.origin, ui.origin.value);
  assert.equal(request.mode, "transit");
  assert.equal(request.lat, 52.5);
  const trip = ui.result.children[0].children[1];
  assert.equal(trip.children[1].textContent, "Einstieg: Start · 12:00");
  assert.deepEqual(trip.children[2].children.map((node) => node.textContent), ["Mitte · 12:05", "Park"]);
  assert.equal(trip.children[3].textContent, "Ausstieg: Ziel · 12:20");
  const link = new URL(ui.result.children[1].href);
  assert.equal(link.searchParams.get("origin"), ui.origin.value);
  assert.equal(link.searchParams.get("destination"), "52.5,13.4");
  assert.equal(link.searchParams.get("travelmode"), "transit");
  assert.equal(link.searchParams.has("api_key"), false);
  await ui.result.children[2].handlers.click();
  assert.equal(ui.context.copied, link.href);
});

test("driving and walking routes show directions; missing stops and failures are explicit", async () => {
  const ui = setup();
  ui.origin.value = "Berlin";
  for (const mode of ["driving", "walking"]) {
    ui.mode.value = mode;
    ui.context.searchDirections = async (args) => {
      assert.equal(args.mode, mode);
      return { directions: [{ trips: [{ title: "Weg", details: [{ title: "Links abbiegen" }] }] }] };
    };
    await submit(ui.form);
    assert.equal(ui.result.children[0].children[1].children[1].children[0].textContent, "Links abbiegen");
    assert.equal(new URL(ui.result.children[1].href).searchParams.get("travelmode"), mode);
  }
  ui.mode.value = "transit";
  ui.context.searchDirections = async () => ({ directions: [{ trips: [{ travel_mode: "Transit", end_stop: { name: "Bahnhof" } }] }] });
  await submit(ui.form);
  const trip = ui.result.children[0].children[1];
  assert.equal(trip.children[2].textContent, "Zwischenstopps nicht verfügbar.");
  assert.equal(trip.children[3].textContent, "Ausstieg: Bahnhof");
  ui.context.searchDirections = async () => { throw new Error("nicht erreichbar"); };
  await submit(ui.form);
  assert.match(ui.status.textContent, /nicht erreichbar/);
  assert.equal(ui.submit.disabled, false);
  assert.equal(ui.result.children.length, 0);
  ui.context.searchDirections = async () => ({ directions: [] });
  await submit(ui.form);
  assert.equal(ui.status.textContent, "Keine Route gefunden.");
});

test("changing input discards a pending response and its share link", async () => {
  const ui = setup();
  let finish;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  ui.context.searchDirections = () => new Promise((resolve) => { finish = resolve; markStarted(); });
  ui.origin.value = "Berlin";
  const pending = submit(ui.form);
  await started;
  ui.origin.value = "Hamburg";
  ui.origin.handlers.input();
  finish({ directions: [{ trips: [] }] });
  await pending;
  assert.equal(ui.result.children.length, 0);
  assert.equal(ui.status.textContent, "");
  assert.equal(ui.submit.disabled, false);
});

test("directions use a local POST with the API key only in the authorization header", async () => {
  let request;
  const context = vm.createContext({
    URL, URLSearchParams, console, Intl, navigator: { languages: ["de-DE"] },
    fetch: async (url, options) => {
      request = { url, options };
      return { ok: true, json: async () => ({ directions: [] }) };
    },
  });
  vm.runInContext(fs.readFileSync("src/rag.js", "utf8").replace(/^export /gm, ""), context);
  await vm.runInContext('searchDirections({apiKey:"key", origin:"Berlin", lat:52, lon:13, mode:"walking"})', context);
  assert.equal(request.url, "/api/maps/directions");
  assert.equal(request.options.method, "POST");
  assert.equal(request.options.headers.Authorization, "Bearer key");
  assert.equal(JSON.parse(request.options.body).mode, "walking");
  assert.equal(request.options.body.includes("key"), false);
});
