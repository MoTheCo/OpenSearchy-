import { deleteRecord, readRecord, writeRecord } from "/js/store.js";

const STORAGE_KEY = "opensearchy.vault";
const SESSION_KEY = "opensearchy.session";
const RECORD_NAME = "vault";
const FORMAT = "opensearchy-vault";
const VERSION = 1;
const ITERATIONS = 600000;
const DEFAULT_PROVIDERS = [
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1" },
  { id: "mistral", name: "Mistral", baseUrl: "https://api.mistral.ai/v1" },
  { id: "groq", name: "Groq", baseUrl: "https://api.groq.com/openai/v1" },
  { id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
];
const WORD_PREFIXES = [
  "abend", "ahorn", "amber", "atlas", "blau", "bogen", "brise", "buche",
  "dawn", "diamant", "ebbe", "eiche", "falke", "feder", "feuer", "fluss",
  "gold", "gruen", "hafen", "herbst", "insel", "jasmin", "komet", "licht",
  "mond", "nebel", "ocean", "perle", "regen", "silber", "sonne", "winter",
];
const WORD_SUFFIXES = [
  "adler", "allee", "anker", "apfel", "bach", "baum", "berg", "birke",
  "blume", "bote", "bruecke", "bucht", "dohle", "dorf", "duene", "farn",
  "feld", "fels", "fichte", "flamme", "garten", "glanz", "glocke", "hain",
  "himmel", "horn", "igel", "kette", "kiesel", "klang", "korn", "krone",
  "lilie", "loewe", "luft", "mauer", "meer", "moos", "nacht", "nest",
  "pfad", "quelle", "rose", "sand", "schale", "schiff", "schnee", "see",
  "stern", "stein", "tal", "tanne", "teich", "turm", "ufer", "wald",
  "welle", "wiese", "wind", "wolke", "wurzel", "zeit", "zelt", "zweig",
];
const WORDS = WORD_PREFIXES.flatMap((prefix) => WORD_SUFFIXES.map((suffix) => `${prefix}-${suffix}`));
const WORD_INDEX = new Map(WORDS.map((word, index) => [word, index]));
const WORD_BACKUP_MAGIC = "OSY2";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let session = null;
let data = null;
// Verschlüsselter Vault wie er auf dem Gerät liegt; null, solange keiner existiert.
let stored = null;
let storeReady = null;
let writeQueue = Promise.resolve();

function toBase64(bytes) {
  return btoa(String.fromCharCode(...bytes));
}

function fromBase64(text) {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

function emptyData() {
  return {
    providers: [],
    prompts: [],
    agents: [],
    chat: { history: [], transcript: [], sources: null },
    chats: [],
    chatPreferences: { target: null, recent: [] },
    searchSettings: { serpApiKey: "" },
  };
}

async function deriveRaw(password, salt, iterations) {
  const material = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, material, 256);
  return new Uint8Array(bits);
}

function aesKey(raw) {
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function newSession(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const raw = await deriveRaw(password, salt, ITERATIONS);
  return { key: await aesKey(raw), raw, salt, iterations: ITERATIONS };
}

// Hält den abgeleiteten Schlüssel für den Tab, bis er geschlossen wird (sessionStorage).
function saveSession() {
  if (!session) return;
  sessionStorage.setItem(
    SESSION_KEY,
    JSON.stringify({ raw: toBase64(session.raw), salt: toBase64(session.salt), iterations: session.iterations })
  );
}

async function seal() {
  if (!session || !data) throw new Error("Vault ist gesperrt.");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    session.key,
    encoder.encode(JSON.stringify(data))
  );
  return JSON.stringify({
    format: FORMAT,
    version: VERSION,
    kdf: { name: "PBKDF2", hash: "SHA-256", iterations: session.iterations, salt: toBase64(session.salt) },
    cipher: { name: "AES-GCM", iv: toBase64(iv) },
    data: toBase64(new Uint8Array(cipher)),
  });
}

async function openEnvelope(text, password) {
  if (!text) throw new Error("Kein Speicher vorhanden.");
  let envelope;
  try {
    envelope = JSON.parse(text);
  } catch {
    throw new Error("Datei ist kein gültiger Vault.");
  }
  if (envelope.format !== FORMAT || envelope.version !== VERSION) {
    throw new Error("Unbekanntes Vault-Format.");
  }

  const salt = fromBase64(envelope.kdf.salt);
  const raw = await deriveRaw(password, salt, envelope.kdf.iterations);
  const key = await aesKey(raw);
  let plain;
  try {
    plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(envelope.cipher.iv) },
      key,
      fromBase64(envelope.data)
    );
  } catch {
    throw new Error("Master-Passwort falsch oder Daten beschädigt.");
  }
  return {
    session: { key, raw, salt, iterations: envelope.kdf.iterations },
    data: { ...emptyData(), ...JSON.parse(decoder.decode(plain)) },
  };
}

async function persist() {
  const write = writeQueue.then(async () => {
    stored = await seal();
    await writeRecord(RECORD_NAME, stored);
  });
  writeQueue = write.catch(() => {});
  return write;
}

// Lädt den verschlüsselten Vault vom Gerät; übernimmt einen älteren Vault aus dem Browser-Speicher.
function loadVaultStore() {
  storeReady ??= (async () => {
    stored = await readRecord(RECORD_NAME);
    const legacy = localStorage.getItem(STORAGE_KEY);
    if (stored === null && legacy !== null) {
      await writeRecord(RECORD_NAME, legacy);
      stored = legacy;
      localStorage.removeItem(STORAGE_KEY);
    }
  })();
  return storeReady;
}

export function hasStoredVault() {
  return stored !== null;
}

export function isUnlocked() {
  return data !== null;
}

export function vaultData() {
  return data;
}

export async function exportVaultWords() {
  if (!data) throw new Error("Vault ist gesperrt.");
  const payload = encoder.encode(JSON.stringify(data));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", payload));
  const packet = new Uint8Array(4 + 4 + digest.length + payload.length);
  packet.set(encoder.encode(WORD_BACKUP_MAGIC), 0);
  new DataView(packet.buffer).setUint32(4, payload.length, false);
  packet.set(digest, 8);
  packet.set(payload, 8 + digest.length);

  const tokens = [];
  let accumulator = 0;
  let bits = 0;
  for (const byte of packet) {
    accumulator = accumulator * 256 + byte;
    bits += 8;
    while (bits >= 11) {
      bits -= 11;
      const index = Math.floor(accumulator / 2 ** bits);
      tokens.push(WORDS[index]);
      accumulator %= 2 ** bits;
    }
  }
  if (bits) tokens.push(WORDS[accumulator * 2 ** (11 - bits)]);
  return `${WORD_BACKUP_MAGIC}\n${tokens.join(" ")}`;
}

export async function decodeVaultWords(text) {
  const normalized = text.trim().toLowerCase().split(/\s+/);
  const magic = normalized.shift()?.toUpperCase();
  if (magic !== WORD_BACKUP_MAGIC) {
    throw new Error("Die Wortfolge beginnt nicht mit OSY2.");
  }
  if (!normalized.length) throw new Error("Die Wortfolge enthält keine Backup-Daten.");

  const bytes = [];
  let accumulator = 0;
  let bits = 0;
  for (const token of normalized) {
    const index = WORD_INDEX.get(token);
    if (index === undefined) throw new Error(`Unbekanntes Wort: „${token}“.`);
    accumulator = accumulator * 2048 + index;
    bits += 11;
    while (bits >= 8) {
      bits -= 8;
      bytes.push(Math.floor(accumulator / 2 ** bits));
      accumulator %= 2 ** bits;
    }
  }

  const packet = new Uint8Array(bytes);
  if (packet.length < 40 || decoder.decode(packet.slice(0, 4)) !== magic) {
    throw new Error("Die Wortfolge ist beschädigt oder unvollständig.");
  }
  const length = new DataView(packet.buffer, packet.byteOffset).getUint32(4, false);
  if (length <= 0 || packet.length < 40 + length) {
    throw new Error("Die Wortfolge ist beschädigt oder unvollständig.");
  }
  const payload = packet.slice(40, 40 + length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", payload));
  const expected = packet.slice(8, 40);
  if (digest.some((byte, index) => byte !== expected[index])) {
    throw new Error("Prüfsumme der Wortfolge stimmt nicht. Bitte die Wörter vollständig und unverändert übernehmen.");
  }
  return { magic, payload: decoder.decode(payload) };
}

export async function importVaultWords(words, password) {
  if (password.length < 8) throw new Error("Das neue Master-Passwort muss mindestens 8 Zeichen lang sein.");
  const { payload } = await decodeVaultWords(words);
  let restored;
  try {
    restored = JSON.parse(payload);
  } catch {
    throw new Error("Die Wortfolge enthält keinen gültigen OpenSearchy-Vault.");
  }
  if (restored?.format === FORMAT) {
    throw new Error("Verschlüsselte Vault-Dateien können nicht als Wort-Backup importiert werden.");
  }
  const nextSession = await newSession(password);
  const nextData = withDefaultProviders(restored);
  const previousSession = session;
  const previousData = data;
  const previousStored = stored;
  session = nextSession;
  data = nextData;
  try {
    await persist();
    saveSession();
  } catch (err) {
    session = previousSession;
    data = previousData;
    stored = previousStored;
    throw new Error(`Wort-Backup konnte nicht gespeichert werden: ${err.message}`);
  }
}

export async function createVault(password) {
  session = await newSession(password);
  data = { ...emptyData(), providers: DEFAULT_PROVIDERS.map((provider) => ({ ...provider })) };
  await persist();
  saveSession();
}

export async function unlockVault(password) {
  await loadVaultStore();
  const opened = await openEnvelope(stored, password);
  session = opened.session;
  data = withDefaultProviders(opened.data);
  saveSession();
}

function withDefaultProviders(current) {
  const base = emptyData();
  const merged = {
    ...base,
    ...(current && typeof current === "object" && !Array.isArray(current) ? current : {}),
    providers: Array.isArray(current?.providers) ? current.providers : base.providers,
    prompts: Array.isArray(current?.prompts) ? current.prompts : base.prompts,
    agents: Array.isArray(current?.agents) ? current.agents : base.agents,
    chats: Array.isArray(current?.chats) ? current.chats : base.chats,
    chat: { ...base.chat, ...(current?.chat ?? {}) },
    chatPreferences: { ...base.chatPreferences, ...(current?.chatPreferences ?? {}) },
    searchSettings: {
      ...base.searchSettings,
      ...(typeof current?.searchSettings?.serpApiKey === "string"
        ? { serpApiKey: current.searchSettings.serpApiKey }
        : {}),
    },
  };
  merged.providers = merged.providers.filter((provider) => provider.id !== "perplexity");
  const existingIds = new Set(merged.providers.map((provider) => provider.id));
  for (const provider of DEFAULT_PROVIDERS) {
    if (!existingIds.has(provider.id)) merged.providers.unshift({ ...provider });
  }
  return merged;
}

// Stellt die Sitzung aus sessionStorage wieder her, ohne erneut nach dem Passwort zu fragen.
export async function restoreVault() {
  if (session) return true;
  await loadVaultStore();
  const saved = sessionStorage.getItem(SESSION_KEY);
  if (!saved || stored === null) return false;
  try {
    const savedSession = JSON.parse(saved);
    const raw = fromBase64(savedSession.raw);
    const key = await aesKey(raw);
    const envelope = JSON.parse(stored);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(envelope.cipher.iv) },
      key,
      fromBase64(envelope.data)
    );
    session = { key, raw, salt: fromBase64(savedSession.salt), iterations: savedSession.iterations };
    data = withDefaultProviders(JSON.parse(decoder.decode(plain)));
    return true;
  } catch {
    sessionStorage.removeItem(SESSION_KEY);
    return false;
  }
}

export async function saveVault() {
  await persist();
}

export async function changePassword(password) {
  session = await newSession(password);
  await persist();
  saveSession();
}

export function lockVault() {
  session = null;
  data = null;
  sessionStorage.removeItem(SESSION_KEY);
}

export async function forgetVault() {
  await deleteRecord(RECORD_NAME);
  stored = null;
  storeReady = Promise.resolve();
  lockVault();
}
