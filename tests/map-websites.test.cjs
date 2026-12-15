const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

class Element {
  constructor(text = "") {
    this.textContent = text;
    this.value = "";
    this.children = [];
    this.handlers = {};
    this.selectors = new Map();
    this.attributes = {};
    this.classList = { add: (name) => { this.className = name; } };
  }
  append(...children) { this.children.push(...children); }
  insertBefore(child, reference) {
    const index = this.children.indexOf(reference);
    const inserted = child.isFragment ? child.children : [child];
    this.children.splice(index < 0 ? this.children.length : index, 0, ...inserted);
    if (reference?.bounds) {
      reference.bounds = {
        top: reference.bounds.top + inserted.length * 140,
        bottom: reference.bounds.bottom + inserted.length * 140,
      };
    }
  }
  replaceChildren(...children) { this.children = children; }
  querySelector(selector) {
    if (!this.selectors.has(selector)) this.selectors.set(selector, new Element());
    return this.selectors.get(selector);
  }
  addEventListener(name, handler) { this.handlers[name] = handler; }
  setAttribute(name, value) { this.attributes[name] = value; this[name] = value; }
  getBoundingClientRect() { return this.bounds ?? { top: 2000, bottom: 2050 }; }
  remove() { this.removed = true; }
}

function appContext(languages = ["de-DE"]) {
  const form = new Element();
  const cache = new Map();
  const elements = new Map();
  const urls = [];
  const observers = [];
  const windowListeners = {};
  const testWindow = {
    innerHeight: 800,
    addEventListener: (name, handler) => { windowListeners[name] = handler; },
  };
  class TestIntersectionObserver {
    constructor(callback) {
      this.callback = callback;
      observers.push(this);
    }
    observe(target) { this.target = target; }
    unobserve(target) { if (this.target === target) this.target = null; }
    async trigger(entries) {
      if (entries.some((entry) => entry.isIntersecting) && this.target) {
        this.target.bounds = { top: 0, bottom: 50 };
      }
      return this.callback(entries);
    }
  }
  let suggestionOptions;
  const context = vm.createContext({
    URL, URLSearchParams, console,
    window: testWindow,
    navigator: { languages },
    history: { pushState: (_state, _title, url) => urls.push(url) },
    location: { href: "" },
    document: {
      querySelector: () => form,
      getElementById: (id) => {
        if (!elements.has(id)) elements.set(id, new Element());
        return elements.get(id);
      },
      createElement: () => new Element(),
      createDocumentFragment: () => Object.assign(new Element(), { isFragment: true }),
    },
    IntersectionObserver: TestIntersectionObserver,
    detectSearchRegion: () => ({ country: "DE", lang: "de" }),
    initSearchProviders: (_input, _list, _onSelect, suggestions) => {
      suggestionOptions = suggestions;
      return { sync() {}, normalize: (value) => value };
    },
    requireVault: async () => true,
    vaultData: () => ({ searchSettings: { serpApiKey: "test-key" } }),
    searchSerpApi: async () => ({ place_results: { website: "https://bakery.example/" } }),
    testCache: cache,
    testForm: form,
    testElements: elements,
    testUrls: urls,
    testObservers: observers,
    testWindow,
    testWindowListeners: windowListeners,
  });
  vm.runInContext(fs.readFileSync("src/search-i18n.js", "utf8").replace(/^export /gm, ""), context);
  const source = fs.readFileSync("src/app.js", "utf8")
    .replace(/^import .*;\n/gm, "")
    .split('form.addEventListener("submit"')[0];
  vm.runInContext(source, context);
  context.testSuggestions = suggestionOptions;
  vm.runInContext(`
    cacheGet = async (key) => testCache.get(key);
    cachePut = async (key, value) => testCache.set(key, value);
  `, context);
  return context;
}

test("selecting a suggestion starts the selected search without navigating to a domain", async () => {
  const context = appContext();
  vm.runInContext("applyQuery = (query) => { globalThis.testQuery = query; }", context);
  const input = context.testForm.querySelector('input[name="q"]');
  input.value = "@maps Berlin";
  await context.testSuggestions.onSelect();
  assert.equal(context.testQuery, "@maps Berlin");
  assert.equal(context.testUrls[0], "/?q=%40maps%20Berlin");
  input.value = "example.com";
  await context.testSuggestions.onSelect();
  assert.equal(context.testQuery, "example.com");
  assert.equal(context.location.href, "");
  await vm.runInContext("submitSearch()", context);
  assert.equal(context.location.href, "https://example.com/");
});

test("search bar follows preferred browser languages and falls back to English", () => {
  const context = appContext(["fr-CH", "de-CH"]);
  assert.equal(context.testForm.lang, "fr");
  assert.match(context.testElements.get("search-hint-after").textContent, /SerpApi/);
  assert.equal(context.testElements.get("search-provider-suggestions")["aria-label"], "Fournisseurs de recherche");
  context.navigator.languages = ["zz-ZZ"];
  vm.runInContext("applySearchLanguage()", context);
  assert.equal(context.testForm.lang, "en");
  assert.equal(context.testElements.get("search-provider-suggestions")["aria-label"], "Search providers");
  assert.equal(context.testElements.get("search-hint-before").textContent, "Use ");
});

test("image search statuses and image fallback labels follow the selected language", async () => {
  const context = appContext(["en-US"]);
  assert.equal(context.testElements.get("images-panel").lang, "en");
  await vm.runInContext('runImageSearch("")', context);
  assert.equal(context.testElements.get("images-status").textContent, "Enter a search term to find images.");

  context.searchImages = async ({ query }) => query === "cats"
    ? { images: [{ pageUrl: "https://example.com/image", imageUrl: "https://example.com/image.jpg" }], providers: ["SerpApi"] }
    : { images: [], providers: [] };
  await vm.runInContext('runImageSearch("cats")', context);
  assert.equal(context.testElements.get("images-status").textContent, "Image results: 1 · SerpApi");

  context.testHit = { pageUrl: "https://example.com/image", imageUrl: "https://example.com/image.jpg", title: "" };
  const card = vm.runInContext("renderImage(testHit)", context);
  assert.equal(card.children[0].children[0].alt, "Search result");
  assert.equal(card.children[1].textContent, "Open image");
  card.children[0].children[0].handlers.error();
  assert.equal(card.children[0].children[0].textContent, "Image unavailable");

  context.navigator.languages = ["de-DE"];
  vm.runInContext("applySearchLanguage()", context);
  assert.equal(context.testElements.get("images-panel").lang, "de");
  await vm.runInContext('runImageSearch("Hunde")', context);
  assert.equal(context.testElements.get("images-status").textContent, "Keine Bilder gefunden.");
});

test("web search loads result pages as needed and stops at 100", async () => {
  const context = appContext();
  const starts = [];
  context.searchSerpApi = async ({ start }) => {
    starts.push(start);
    return {
      organic_results: Array.from({ length: 10 }, (_, index) => ({
        title: `Result ${start + index + 1}`,
        link: `https://example.com/${start + index}`,
      })),
    };
  };
  await vm.runInContext('runSearch("cats", "google")', context);
  for (let page = 1; page < 10; page++) {
    await context.testObservers[0].trigger([{ isIntersecting: true }]);
  }
  const results = context.testElements.get("results");
  assert.deepEqual(starts, [0, 10, 20, 30, 40, 50, 60, 70, 80, 90]);
  assert.equal(results.children.length, 101);
  assert.equal(results.children.at(-1).hidden, true);
  assert.match(context.testElements.get("status").textContent, /100 Ergebnisse/);
});

test("scroll fallback loads the next result page when the observer does not fire", async () => {
  const context = appContext();
  const starts = [];
  context.searchSerpApi = async ({ start }) => {
    starts.push(start);
    return {
      organic_results: Array.from({ length: 10 }, (_, index) => ({
        title: `Result ${start + index + 1}`,
        link: `https://example.com/${start + index}`,
      })),
    };
  };
  await vm.runInContext('runSearch("cats", "google")', context);
  const sentinel = vm.runInContext("loadMoreSentinel", context);
  sentinel.bounds = { top: 700, bottom: 750 };
  await context.testWindowListeners.scroll();
  assert.deepEqual(starts, [0, 10]);
  assert.match(context.testElements.get("status").textContent, /20 Ergebnisse/);
});

test("duplicate pages retry automatically and keep a manual retry available", async () => {
  const context = appContext();
  const starts = [];
  context.searchSerpApi = async ({ start }) => {
    starts.push(start);
    const resultStart = start === 10 || start === 20 ? 0 : start;
    return {
      organic_results: Array.from({ length: 10 }, (_, index) => ({
        title: `Result ${resultStart + index + 1}`,
        link: `https://example.com/${resultStart + index}`,
      })),
    };
  };
  await vm.runInContext('runSearch("cats", "google")', context);
  const sentinel = vm.runInContext("loadMoreSentinel", context);
  sentinel.bounds = { top: 700, bottom: 750 };
  await sentinel.handlers.click();
  assert.deepEqual(starts, [0, 10, 20]);
  assert.equal(sentinel.hidden, false);
  assert.equal(sentinel.textContent, "Erneut nach Ergebnissen suchen");
  await sentinel.handlers.click();
  assert.deepEqual(starts, [0, 10, 20, 30]);
  assert.match(context.testElements.get("status").textContent, /20 Ergebnisse/);
});

test("short OpenRouter batches continue loading until no new results remain", async () => {
  const context = appContext();
  const requests = [];
  context.vaultData = () => ({ providers: [] });
  context.pickOpenRouter = () => ({ baseUrl: "https://openrouter.example/v1", apiKey: "key" });
  context.searchWeb = async ({ limit, excludeUrls }) => {
    requests.push({ limit, excludeUrls: Array.from(excludeUrls) });
    const titles = requests.length === 1 ? ["a", "b", "c", "d", "e", "f"] : requests.length === 2 ? ["g", "h", "i", "j", "k"] : [];
    return { citations: titles.map((title) => ({ title, url: `https://${title}.example/`, content: "" })) };
  };
  await vm.runInContext('runSearch("cats")', context);
  await vm.runInContext("loadMoreSearchResults()", context);
  await vm.runInContext("loadMoreSearchResults()", context);
  assert.deepEqual(requests.map((request) => request.limit), [10, 10, 10]);
  assert.equal(requests[1].excludeUrls.length, 6);
  assert.equal(context.testElements.get("status").textContent, "11 Ergebnisse");
});

function mapPlace(context, entry) {
  context.testEntry = entry;
  return vm.runInContext("mapSerpApiResults({local_results: [testEntry]})[0]", context);
}

function render(context, place) {
  context.testPlace = place;
  const rendered = vm.runInContext("renderMapPlace(testPlace)", context);
  return rendered.item.children[1];
}

test("website is shown directly, while missing websites can be fetched and cached", async () => {
  const context = appContext();
  let requests = 0;
  context.searchSerpApi = async ({ place }) => {
    requests++;
    assert.equal(place.placeId, "ChIJabc");
    return { place_results: { website: "https://bakery.example/" } };
  };
  const base = { title: "Bakery", place_id: "ChIJabc", gps_coordinates: { latitude: 52, longitude: 13 } };
  const direct = render(context, mapPlace(context, { ...base, website: "https://bakery.example/" }));
  assert.equal(direct.children[0].className, "map-result-website");
  assert.equal(requests, 0);

  const place = mapPlace(context, base);
  const links = render(context, place);
  const [button, message] = links.children;
  assert.equal(button.textContent, "Website suchen");
  await button.handlers.click();
  assert.equal(requests, 1);
  assert.equal(button.removed, true);
  assert.equal(message.textContent, "");
  assert.equal(links.children[2].textContent, "bakery.example");

  const again = render(context, place);
  await again.children[0].handlers.click();
  assert.equal(requests, 1);
});

test("missing websites and failed requests are explicit and retryable", async () => {
  const context = appContext();
  const place = mapPlace(context, { data_id: "0x12:0xab", gps_coordinates: { latitude: 52, longitude: 13 } });
  const links = render(context, place);
  const [button, message] = links.children;
  context.searchSerpApi = async () => { throw new Error("nicht erreichbar"); };
  await button.handlers.click();
  assert.match(message.textContent, /nicht erreichbar/);
  assert.equal(button.disabled, false);
  context.searchSerpApi = async () => ({ place_results: {} });
  await button.handlers.click();
  assert.equal(message.textContent, "Keine Website hinterlegt.");
  assert.equal(button.removed, true);
  assert.match(render(context, { ...place, dataId: "" }).children[0].textContent, /Orts-ID fehlt/);
});

test("SerpApi details request uses the place ID or data ID, never a search query", async () => {
  const requests = [];
  const context = vm.createContext({
    URL, URLSearchParams, console, Intl,
    navigator: { languages: ["de-DE"] },
    fetch: async (url, options) => {
      requests.push({ url: new URL(url, "http://localhost"), options });
      return { ok: true, json: async () => ({}) };
    },
  });
  vm.runInContext(fs.readFileSync("src/rag.js", "utf8").replace(/^export /gm, ""), context);
  await vm.runInContext('searchSerpApi({apiKey: "key", engine: "google_maps", place: {placeId: "ChIJabc"}})', context);
  await vm.runInContext('searchSerpApi({apiKey: "key", engine: "google_maps", place: {dataId: "0x12:0xab", lat: 52, lon: 13}})', context);
  await vm.runInContext('searchSerpApi({apiKey: "key", engine: "google_autocomplete", query: "Kaffee", client: "youtube"})', context);
  assert.equal(requests[0].url.searchParams.get("place_id"), "ChIJabc");
  assert.equal(requests[0].url.searchParams.has("q"), false);
  assert.equal(requests[1].url.searchParams.get("data_id"), "0x12:0xab");
  assert.equal(requests[1].url.searchParams.get("lat"), "52");
  assert.equal(requests[1].url.searchParams.get("lon"), "13");
  assert.equal(requests[2].url.searchParams.get("client"), "youtube");
  assert.equal(requests[2].url.searchParams.get("q"), "Kaffee");
  assert.equal(requests[2].url.searchParams.has("api_key"), false);
  assert.equal(requests[2].options.headers.Authorization, "Bearer key");
});

test("image search uses SerpApi first, maps image links and retains the Wikimedia fallback", async () => {
  const requests = [];
  const context = vm.createContext({
    URL, URLSearchParams, console, Intl,
    navigator: { languages: ["de-DE"] },
    fetch: async (url, options) => {
      requests.push({ url: new URL(url, "http://localhost"), options });
      if (url.startsWith("/api/search/serpapi")) {
        return { ok: true, json: async () => ({ images_results: [
          { title: "Bild", original: "https://images.example/original.jpg", link: "https://example.com/page" },
          { title: "Vorschau", original: "invalid", thumbnail: "https://images.example/thumb.jpg", link: "https://example.com/other" },
          { original: "javascript:alert(1)" },
        ] }) };
      }
      assert.match(url, /^\/api\/images\/wikimedia/);
      return { ok: true, json: async () => ({ query: { pages: [] } }) };
    },
  });
  vm.runInContext(fs.readFileSync("src/rag.js", "utf8").replace(/^export /gm, ""), context);
  const result = await vm.runInContext('searchImages({serpApiKey: "secret", query: "Katzen"})', context);
  assert.equal(requests[0].url.searchParams.get("engine"), "google_images");
  assert.equal(requests[0].url.searchParams.get("q"), "Katzen");
  assert.equal(requests[0].options.headers.Authorization, "Bearer secret");
  assert.equal(requests[0].url.searchParams.has("api_key"), false);
  assert.equal(result.images.length, 2);
  assert.equal(result.images[0].imageUrl, "https://images.example/original.jpg");
  assert.equal(result.images[0].pageUrl, "https://example.com/page");
  assert.equal(result.images[1].imageUrl, "https://images.example/thumb.jpg");
  assert.deepEqual(Array.from(result.providers), ["SerpApi"]);
});

test("image search reports missing keys and SerpApi errors without silently falling back", async () => {
  const context = vm.createContext({
    URL, URLSearchParams, console, Intl,
    navigator: { languages: ["de-DE"] },
    fetch: async () => ({ ok: true, json: async () => ({ error: "bad secret" }) }),
  });
  vm.runInContext(fs.readFileSync("src/rag.js", "utf8").replace(/^export /gm, ""), context);
  await assert.rejects(vm.runInContext('searchImages({query: "Katzen"})', context), /API-Key fehlt/);
  await assert.rejects(vm.runInContext('searchImages({serpApiKey: "secret", query: "Katzen"})', context), /bad \[geschwärzt\]/);
});

test("image search unlocks the vault and passes its SerpApi key", async () => {
  const context = appContext();
  context.testCache.set("images:v4:DE:de:rote katzen", { images: ["old"], providers: [] });
  context.vaultData = () => ({ providers: [], searchSettings: { serpApiKey: "test-key" } });
  context.searchImages = async (args) => {
    assert.equal(args.serpApiKey, "test-key");
    assert.equal(args.query, "rote Katzen");
    return { images: [], providers: [] };
  };
  const result = await vm.runInContext('fetchImages("  rote   Katzen ")', context);
  assert.equal(result.images.length, 0);
  context.vaultData = () => ({ providers: [], searchSettings: {} });
  await assert.rejects(vm.runInContext('fetchImages("Hunde")', context), /API-Key fehlt/);
  context.requireVault = async () => false;
  await assert.rejects(vm.runInContext('fetchImages("Vögel")', context), /entsperren/);
});

test("default web search uses OpenRouter and ignores old cached results", async () => {
  const context = appContext();
  const provider = { id: "openrouter", baseUrl: "https://openrouter.ai/api/v1", apiKey: "key" };
  context.testCache.set("web:v10:default:DE:de:brot", [{ title: "Alt" }]);
  context.vaultData = () => ({ providers: [provider] });
  context.pickOpenRouter = (providers) => providers.find((item) => item.id === "openrouter" && item.apiKey);
  context.searchWeb = async (args) => {
    assert.equal(args.apiKey, "key");
    assert.equal(args.query, "Brot");
    return { citations: [{ title: "Neu", url: "https://example.com/", content: "Frisch" }] };
  };
  const hits = await vm.runInContext('fetchResults("Brot")', context);
  assert.equal(hits[0].title, "Neu");
  assert.equal(hits[0].description, "Frisch");
  context.vaultData = () => ({ providers: [] });
  await assert.rejects(vm.runInContext('fetchResults("Kuchen")', context), /API-Key für OpenRouter/);
});

test("autocomplete selects provider-specific engines and uses Google for other providers", async () => {
  const context = appContext();
  const calls = [];
  context.testSignal = new AbortController().signal;
  context.searchSerpApi = async (args) => {
    calls.push(args);
    return { suggestions: [
      { type: "WIDGET", value: "ignored" }, { type: "KEYWORD", value: "kaffee maschine" },
      { type: "QUERY", value: "kaffee maschine" }, { value: "kaffee bohnen" },
    ] };
  };
  for (const [provider, engine, client] of [
    ["amazon", "amazon_autocomplete", ""], ["youtube", "google_autocomplete", "youtube"],
    ["maps", "google_autocomplete", "gws-wiz-local"], ["bing", "google_autocomplete", ""],
    ["", "google_autocomplete", ""],
  ]) {
    context.testProvider = provider;
    const values = await vm.runInContext('fetchSearchSuggestions("kaffee", testProvider, testSignal)', context);
    assert.deepEqual(Array.from(values), ["kaffee maschine", "kaffee bohnen"]);
    assert.equal(calls.at(-1).engine, engine);
    assert.equal(calls.at(-1).client, client);
  }
  assert.equal(calls.length, 4);
  assert.equal(calls[0].apiKey, "test-key");
  context.vaultData = () => null;
  await assert.rejects(vm.runInContext('fetchSearchSuggestions("kaffee", "", testSignal)', context), /entsperren/);
  context.vaultData = () => ({ searchSettings: {} });
  await assert.rejects(vm.runInContext('fetchSearchSuggestions("kaffee", "", testSignal)', context), /API-Key fehlt/);
  context.vaultData = () => ({ searchSettings: { serpApiKey: "test-key" } });
  context.searchSerpApi = async () => ({ error: "invalid test-key" });
  await assert.rejects(vm.runInContext('fetchSearchSuggestions("tee", "", testSignal)', context), /invalid \[geschwärzt\]/);
});

test("news provider uses the supported SerpApi engine", () => {
  const context = appContext();
  assert.equal(vm.runInContext('parseSearchMode("@news Nachrichten").engine', context), "google_news");
});

test("DuckDuckGo searches route to SerpApi and map organic results", async () => {
  const context = appContext();
  let engines = [];
  context.searchSerpApi = async ({ engine, query }) => {
    engines.push(engine);
    assert.equal(query, "Brot");
    return { organic_results: [{ title: "Backen", link: "https://example.com/", snippet: "Frisches Brot" }] };
  };
  for (const [prefix, engine] of [["duckduckgo", "duckduckgo"], ["ddg", "duckduckgo"], ["duckduckg", "duckduckgo"]]) {
    const mode = vm.runInContext(`parseSearchMode("@${prefix} Brot")`, context);
    assert.equal(mode.engine, engine);
    context.testMode = mode;
    const hits = await vm.runInContext("fetchResults(testMode.query, testMode.engine)", context);
    assert.equal(hits[0].title, "Backen");
    assert.equal(hits[0].url, "https://example.com/");
    assert.equal(hits[0].description, "Frisches Brot");
  }
  assert.deepEqual(engines, ["duckduckgo"]);
});

test("opening hours are rendered directly when present and fetched on demand otherwise", async () => {
  const context = appContext();
  let requests = 0;
  context.searchSerpApi = async ({ place }) => {
    requests++;
    assert.equal(place.placeId, "ChIJhours");
    return {
      place_results: {
        website: "https://cafe.example/",
        open_state: "Geöffnet ⋅ Schließt um 18:00",
        operating_hours: {
          monday: "08:00–18:00",
          tuesday: "08:00–18:00",
        },
      },
    };
  };

  const directPlace = mapPlace(context, {
    title: "Bäckerei",
    place_id: "ChIJdirect",
    gps_coordinates: { latitude: 52, longitude: 13 },
    open_state: "Geöffnet ⋅ Schließt um 19:00",
    operating_hours: { monday: "07:00–19:00" },
  });
  context.testPlace = directPlace;
  const directItem = vm.runInContext("renderMapPlace(testPlace).item", context);
  const directHoursBox = directItem.children[2];
  assert.equal(directHoursBox.className, "map-result-hours");
  assert.equal(directHoursBox.children[0].children[0].textContent, "Geöffnet ⋅ Schließt um 19:00 · Alle Zeiten");
  assert.equal(directHoursBox.children[0].children[1].children[0].textContent, "Montag: 07:00–19:00");

  const withWebsiteOnly = mapPlace(context, {
    title: "Café",
    place_id: "ChIJhours",
    website: "https://cafe.example/",
    open_state: "Geöffnet",
    gps_coordinates: { latitude: 52, longitude: 13 },
  });
  context.testPlace = withWebsiteOnly;
  const item = vm.runInContext("renderMapPlace(testPlace).item", context);
  const hoursBox = item.children[2];
  const [stateEl, loadButton] = hoursBox.children;
  assert.equal(stateEl.textContent, "Geöffnet");
  assert.equal(loadButton.textContent, "Öffnungszeiten laden");
  await loadButton.handlers.click();
  assert.equal(requests, 1);
  const details = hoursBox.children.find((node) => !node.removed && node.className === "map-result-hours-details");
  assert.equal(details.children[0].textContent, "Geöffnet ⋅ Schließt um 18:00 · Alle Zeiten");
  assert.deepEqual(
    details.children[1].children.map((li) => li.textContent),
    ["Montag: 08:00–18:00", "Dienstag: 08:00–18:00"]
  );
});

test("website search also populates opening hours from place_results", async () => {
  const context = appContext();
  context.searchSerpApi = async () => ({
    place_results: {
      website: "https://praxis.example/",
      open_state: "Geschlossen ⋅ Öffnet um 08:00",
      operating_hours: { wednesday: "08:00–16:00" },
    },
  });
  const place = mapPlace(context, {
    title: "Praxis",
    place_id: "ChIJpraxis",
    gps_coordinates: { latitude: 52, longitude: 13 },
  });
  context.testPlace = place;
  const item = vm.runInContext("renderMapPlace(testPlace).item", context);
  const [websiteButton] = item.children[1].children;
  await websiteButton.handlers.click();
  const details = item.children[2].children.find((node) => !node.removed && node.className === "map-result-hours-details");
  assert.equal(details.children[0].textContent, "Geschlossen ⋅ Öffnet um 08:00 · Alle Zeiten");
  assert.equal(details.children[1].children[0].textContent, "Mittwoch: 08:00–16:00");
});
