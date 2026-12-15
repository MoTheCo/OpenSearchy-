import { deleteRecord, readRecord, writeRecord } from "/js/store.js";

const STORAGE_KEY = "opensearchy.vault";
const SESSION_KEY = "opensearchy.session";
const RECORD_NAME = "vault";
const FORMAT = "opensearchy-vault";
const VERSION = 2;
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
const WORD_BACKUP_MAGIC = "OSY3";
const LEGACY_WORD_BACKUP_MAGIC = "OSY2";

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

async function localKemRequest(path, payload) {
  const response = await fetch(path, {
    method: "POST",
    headers: payload ? { "Content-Type": "application/json" } : {},
    ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message ?? `ML-KEM-Fehler (HTTP ${response.status}).`);
  return result;
}

export async function generateKemKeypair() {
  const result = await localKemRequest("/api/crypto/mlkem/keygen");
  return { publicKey: fromBase64(result.publicKey), privateSeed: fromBase64(result.privateSeed) };
}

export async function encapsulateKem(publicKey) {
  const result = await localKemRequest("/api/crypto/mlkem/encapsulate", { public_key: toBase64(publicKey) });
  return { ciphertext: fromBase64(result.ciphertext), sharedSecret: fromBase64(result.sharedSecret) };
}

export async function decapsulateKem(privateSeed, ciphertext) {
  const result = await localKemRequest("/api/crypto/mlkem/decapsulate", {
    private_seed: toBase64(privateSeed),
    ciphertext: toBase64(ciphertext),
  });
  return fromBase64(result.sharedSecret);
}

async function deriveVaultKey(raw, sharedSecret, salt) {
  const input = new Uint8Array(raw.length + sharedSecret.length);
  input.set(raw);
  input.set(sharedSecret, raw.length);
  try {
    const material = await crypto.subtle.importKey("raw", input, "HKDF", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: encoder.encode("OpenSearchy vault v2 AES-256-GCM") },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  } finally {
    input.fill(0);
    sharedSecret.fill(0);
  }
}

async function newSession(password, keys = null) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const raw = await deriveRaw(password, salt, ITERATIONS);
  const kem = keys ?? await generateKemKeypair();
  return {
    key: await aesKey(raw),
    raw,
    salt,
    iterations: ITERATIONS,
    kemPublicKey: kem.publicKey,
    kemPrivateSeed: kem.privateSeed,
  };
}

// Hält den abgeleiteten Schlüssel für den Tab, bis er geschlossen wird (sessionStorage).
function saveSession() {
  if (!session) return;
  sessionStorage.setItem(
    SESSION_KEY,
    JSON.stringify({
      raw: toBase64(session.raw),
      salt: toBase64(session.salt),
      iterations: session.iterations,
      kemPublicKey: session.kemPublicKey ? toBase64(session.kemPublicKey) : null,
      kemPrivateSeed: session.kemPrivateSeed ? toBase64(session.kemPrivateSeed) : null,
    })
  );
}

async function seal() {
  if (!session || !data) throw new Error("Vault ist gesperrt.");
  if (!session.kemPublicKey || !session.kemPrivateSeed) throw new Error("ML-KEM-Schlüssel fehlen.");
  const kem = await encapsulateKem(session.kemPublicKey);
  const contentKey = await deriveVaultKey(session.raw, kem.sharedSecret, session.salt);
  const privateIv = crypto.getRandomValues(new Uint8Array(12));
  const wrappedPrivateSeed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: privateIv },
    session.key,
    session.kemPrivateSeed
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    contentKey,
    encoder.encode(JSON.stringify(data))
  );
  return JSON.stringify({
    format: FORMAT,
    version: VERSION,
    kdf: { name: "PBKDF2", hash: "SHA-256", iterations: session.iterations, salt: toBase64(session.salt) },
    kem: {
      name: "ML-KEM-768",
      publicKey: toBase64(session.kemPublicKey),
      ciphertext: toBase64(kem.ciphertext),
      privateKeyIv: toBase64(privateIv),
      wrappedPrivateKey: toBase64(new Uint8Array(wrappedPrivateSeed)),
    },
    cipher: { name: "AES-GCM", iv: toBase64(iv) },
    data: toBase64(new Uint8Array(cipher)),
  });
}

async function openEnvelope(text, password, savedSession = null) {
  if (!text) throw new Error("Kein Speicher vorhanden.");
  let envelope;
  try {
    envelope = JSON.parse(text);
  } catch {
    throw new Error("Datei ist kein gültiger Vault.");
  }
  if (envelope.format !== FORMAT || ![1, VERSION].includes(envelope.version)) {
    throw new Error("Unbekanntes Vault-Format.");
  }

  const salt = fromBase64(envelope.kdf.salt);
  const iterations = envelope.kdf.iterations;
  if (!Number.isSafeInteger(iterations) || iterations < 100_000 || iterations > 2_000_000) {
    throw new Error("Ungültige Passwortableitung im Vault.");
  }
  const raw = savedSession?.raw ?? await deriveRaw(password, salt, iterations);
  const key = await aesKey(raw);
  let plain;
  try {
    let contentKey = key;
    let kemPublicKey = null;
    let kemPrivateSeed = null;
    if (envelope.version === VERSION) {
      if (envelope.kem?.name !== "ML-KEM-768") throw new Error("Unbekanntes ML-KEM-Format.");
      kemPublicKey = fromBase64(envelope.kem.publicKey);
      if (savedSession?.kemPrivateSeed && savedSession.kemPublicKey
        && toBase64(savedSession.kemPublicKey) === envelope.kem.publicKey) {
        kemPrivateSeed = savedSession.kemPrivateSeed;
      } else {
        kemPrivateSeed = new Uint8Array(await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: fromBase64(envelope.kem.privateKeyIv) },
          key,
          fromBase64(envelope.kem.wrappedPrivateKey)
        ));
      }
      const sharedSecret = await decapsulateKem(kemPrivateSeed, fromBase64(envelope.kem.ciphertext));
      contentKey = await deriveVaultKey(raw, sharedSecret, salt);
    }
    plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(envelope.cipher.iv) },
      contentKey,
      fromBase64(envelope.data)
    );
    return {
      session: { key, raw, salt, iterations, kemPublicKey, kemPrivateSeed },
      data: { ...emptyData(), ...JSON.parse(decoder.decode(plain)) },
    };
  } catch {
    throw new Error("Master-Passwort falsch, ML-KEM-Dienst nicht erreichbar oder Daten beschädigt.");
  }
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
  if (!data || !session) throw new Error("Vault ist gesperrt.");
  const payload = encoder.encode(await seal());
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
  if (![WORD_BACKUP_MAGIC, LEGACY_WORD_BACKUP_MAGIC].includes(magic)) {
    throw new Error("Die Wortfolge beginnt weder mit OSY2 noch mit OSY3.");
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

export async function importVaultWords(words, password, backupPassword = password) {
  if (password.length < 8) throw new Error("Das neue Master-Passwort muss mindestens 8 Zeichen lang sein.");
  const backup = await decodeVaultWords(words);
  let restored;
  let kemKeys = null;
  if (backup.magic === WORD_BACKUP_MAGIC) {
    if (!backupPassword) throw new Error("Das Backup-Master-Passwort ist erforderlich.");
    const opened = await openEnvelope(backup.payload, backupPassword);
    if (!opened.session.kemPrivateSeed) throw new Error("Das verschlüsselte Backup enthält keinen ML-KEM-Schlüssel.");
    restored = opened.data;
    kemKeys = {
      publicKey: opened.session.kemPublicKey,
      privateSeed: opened.session.kemPrivateSeed,
    };
  } else {
    try {
      restored = JSON.parse(backup.payload);
    } catch {
      throw new Error("Die Wortfolge enthält keinen gültigen OpenSearchy-Vault.");
    }
    if (restored?.format === FORMAT) {
      throw new Error("Verschlüsselte Vault-Dateien können nicht als OSY2-Wort-Backup importiert werden.");
    }
  }
  const nextSession = await newSession(password, kemKeys);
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
  if (!session.kemPrivateSeed) {
    const legacySession = session;
    const legacyData = data;
    const legacyStored = stored;
    try {
      session = await newSession(password);
      await persist();
    } catch (error) {
      session = legacySession;
      data = legacyData;
      stored = legacyStored;
      throw new Error(`Alter Vault konnte nicht auf ML-KEM migriert werden: ${error.message}`);
    }
  }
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
    const opened = await openEnvelope(stored, null, {
      raw: fromBase64(savedSession.raw),
      salt: fromBase64(savedSession.salt),
      iterations: savedSession.iterations,
      kemPublicKey: savedSession.kemPublicKey ? fromBase64(savedSession.kemPublicKey) : null,
      kemPrivateSeed: savedSession.kemPrivateSeed ? fromBase64(savedSession.kemPrivateSeed) : null,
    });
    if (!opened.session.kemPrivateSeed) {
      sessionStorage.removeItem(SESSION_KEY);
      return false;
    }
    session = opened.session;
    data = withDefaultProviders(opened.data);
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
  session = await newSession(password, {
    publicKey: session.kemPublicKey,
    privateSeed: session.kemPrivateSeed,
  });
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
