import { focusChatDraft, initChat, joinSharedChatFromUrl } from "/js/chat.js";
import { vaultData } from "/js/vault.js";
import { detectSearchRegion, pickOpenRouter, searchImages, searchPlaces, searchSerpApi, searchWeb } from "/js/rag.js";
import { initSettings, requireVault } from "/js/settings.js";
import { activeView, savedView, showView } from "/js/views.js";
import { initSearchProviders } from "/js/search-providers.js";
import { searchLanguage } from "/js/search-i18n.js";
import { createRoutePopup } from "/js/map-routing.js";

const DB_NAME = "opensearchy";
const DB_VERSION = 2;
const DB_STORE = "cache";
const MAX_QUERY_CHARS = 200;
const SEARCH_PAGE_SIZE = 10;
const MAX_SEARCH_RESULTS = 100;
const SEARCH_TTL = 10 * 60 * 1000;

function parseSearchMode(query) {
  const match = query.match(/^@(google|youtube|yt|amazon|ebay|bing|duckduckgo|duckduckg|ddg|yahoo|walmart|news|maps|images|bilder)(?:\s+|$)/i);
  if (!match) return { kind: "search", engine: "", query };
  const prefix = match[1].toLowerCase();
  return {
    kind: prefix === "maps" ? "map" : ["images", "bilder"].includes(prefix) ? "images" : "search",
    engine: ({ yt: "youtube", maps: "google_maps", news: "google_news", ddg: "duckduckgo", duckduckg: "duckduckgo" })[prefix] ?? (["images", "bilder"].includes(prefix) ? "" : prefix),
    query: query.slice(match[0].length).trim(),
  };
}

const form = document.querySelector("form");
const input = form.querySelector('input[name="q"]');
const suggestionsStatus = document.getElementById("search-suggestions-status");
const searchMessages = searchLanguage(navigator.languages?.length ? navigator.languages : [navigator.language]);
function applySearchLanguage() {
  Object.assign(searchMessages, searchLanguage(navigator.languages?.length ? navigator.languages : [navigator.language]));
  form.setAttribute("lang", searchMessages.language);
  input.setAttribute("placeholder", searchMessages.placeholder);
  const submit = form.querySelector('button[type="submit"]');
  submit.setAttribute("aria-label", searchMessages.submitLabel);
  submit.querySelector("span").textContent = searchMessages.submit;
  document.getElementById("search-provider-suggestions").setAttribute("aria-label", searchMessages.providers);
  document.getElementById("search-hint").setAttribute("lang", searchMessages.language);
  document.getElementById("search-hint-before").textContent = searchMessages.hintBefore;
  document.getElementById("search-hint-after").textContent = searchMessages.hintAfter;
  suggestionsStatus.setAttribute("lang", searchMessages.language);
  document.getElementById("images-panel").setAttribute("lang", searchMessages.language);
}
applySearchLanguage();
const searchProviders = initSearchProviders(input, document.getElementById("search-provider-suggestions"), (provider, text) => {
  if (provider?.id === "chat") openChat(text);
}, {
  get: fetchSearchSuggestions,
  status: (message) => { suggestionsStatus.textContent = message; },
  onSelect: () => submitSearch(false),
}, searchMessages);
const suggestionsCache = new Map();
const statusEl = document.getElementById("status");
const results = document.getElementById("results");
const loadMoreSentinel = el("li", "search-load-more", "Weitere Ergebnisse laden");
loadMoreSentinel.setAttribute("role", "button");
loadMoreSentinel.tabIndex = 0;
loadMoreSentinel.hidden = true;
loadMoreSentinel.addEventListener("click", loadMoreSearchResults);
loadMoreSentinel.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    loadMoreSearchResults();
  }
});
let searchObserver = null;
if (typeof IntersectionObserver !== "undefined") {
  searchObserver = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) return maybeLoadMoreSearchResults();
  }, { rootMargin: "300px" });
  searchObserver.observe(loadMoreSentinel);
}
const imagesStatus = document.getElementById("images-status");
const imageResults = document.getElementById("image-results");
const mapStatus = document.getElementById("map-status");
const mapResults = document.getElementById("map-results");
const mapCanvas = document.getElementById("map-canvas");
const imagesPanel = document.getElementById("images-panel");
const mapPanel = document.getElementById("map-panel");

let activeRequest = 0;
let activeImageRequest = 0;
let activeMapRequest = 0;
let requestedWebQuery = "";
let requestedImageQuery = "";
let requestedMapQuery = "";
let loadedWebQuery = "";
let loadedImageQuery = "";
let loadedMapQuery = "";
let map = null;
let mapMarkers = null;
let pendingMapBounds = null;
let dbPromise = null;
let currentQuery = "";
let searchPage = null;

function maybeLoadMoreSearchResults() {
  const page = searchPage;
  if (!page || page.loading || page.done || page.failed || page.stalled || loadMoreSentinel.hidden) return;
  const bounds = loadMoreSentinel.getBoundingClientRect();
  if (bounds.top <= window.innerHeight + 300 && bounds.bottom >= -300) {
    return loadMoreSearchResults();
  }
}

window.addEventListener("scroll", maybeLoadMoreSearchResults, { passive: true });
window.addEventListener("resize", maybeLoadMoreSearchResults);

async function fetchSearchSuggestions(query, provider, signal) {
  const vault = vaultData();
  if (!vault) throw new Error(searchMessages.locked);
  const apiKey = vault.searchSettings?.serpApiKey;
  if (!apiKey) throw new Error(searchMessages.missingKey);
  const engine = provider === "amazon" ? "amazon_autocomplete" : "google_autocomplete";
  const client = provider === "youtube" ? "youtube" : provider === "maps" ? "gws-wiz-local" : "";
  const { country, lang } = detectSearchRegion();
  const key = JSON.stringify([engine, client, country, lang, query]);
  const cached = suggestionsCache.get(key);
  if (cached && Date.now() < cached.expires) return cached.values;
  const data = await searchSerpApi({ apiKey, engine, query, client, signal, httpError: searchMessages.httpError });
  if (typeof data?.error === "string") {
    throw new Error(data.error.replaceAll(apiKey, "[geschwärzt]"));
  }
  if (data?.search_metadata?.status === "Error") {
    throw new Error(searchMessages.failed);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)
      || (data.suggestions != null && !Array.isArray(data.suggestions))) {
    throw new Error(searchMessages.invalid);
  }
  const values = [...new Set((data.suggestions ?? [])
    .filter((entry) => !entry?.type || entry.type === "QUERY" || entry.type === "KEYWORD")
    .map((entry) => typeof entry?.value === "string" ? entry.value.trim() : "")
    .filter(Boolean))].slice(0, 8);
  if (!signal.aborted) {
    if (suggestionsCache.size >= 50) suggestionsCache.delete(suggestionsCache.keys().next().value);
    suggestionsCache.set(key, { values, expires: Date.now() + SEARCH_TTL });
  }
  return values;
}

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (db.objectStoreNames.contains("searches")) db.deleteObjectStore("searches");
        if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  return dbPromise;
}

// Liefert undefined bei fehlendem oder abgelaufenem Eintrag.
async function cacheGet(key) {
  try {
    const db = await openDb();
    const entry = await new Promise((resolve, reject) => {
      const request = db.transaction(DB_STORE, "readonly").objectStore(DB_STORE).get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    if (entry && Date.now() < entry.expires) {
      return entry.value;
    }
  } catch (err) {
    console.warn("Cache-Lesefehler", err);
  }
  return undefined;
}

async function cachePut(key, value, ttl) {
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, "readwrite");
      tx.objectStore(DB_STORE).put({ value, expires: Date.now() + ttl }, key);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn("Cache-Schreibfehler", err);
  }
}

async function cacheCleanup() {
  try {
    const db = await openDb();
    const tx = db.transaction(DB_STORE, "readwrite");
    const request = tx.objectStore(DB_STORE).openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (Date.now() >= cursor.value.expires) cursor.delete();
      cursor.continue();
    };
  } catch (err) {
    console.warn("Cache-Bereinigung fehlgeschlagen", err);
  }
}

// Suchtreffer werden nach Anbieter, Region und Suchbegriff getrennt gecacht.
async function fetchSerpApiResults(query, engine, start = 0) {
  const normalizedQuery = query.replace(/\s+/g, " ").trim();
  const { country, lang } = detectSearchRegion();
  const key = `serpapi:v3:${engine}:${country}:${lang}:${start}:${normalizedQuery.toLocaleLowerCase("de")}`;
  const cached = await cacheGet(key);
  if (cached) return cached;
  if (!(await requireVault())) throw new Error("Speicher ist gesperrt.");
  const apiKey = vaultData().searchSettings?.serpApiKey;
  if (!apiKey) {
    throw new Error("SerpApi-API-Key fehlt. Bitte in Einstellungen → Provider hinterlegen.");
  }
  const data = await searchSerpApi({ apiKey, engine, query: normalizedQuery, start });
  await cachePut(key, data, SEARCH_TTL);
  return data;
}

const WEEKDAY_LABELS = {
  monday: "Montag",
  tuesday: "Dienstag",
  wednesday: "Mittwoch",
  thursday: "Donnerstag",
  friday: "Freitag",
  saturday: "Samstag",
  sunday: "Sonntag",
};

function formatDayLabel(day) {
  const key = String(day ?? "").trim();
  if (!key) return "";
  return WEEKDAY_LABELS[key.toLowerCase()] ?? key;
}

function formatHourValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item ?? "").trim()).filter(Boolean).join(", ");
  }
  return typeof value === "string" ? value.trim() : "";
}

function extractOpeningHours(entry) {
  const openState = typeof entry?.open_state === "string" ? entry.open_state.trim() : "";
  const raw = entry?.operating_hours ?? entry?.hours ?? entry?.opening_hours;
  const openingHours = [];
  if (typeof raw === "string") {
    if (raw.trim()) openingHours.push(raw.trim());
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) {
        openingHours.push(item.trim());
      } else if (item && typeof item === "object") {
        if (typeof item.day === "string" || typeof item.hours === "string") {
          const day = formatDayLabel(item.day);
          const hours = formatHourValue(item.hours);
          if (day && hours) openingHours.push(`${day}: ${hours}`);
          else if (hours) openingHours.push(hours);
        } else {
          for (const [dayKey, value] of Object.entries(item)) {
            const day = formatDayLabel(dayKey);
            const hours = formatHourValue(value);
            if (day && hours) openingHours.push(`${day}: ${hours}`);
          }
        }
      }
    }
  } else if (raw && typeof raw === "object") {
    for (const [dayKey, value] of Object.entries(raw)) {
      const day = formatDayLabel(dayKey);
      const hours = formatHourValue(value);
      if (day && hours) openingHours.push(`${day}: ${hours}`);
    }
  }
  return { openState, openingHours };
}

function mapSerpApiResults(data) {
  const entries = [
    ...(Array.isArray(data?.local_results) ? data.local_results : []),
    ...(Array.isArray(data?.local_ads) ? data.local_ads : []),
    ...(data?.place_results ? [data.place_results] : []),
  ];
  return entries.map((entry) => {
    const coordinates = entry.gps_coordinates ?? entry.coordinates ?? {};
    const lat = Number(coordinates.latitude ?? coordinates.lat ?? entry.latitude);
    const lon = Number(coordinates.longitude ?? coordinates.lng ?? entry.longitude);
    const rawType = entry.type ?? entry.category;
    const type = Array.isArray(rawType)
      ? rawType.find((value) => typeof value === "string" && value.trim())?.trim() ?? "Ort"
      : typeof rawType === "string" && rawType.trim()
        ? rawType.trim()
        : "Ort";
    const { openState, openingHours } = extractOpeningHours(entry);
    return {
      lat,
      lon,
      display_name: [entry.title, entry.address].filter(Boolean).join(" · ") || "Suchergebnis",
      type,
      address: entry.address ?? "",
      website: safeUrl(entry.website) ?? "",
      placeId: typeof entry.place_id === "string" ? entry.place_id : "",
      dataId: typeof entry.data_id === "string" ? entry.data_id : "",
      openState,
      openingHours,
      serpApiPlace: true,
    };
  }).filter((place) => Number.isFinite(place.lat) && Number.isFinite(place.lon));
}

function serpApiHits(data, engine) {
  const entries = engine === "youtube"
    ? data?.video_results
    : engine === "google_news"
      ? data?.news_results
      : engine === "amazon"
        ? data?.organic_results ?? data?.products
        : data?.organic_results ?? data?.shopping_results;
  if (!Array.isArray(entries)) return [];
  return entries.slice(0, 10).map((entry) => {
    const price = entry.price?.extracted ?? entry.price?.value ?? entry.price;
    const details = [
      entry.snippet,
      entry.description,
      typeof price === "string" || typeof price === "number" ? `Preis: ${price}` : "",
      entry.channel?.name ?? entry.source?.name,
      entry.length,
    ].filter((value) => typeof value === "string" && value.trim());
    return {
      title: entry.title ?? entry.name ?? "Suchergebnis",
      url: entry.link ?? entry.url ?? entry.product_link ?? "",
      description: [...new Set(details)].join(" · "),
      thumbnail: entry.thumbnail ?? entry.thumbnail_url ?? "",
    };
  }).filter((hit) => safeUrl(hit.url));
}

async function fetchResults(query, engine = "", start = 0, excludeUrls = []) {
  const normalizedQuery = query.replace(/\s+/g, " ").trim();
  const { country, lang } = detectSearchRegion();
  const key = `web:v12:${engine || "default"}:${country}:${lang}:${start}:${normalizedQuery.toLocaleLowerCase("de")}`;
  const cached = await cacheGet(key);
  if (cached) return cached;

  if (!(await requireVault())) throw new Error("Speicher ist gesperrt.");
  if (engine) {
    const data = await fetchSerpApiResults(normalizedQuery, engine, start);
    const hits = serpApiHits(data, engine);
    await cachePut(key, hits, SEARCH_TTL);
    return hits;
  }
  const openRouter = pickOpenRouter(vaultData().providers);
  if (!openRouter?.apiKey) {
    throw new Error("Kein API-Key für OpenRouter. Bitte in den Einstellungen hinterlegen.");
  }
  const { citations } = await searchWeb({
    baseUrl: openRouter.baseUrl,
    apiKey: openRouter.apiKey,
    query: normalizedQuery,
    limit: SEARCH_PAGE_SIZE,
    excludeUrls,
  });
  const hits = citations.map(({ title, url, content }) => ({ title, url, description: content }));

  await cachePut(key, hits, SEARCH_TTL);
  return hits;
}

async function fetchImages(query) {
  const normalizedQuery = query.replace(/\s+/g, " ").trim();
  const { country, lang } = detectSearchRegion();
  const key = `images:v5:${country}:${lang}:${normalizedQuery.toLocaleLowerCase("de")}`;
  const cached = await cacheGet(key);
  if (cached) return cached;

  if (!(await requireVault())) throw new Error(searchMessages.locked);
  const serpApiKey = vaultData()?.searchSettings?.serpApiKey;
  if (!serpApiKey) {
    throw new Error(searchMessages.missingKey);
  }
  const result = await searchImages({
    serpApiKey,
    query: normalizedQuery,
  });
  await cachePut(key, result, SEARCH_TTL);
  return result;
}

async function fetchGeocodedPlaces(query) {
  const normalizedQuery = query.replace(/\s+/g, " ").trim();
  const key = `map:v2:${normalizedQuery.toLocaleLowerCase("de")}`;
  const cached = await cacheGet(key);
  if (cached) return cached;
  const response = await fetch(`/api/maps/search?q=${encodeURIComponent(normalizedQuery)}`);
  if (!response.ok) {
    throw new Error(`OpenStreetMap antwortet mit HTTP ${response.status}.`);
  }
  const places = await response.json();
  await cachePut(key, places, SEARCH_TTL);
  return places;
}

const MAP_CATEGORIES = [
  {
    id: "doctors",
    pattern: /\b(ärzt|ärzte|arzt|ärztin|hausarzt|praxis|mediziner)\w*\b/i,
  },
  {
    id: "dentist",
    pattern: /\b(zahnarzt|zahnärzt|zahnärzte|zahnklinik)\w*\b/i,
  },
  { id: "hospital", pattern: /\b(krankenhaus|hospital|klinik)\w*\b/i },
  { id: "pharmacy", pattern: /\b(apotheke|pharmazie)\w*\b/i },
  { id: "physician", pattern: /\b(physiotherapie|physiotherapeut)\w*\b/i },
];

function mapCategory(query) {
  const category = MAP_CATEGORIES.find((item) => item.pattern.test(query));
  if (!category) return null;
  const location = query
    .replace(category.pattern, "")
    .replace(/\b(in|bei|nähe|nahe|rund um|suchen|finden)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { ...category, location };
}

const MEDICAL_NAME_HINT = /\b(dr\.?|doktor|facharzt|fachärztin|kardiolog|orthopäd|neurolog|dermatolog|gynäkolog|urolog|pädiater|augenarzt|hno|internist|chirurg)\w*\b/i;

async function namedMedicalQuery(query) {
  if (!MEDICAL_NAME_HINT.test(query)) return null;
  const words = query.trim().split(/\s+/);
  for (let locationWords = Math.min(3, words.length - 1); locationWords >= 1; locationWords -= 1) {
    const nameWords = words.slice(0, -locationWords);
    const location = words.slice(-locationWords).join(" ");
    const places = await fetchGeocodedPlaces(location);
    if (!places.length) continue;
    const term = nameWords
      .join(" ")
      .replace(/\b(dr\.?|doktor|facharzt|fachärztin)\b/gi, " ")
      .replace(/\b(kardiolog|orthopäd|neurolog|dermatolog|gynäkolog|urolog|pädiater|augenarzt|hno|internist|chirurg)\w*\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!term) break;
    return { id: "named", location, term, place: places[0] };
  }
  return null;
}

const NOMINATIM_INTERVAL = 1100;
let lastGeocodeAt = 0;

// Nominatim erlaubt höchstens eine Anfrage pro Sekunde; Treffer aus dem Cache kosten keine Wartezeit.
async function geocodeAddress(address) {
  const key = `map:v2:${address.replace(/\s+/g, " ").trim().toLocaleLowerCase("de")}`;
  const cached = await cacheGet(key);
  if (cached) return cached[0];
  const wait = lastGeocodeAt + NOMINATIM_INTERVAL - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastGeocodeAt = Date.now();
  return (await fetchGeocodedPlaces(address))[0];
}

// OpenRouter findet die Einrichtungen; die Position stammt aus der Geokodierung ihrer Adresse.
async function fetchOpenRouterPlaces(query, onProgress) {
  const key = `map:openrouter:v2:${query.toLocaleLowerCase("de")}`;
  const cached = await cacheGet(key);
  if (cached) return cached;
  if (!(await requireVault())) return [];
  const provider = pickOpenRouter(vaultData().providers);
  if (!provider?.apiKey) return [];
  const found = await searchPlaces({ baseUrl: provider.baseUrl, apiKey: provider.apiKey, query });
  const places = [];
  for (const entry of found) {
    try {
      const geocoded = await geocodeAddress(entry.address);
      const lat = Number(geocoded?.lat);
      const lon = Number(geocoded?.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      places.push({
        lat,
        lon,
        display_name: `${entry.name} · ${entry.address}`,
        type: entry.type || "medical",
        address: entry.address,
        website: entry.website,
        osmUrl: `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=18/${lat}/${lon}`,
      });
      onProgress?.([...places]);
    } catch (err) {
      console.warn(`Adresse „${entry.address}“ konnte nicht geokodiert werden:`, err);
    }
  }
  if (places.length) await cachePut(key, places, SEARCH_TTL);
  return places;
}

async function fetchMapResults(query, onProgress) {
  const category = mapCategory(query);
  if (category && !category.location) {
    throw new Error(`Bitte bei „${query.trim()}“ auch einen Ort angeben, zum Beispiel „Arzt Berlin“.`);
  }
  if (category || MEDICAL_NAME_HINT.test(query)) {
    try {
      const places = await fetchOpenRouterPlaces(query, onProgress);
      if (places.length) return places;
    } catch (err) {
      console.warn("OpenRouter-Ortssuche fehlgeschlagen, nutze OpenStreetMap:", err);
    }
  }
  const named = category ? null : await namedMedicalQuery(query);
  if (!category && !named) return fetchGeocodedPlaces(query);
  if (named) {
    return fetchNearbyMedical(named.id, named.location, named.place, named.term);
  }
  if (!category.location) {
    throw new Error(`Bitte bei „${query.trim()}“ auch einen Ort angeben, zum Beispiel „Arzt Berlin“.`);
  }
  const places = await fetchGeocodedPlaces(category.location);
  const place = places[0];
  return fetchNearbyMedical(category.id, category.location, place);
}

async function fetchNearbyMedical(category, location, place, term = "") {
  const [south, north, west, east] = place?.boundingbox?.map(Number) ?? [];
  if (![south, north, west, east].every(Number.isFinite)) {
    throw new Error(`Für „${location}“ wurde kein Suchgebiet gefunden.`);
  }
  const latPadding = Math.max(0.03, (north - south) * 0.05);
  const lonPadding = Math.max(0.03, (east - west) * 0.05);
  const params = new URLSearchParams({
    category,
    south: String(Math.max(-90, south - latPadding)),
    west: String(Math.max(-180, west - lonPadding)),
    north: String(Math.min(90, north + latPadding)),
    east: String(Math.min(180, east + lonPadding)),
    ...(term ? { term } : {}),
  });
  const key = `map:nearby:v2:${category}:${location.toLocaleLowerCase("de")}:${term.toLocaleLowerCase("de")}`;
  const cached = await cacheGet(key);
  if (cached) return cached;
  const response = await fetch(`/api/maps/nearby?${params}`);
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`OpenStreetMap antwortet mit HTTP ${response.status}: ${detail}`);
  }
  const data = await response.json();
  const nearby = (data.elements ?? []).map((element) => {
    const tags = element.tags ?? {};
    const lat = element.lat ?? element.center?.lat;
    const lon = element.lon ?? element.center?.lon;
    const address = [tags["addr:street"], tags["addr:housenumber"], tags["addr:postcode"], tags["addr:city"]]
      .filter(Boolean)
      .join(" ");
    const website = safeUrl(tags.website ?? tags["contact:website"])?.toString();
    const osmUrl = `https://www.openstreetmap.org/${element.type}/${element.id}`;
    return {
      lat,
      lon,
      display_name: [tags.name, address || location].filter(Boolean).join(" · "),
      type: tags.healthcare ?? tags.amenity ?? "medical",
      address,
      website,
      osmUrl,
    };
  }).filter((place) => Number.isFinite(Number(place.lat)) && Number.isFinite(Number(place.lon)));
  await cachePut(key, nearby, SEARCH_TTL);
  return nearby;
}

function el(tag, className, text, attrs = {}) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  return node;
}

function safeUrl(url) {
  return typeof url === "string" && /^https?:\/\//.test(url) ? url : null;
}

function appendMarkdownBold(node, text) {
  const parts = String(text).split(/(\*\*[^*]+\*\*)/g);
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith("**") && part.endsWith("**")) {
      node.append(el("strong", "", part.slice(2, -2)));
    } else {
      node.append(document.createTextNode(part));
    }
  }
  return node;
}

// Jeder Treffer: Titel, darunter die URL als Trennlinie zum nächsten Treffer, dann die Beschreibung.
function renderHit(hit) {
  const url = safeUrl(hit.url);
  const li = el("li", "result");
  const thumbnail = safeUrl(hit.thumbnail);
  if (thumbnail) {
    li.append(el("img", "result-thumbnail", undefined, {
      src: thumbnail,
      alt: "",
      loading: "lazy",
      referrerpolicy: "no-referrer",
    }));
  }
  li.append(url
    ? el("a", "title", hit.title, { href: url, target: "_blank", rel: "noopener noreferrer" })
    : el("span", "title", hit.title));
  if (url) li.append(el("cite", "url", url.replace(/^https?:\/\//, "")));
  li.append(hit.description
    ? appendMarkdownBold(el("p", "description"), hit.description)
    : el("p", "note", "Keine Beschreibung verfügbar."));
  return li;
}

function renderImage(hit) {
  const pageUrl = safeUrl(hit.pageUrl);
  const imageUrl = safeUrl(hit.imageUrl);
  if (!pageUrl || !imageUrl) return null;
  const card = pageUrl ? el("a", "image-card", undefined, {
    href: pageUrl,
    target: "_blank",
    rel: "noopener noreferrer",
  }) : el("article", "image-card");
  const frame = el("div", "image-frame");
  const image = el("img", "image-result", undefined, {
    src: imageUrl,
    alt: hit.title || searchMessages.imageFallback,
    loading: "lazy",
    decoding: "async",
    referrerpolicy: "no-referrer",
  });
  image.addEventListener("error", () => {
    frame.replaceChildren(el("span", "image-error", searchMessages.imageUnavailable));
    card.classList.add("unavailable");
  }, { once: true });
  frame.append(image);
  card.append(frame, el("span", "image-title", hit.title || searchMessages.imageOpen));
  card.append(el("span", "image-source", new URL(pageUrl).hostname.replace(/^www\./, "")));
  return card;
}

async function runImageSearch(query) {
  const normalizedQuery = query.replace(/\s+/g, " ").trim();
  if (!normalizedQuery) {
    imagesStatus.textContent = searchMessages.imageEmptyQuery;
    imageResults.replaceChildren();
    loadedImageQuery = "";
    return;
  }
  const queryKey = normalizedQuery.toLocaleLowerCase("de");
  if (normalizedQuery.length > MAX_QUERY_CHARS) {
    imagesStatus.textContent = searchMessages.imageTooLong;
    return;
  }
  if (queryKey === requestedImageQuery || queryKey === loadedImageQuery) return;
  requestedImageQuery = queryKey;
  const request = ++activeImageRequest;
  imageResults.replaceChildren();
  imagesStatus.textContent = searchMessages.imageLoading;
  try {
    const { images, providers } = await fetchImages(normalizedQuery);
    if (request !== activeImageRequest) return;
    const cards = images.map(renderImage).filter(Boolean);
    imageResults.append(...cards);
    loadedImageQuery = normalizedQuery.toLocaleLowerCase("de");
    const sourceText = providers.length ? ` · ${providers.join(", ")}` : "";
    imagesStatus.textContent = cards.length
      ? searchMessages.imageCount.replace("{count}", cards.length).replace("{sources}", sourceText)
      : searchMessages.imagesNone;
  } catch (err) {
    if (request === activeImageRequest) imagesStatus.textContent = `${searchMessages.imageError}${err.message}`;
  } finally {
    if (requestedImageQuery === queryKey) requestedImageQuery = "";
  }
}

async function runSearch(query, engine = "") {
  const normalizedQuery = query.replace(/\s+/g, " ").trim();
  if (!normalizedQuery) {
    statusEl.textContent = "Bitte einen Suchbegriff nach dem Anbieter-Kürzel eingeben.";
    return;
  }
  const queryKey = normalizedQuery.toLocaleLowerCase("de");
  const requestKey = `${engine || "default"}:${queryKey}`;
  if (requestKey === requestedWebQuery || requestKey === loadedWebQuery) return;
  if (normalizedQuery.length > MAX_QUERY_CHARS) {
    statusEl.textContent = "Fehler: Suchbegriff ist zu lang.";
    return;
  }
  requestedWebQuery = requestKey;
  const request = ++activeRequest;
  searchPage = {
    key: requestKey,
    query: normalizedQuery,
    engine,
    request,
    offset: 0,
    count: 0,
    done: false,
    loading: false,
    failed: false,
    stalled: false,
    noProgressPages: 0,
    seen: new Set(),
  };
  results.replaceChildren(loadMoreSentinel);
  loadMoreSentinel.hidden = false;
  loadMoreSentinel.textContent = "Suche läuft …";
  statusEl.textContent = "Suche läuft …";

  await loadMoreSearchResults();
  if (request === activeRequest) loadedWebQuery = requestKey;
  if (requestedWebQuery === requestKey) requestedWebQuery = "";
}

async function loadMoreSearchResults() {
  const page = searchPage;
  if (!page || page.loading || page.done || page.count >= MAX_SEARCH_RESULTS) return;
  page.loading = true;
  page.failed = false;
  page.stalled = false;
  loadMoreSentinel.hidden = false;
  loadMoreSentinel.textContent = "Weitere Ergebnisse werden geladen …";
  if (searchObserver) searchObserver.observe(loadMoreSentinel);
  try {
    const excludeUrls = [...page.seen];
    const hits = await fetchResults(page.query, page.engine, page.offset, excludeUrls);
    if (page.request !== activeRequest || page !== searchPage) return;
    page.offset += SEARCH_PAGE_SIZE;
    let added = 0;
    const batch = document.createDocumentFragment();
    for (const hit of hits) {
      const url = safeUrl(hit.url);
      if (!url) continue;
      let key;
      try {
        key = new URL(url).href.split("#", 1)[0].toLowerCase();
      } catch {
        continue;
      }
      if (page.seen.has(key)) continue;
      page.seen.add(key);
      batch.append(renderHit(hit));
      page.count++;
      added++;
      if (page.count >= MAX_SEARCH_RESULTS) break;
    }
    results.insertBefore(batch, loadMoreSentinel);
    const exhausted = page.engine ? hits.length < SEARCH_PAGE_SIZE : hits.length === 0;
    page.noProgressPages = added === 0 ? page.noProgressPages + 1 : 0;
    page.done = exhausted || page.count >= MAX_SEARCH_RESULTS;
    page.stalled = !page.done && page.noProgressPages >= 2;
    statusEl.textContent = page.count
      ? `${page.count} Ergebnisse${page.done && page.count >= MAX_SEARCH_RESULTS ? " (Limit erreicht)" : page.stalled ? " – keine neuen Treffer, bitte erneut laden" : ""}`
      : "Keine Ergebnisse gefunden.";
    loadMoreSentinel.hidden = page.done;
    loadMoreSentinel.textContent = page.stalled ? "Erneut nach Ergebnissen suchen" : "Weitere Ergebnisse laden";
  } catch (err) {
    if (page.request !== activeRequest || page !== searchPage) return;
    page.failed = true;
    loadMoreSentinel.textContent = `Fehler beim Laden: ${err.message} · Zum Wiederholen anklicken`;
    statusEl.textContent = `Fehler: ${err.message}`;
    if (searchObserver) searchObserver.unobserve(loadMoreSentinel);
  } finally {
    page.loading = false;
    if (!page.done && !page.failed && !page.stalled && page.request === activeRequest && searchObserver) {
      searchObserver.unobserve(loadMoreSentinel);
      searchObserver.observe(loadMoreSentinel);
    }
    await maybeLoadMoreSearchResults();
  }
}

function ensureMap() {
  if (map) return map;
  if (!globalThis.L) throw new Error("Die OpenStreetMap-Karte konnte nicht geladen werden.");
  map = L.map(mapCanvas, { zoomControl: true, attributionControl: false })
    .setView([51.1657, 10.4515], 6);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
  mapMarkers = L.layerGroup().addTo(map);
  map.on("click", (event) => {
    const { lat, lng } = event.latlng;
    L.popup({ maxWidth: 340 })
      .setLatLng(event.latlng)
      .setContent(createRoutePopup({ lat, lon: lng, display_name: `Kartenpunkt: ${lat.toFixed(5)}, ${lng.toFixed(5)}` }))
      .openOn(map);
  });
  return map;
}

function renderMapPlace(place) {
  const lat = Number(place.lat);
  const lon = Number(place.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || place.type === "bus_stop") return null;
  const item = el("li", "map-result");
  const name = el("button", "map-result-button", place.display_name, { type: "button" });
  name.addEventListener("click", () => {
    map?.setView([lat, lon], Math.max(map.getZoom(), 14));
  });
  const links = el("div", "map-result-links");
  const osmUrl = place.osmUrl || (place.osm_type && place.osm_id
    ? `https://www.openstreetmap.org/${place.osm_type}/${place.osm_id}`
    : "");
  // Nominatim liefert `address` als Objekt; nur Text-Adressen sind verwendbar.
  const address = [place.address, place.display_name].find((value) => typeof value === "string" && value);
  if (address && osmUrl) {
    const addressLink = el("a", "map-result-address", address, {
      href: osmUrl,
      target: "_blank",
      rel: "noopener noreferrer",
      title: "Klicken, um die Adresse zu kopieren",
    });
    addressLink.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(address);
      } catch (err) {
        console.warn("Adresse konnte nicht kopiert werden:", err);
        return;
      }
      addressLink.classList.add("copied");
      setTimeout(() => addressLink.classList.remove("copied"), 1500);
    });
    links.append(addressLink);
  }
  function showWebsite(url) {
    if (!safeUrl(url)) return false;
    let website;
    try {
      website = new URL(url);
    } catch {
      return false;
    }
    links.append(el("a", "map-result-website", website.hostname.replace(/^www\./, ""), {
      href: website.href,
      target: "_blank",
      rel: "noopener noreferrer",
    }));
    return true;
  }
  async function loadPlaceDetails() {
    const { country, lang } = detectSearchRegion();
    const key = `map:place:v1:${country}:${lang}:${place.placeId || `${place.dataId}:${lat}:${lon}`}`;
    let data = await cacheGet(key);
    if (data === undefined) {
      if (!(await requireVault())) throw new Error("Speicher ist gesperrt.");
      const apiKey = vaultData().searchSettings?.serpApiKey;
      if (!apiKey) throw new Error("SerpApi-API-Key fehlt. Bitte in Einstellungen → Provider hinterlegen.");
      data = await searchSerpApi({ apiKey, engine: "google_maps", place });
      if (!data?.place_results || typeof data.place_results !== "object" || Array.isArray(data.place_results)) {
        throw new Error("SerpApi hat keine gültigen Ortsdetails geliefert.");
      }
      await cachePut(key, data, SEARCH_TTL);
    }
    return data.place_results;
  }
  const hoursBox = el("div", "map-result-hours");
  let hoursNodes = [];
  function renderHours(openState, openingHours, allowLoadButton = true) {
    for (const node of hoursNodes) node.remove();
    hoursNodes = [];
    const list = Array.isArray(openingHours) ? openingHours.filter(Boolean) : [];
    if (list.length) {
      const details = el("details", "map-result-hours-details");
      const summaryText = openState ? `${openState} · Alle Zeiten` : "Öffnungszeiten";
      const summary = el("summary", "map-result-hours-summary", summaryText);
      const ul = el("ul", "map-result-hours-list");
      for (const line of list) ul.append(el("li", "", line));
      details.append(summary, ul);
      hoursNodes.push(details);
      hoursBox.append(details);
      return;
    }
    if (openState) {
      const stateEl = el("span", "map-result-open-state", openState);
      hoursNodes.push(stateEl);
      hoursBox.append(stateEl);
    }
    if (allowLoadButton && (place.placeId || place.dataId)) {
      const button = el("button", "map-result-hours-search", "Öffnungszeiten laden", {
        type: "button",
        title: "Ortsdetails über SerpApi abrufen; eine zusätzliche Suche kann berechnet werden",
      });
      const message = el("span", "map-result-hours-status", "", { role: "status" });
      button.addEventListener("click", async () => {
        button.disabled = true;
        message.textContent = "Öffnungszeiten werden geladen …";
        try {
          const details = await loadPlaceDetails();
          const next = extractOpeningHours(details);
          const nextState = next.openState || openState;
          if (next.openingHours.length) {
            renderHours(nextState, next.openingHours, false);
          } else {
            if (next.openState && next.openState !== openState) {
              renderHours(next.openState, [], false);
              const status = el("span", "map-result-hours-status", "Keine Öffnungszeiten hinterlegt.", { role: "status" });
              hoursNodes.push(status);
              hoursBox.append(status);
            } else {
              message.textContent = "Keine Öffnungszeiten hinterlegt.";
              button.remove();
            }
          }
        } catch (err) {
          message.textContent = `Fehler: ${err.message}`;
          button.disabled = false;
        }
      });
      hoursNodes.push(button, message);
      hoursBox.append(button, message);
    }
  }
  const hasWebsite = showWebsite(place.website);
  renderHours(place.openState ?? "", place.openingHours ?? [], hasWebsite);
  if (!hasWebsite && (place.placeId || place.dataId)) {
    const button = el("button", "map-result-website-search", "Website suchen", {
      type: "button",
      title: "Ortsdetails über SerpApi abrufen; eine zusätzliche Suche kann berechnet werden",
    });
    const message = el("span", "map-result-website-status", "", { role: "status" });
    button.addEventListener("click", async () => {
      button.disabled = true;
      message.textContent = "Website wird gesucht …";
      try {
        const details = await loadPlaceDetails();
        const next = extractOpeningHours(details);
        const nextState = next.openState || place.openState || "";
        const nextHours = next.openingHours.length ? next.openingHours : (place.openingHours ?? []);
        if (nextState || nextHours.length) {
          renderHours(nextState, nextHours, false);
        }
        if (showWebsite(details.website)) {
          button.remove();
          message.textContent = "";
        } else {
          message.textContent = details.website
            ? "Die hinterlegte Website ist ungültig."
            : "Keine Website hinterlegt.";
          button.remove();
        }
      } catch (err) {
        message.textContent = `Fehler: ${err.message}`;
        button.disabled = false;
      }
    });
    links.append(button, message);
  } else if (!hasWebsite && place.serpApiPlace && !place.placeId && !place.dataId) {
    links.append(el("span", "map-result-website-status", "Website-Suche nicht möglich: Orts-ID fehlt."));
  }
  const placeType = Array.isArray(place.type)
    ? place.type.find((value) => typeof value === "string" && value.trim()) ?? "Ort"
    : typeof place.type === "string" && place.type.trim()
      ? place.type
      : "Ort";
  item.append(
    name,
    links,
    hoursBox,
    el("span", "map-result-type", placeType.replaceAll("_", " "))
  );
  return { item, lat, lon, place };
}

function showMapPlaces(places) {
  const rendered = places.map(renderMapPlace).filter(Boolean);
  mapResults.replaceChildren(...rendered.map((entry) => entry.item));
  const instance = ensureMap();
  mapMarkers.clearLayers();
  const points = [];
  for (const { lat, lon, place } of rendered) {
    const marker = L.marker([lat, lon]).addTo(mapMarkers);
    marker.bindPopup(() => createRoutePopup({ ...place, lat, lon }), { maxWidth: 340 });
    points.push([lat, lon]);
  }
  if (points.length) {
    pendingMapBounds = points;
    if (activeView() === "search" && !mapPanel.hidden) {
      requestAnimationFrame(() => {
        instance.invalidateSize();
        if (pendingMapBounds) instance.fitBounds(pendingMapBounds, { padding: [35, 35], maxZoom: 14 });
        pendingMapBounds = null;
      });
    }
  }
  return rendered.length;
}

async function runMapSearch(query) {
  const normalizedQuery = query.replace(/\s+/g, " ").trim();
  const queryKey = `google_maps:${normalizedQuery.toLocaleLowerCase("de")}`;
  if (!normalizedQuery) {
    mapStatus.textContent = "Ort oder Adresse eingeben, um die Karte zu durchsuchen.";
    mapResults.replaceChildren();
    loadedMapQuery = "";
    return;
  }
  if (normalizedQuery.length > MAX_QUERY_CHARS) {
    mapStatus.textContent = "Fehler: Suchbegriff ist zu lang.";
    return;
  }
  if (queryKey === requestedMapQuery || queryKey === loadedMapQuery) return;
  requestedMapQuery = queryKey;
  const request = ++activeMapRequest;
  mapResults.replaceChildren();
  mapStatus.textContent = "Orte werden gesucht …";
  try {
    const data = await fetchSerpApiResults(normalizedQuery, "google_maps");
    if (request !== activeMapRequest) return;
    const places = mapSerpApiResults(data);
    const count = showMapPlaces(places);
    loadedMapQuery = queryKey;
    mapStatus.textContent = count ? `${count} Orte` : "Keine Orte gefunden.";
  } catch (err) {
    if (request === activeMapRequest) mapStatus.textContent = `Fehler: ${err.message}`;
  } finally {
    if (requestedMapQuery === queryKey) requestedMapQuery = "";
  }
}

function applyQuery(query) {
  currentQuery = query.replace(/\s+/g, " ").trim();
  input.value = currentQuery;
  searchProviders.sync(currentQuery);
  const mode = parseSearchMode(currentQuery);
  if (!mode.query && (mode.engine || mode.kind !== "search")) input.value += " ";
  document.body.classList.toggle("has-query", Boolean(currentQuery));
  if (!currentQuery) {
    activeRequest += 1;
    activeImageRequest += 1;
    activeMapRequest += 1;
    results.replaceChildren();
    imageResults.replaceChildren();
    mapResults.replaceChildren();
    statusEl.textContent = "";
    imagesStatus.textContent = "";
    mapStatus.textContent = "";
    imagesPanel.hidden = true;
    mapPanel.hidden = true;
    results.hidden = false;
    statusEl.hidden = false;
    requestedWebQuery = "";
    requestedImageQuery = "";
    requestedMapQuery = "";
    loadedWebQuery = "";
    loadedImageQuery = "";
    loadedMapQuery = "";
    return;
  }
  window.dispatchEvent(new CustomEvent("query-changed", { detail: currentQuery }));
}

function renderCurrentView() {
  if (!currentQuery || activeView() !== "search") return;
  const mode = parseSearchMode(currentQuery);
  imagesPanel.hidden = mode.kind !== "images";
  mapPanel.hidden = mode.kind !== "map";
  results.hidden = mode.kind !== "search";
  statusEl.hidden = mode.kind !== "search";
  if (mode.kind === "images") {
    runImageSearch(mode.query);
  } else if (mode.kind === "map") {
    runMapSearch(mode.query);
    requestAnimationFrame(() => {
      if (!map) return;
      map.invalidateSize();
      if (pendingMapBounds) {
        map.fitBounds(pendingMapBounds, { padding: [35, 35], maxZoom: 14 });
        pendingMapBounds = null;
      }
    });
  } else {
    runSearch(mode.query, mode.engine);
  }
}

function runCurrentQuery() {
  if (!currentQuery) return;
  renderCurrentView();
}

function runFromUrl() {
  applyQuery(new URLSearchParams(location.search).get("q") ?? "");
  document.body.classList.add("search-home");
}

function isReload() {
  return performance.getEntriesByType("navigation")[0]?.type === "reload";
}

function clearQueryOnReload() {
  if (!isReload() || !new URLSearchParams(location.search).has("q")) return;
  const url = new URL(location.href);
  url.searchParams.delete("q");
  history.replaceState(history.state, "", `${url.pathname}${url.search}${url.hash}`);
}

// Erkennt Eingaben wie "example.de", "www.example.com/pfad" oder "https://example.org" (ohne Leerzeichen).
const DOMAIN_PATTERN = /^(?:https?:\/\/)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?:[/?#]\S*)?$/i;

async function openChat(text) {
  if (await showView("chat")) focusChatDraft(text);
}

function domainUrl(query) {
  if (!DOMAIN_PATTERN.test(query)) return null;
  return new URL(/^https?:\/\//i.test(query) ? query : `https://${query}`).href;
}

async function submitSearch(navigateDomains = true) {
  const query = searchProviders.normalize(input.value.trim());
  if (!query) return;
  const chat = query.match(/^@chat(?:\s+|$)/i);
  if (chat) {
    await openChat(query.slice(chat[0].length).trim());
    return;
  }
  const url = navigateDomains ? domainUrl(query) : null;
  if (url) {
    location.href = url;
    return;
  }
  history.pushState(null, "", `/?q=${encodeURIComponent(query)}`);
  applyQuery(query);
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  await submitSearch();
});

window.addEventListener("popstate", runFromUrl);
window.addEventListener("languagechange", () => {
  searchProviders.close();
  applySearchLanguage();
});
window.addEventListener("query-changed", runCurrentQuery);
window.addEventListener("view-changed", renderCurrentView);
window.addEventListener("vault-changed", () => {
  suggestionsCache.clear();
  searchProviders.close();
});
window.addEventListener("search-provider-selected", async (event) => {
  const { provider, text } = event.detail;
  if (!(await showView("search"))) return;
  input.value = provider === "suche" ? text : `@${provider} ${text}`.trimEnd();
  if (provider !== "suche" && !text) input.value += " ";
  searchProviders.sync(input.value);
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
});

cacheCleanup();
initSettings();
initChat();
clearQueryOnReload();
requireVault().then(async (unlocked) => {
  const joined = unlocked ? await joinSharedChatFromUrl() : false;
  runFromUrl();
  if (!unlocked || !isReload() || joined) return;
  const previousView = savedView();
  if (!previousView || previousView === "search") return;
  showView(previousView);
});
