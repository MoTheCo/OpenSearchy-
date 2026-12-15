const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { createHash, webcrypto } = require("node:crypto");
const testKeys = new Map();

function vaultContext(records = new Map(), sessionEntries = new Map()) {
  const source = fs.readFileSync("src/vault.js", "utf8")
    .replace(/^import .*;\n/gm, "")
    .replace(/^export /gm, "");
  const keys = testKeys;
  const encode = (bytes) => Buffer.from(bytes).toString("base64");
  const decode = (text) => new Uint8Array(Buffer.from(text, "base64"));
  const response = (value) => ({ ok: true, json: async () => value });
  const fetch = async (path, options = {}) => {
    const request = options.body ? JSON.parse(options.body) : {};
    if (path.endsWith("/keygen")) {
      const publicKey = webcrypto.getRandomValues(new Uint8Array(1184));
      const privateSeed = webcrypto.getRandomValues(new Uint8Array(64));
      keys.set(encode(privateSeed), publicKey);
      return response({ publicKey: encode(publicKey), privateSeed: encode(privateSeed) });
    }
    if (path.endsWith("/encapsulate")) {
      const publicKey = decode(request.public_key);
      const ciphertext = webcrypto.getRandomValues(new Uint8Array(1088));
      const sharedSecret = createHash("sha256")
        .update(Buffer.concat([Buffer.from(publicKey), Buffer.from(ciphertext)]))
        .digest();
      return response({ ciphertext: encode(ciphertext), sharedSecret: encode(sharedSecret) });
    }
    if (path.endsWith("/decapsulate")) {
      const publicKey = keys.get(request.private_seed);
      if (!publicKey) return { ok: false, json: async () => ({ error: { message: "Invalid key" } }) };
      const ciphertext = decode(request.ciphertext);
      const sharedSecret = createHash("sha256")
        .update(Buffer.concat([Buffer.from(publicKey), Buffer.from(ciphertext)]))
        .digest();
      return response({ sharedSecret: encode(sharedSecret) });
    }
    throw new Error(`Unexpected request: ${path}`);
  };
  const context = vm.createContext({
    TextEncoder,
    TextDecoder,
    crypto: webcrypto,
    fetch,
    btoa,
    atob,
    readRecord: async (name) => records.get(name) ?? null,
    writeRecord: async (name, value) => records.set(name, value),
    deleteRecord: async (name) => records.delete(name),
    localStorage: {
      getItem: () => null,
      removeItem: () => {},
    },
    sessionStorage: {
      getItem: (key) => sessionEntries.get(key) ?? null,
      setItem: (key, value) => sessionEntries.set(key, value),
      removeItem: (key) => sessionEntries.delete(key),
    },
  });
  vm.runInContext(source, context);
  return context;
}

test("word backup decoder rejects the removed OSY1 format", async () => {
  const context = vaultContext();
  await assert.rejects(
    vm.runInContext('decodeVaultWords("OSY1 some-words")', context),
    /Wortfolge beginnt weder mit OSY2 noch mit OSY3/
  );
});

test("vault session restores after reload without another password prompt", async () => {
  const records = new Map();
  const sessionEntries = new Map();
  const firstPage = vaultContext(records, sessionEntries);
  await vm.runInContext('createVault("test-password")', firstPage);
  assert.equal(JSON.parse(records.get("vault")).version, 2);

  const reloadedPage = vaultContext(records, sessionEntries);
  assert.equal(await vm.runInContext("restoreVault()", reloadedPage), true);
  assert.equal(vm.runInContext("vaultData().providers.length", reloadedPage), 4);
});

test("OSY3 backups encrypt vault data and restore it with the backup password", async () => {
  const firstPage = vaultContext();
  await vm.runInContext('createVault("backup-password")', firstPage);
  vm.runInContext('vaultData().providers[0].apiKey = "do-not-export-this"', firstPage);
  const words = await vm.runInContext("exportVaultWords()", firstPage);
  assert.match(words, /^OSY3\n/);
  assert.equal(words.includes("do-not-export-this"), false);

  const restoredPage = vaultContext();
  await vm.runInContext(
    `importVaultWords(${JSON.stringify(words)}, "new-password", "backup-password")`,
    restoredPage
  );
  assert.equal(vm.runInContext("vaultData().providers[0].apiKey", restoredPage), "do-not-export-this");
  await assert.rejects(
    vm.runInContext(
      `importVaultWords(${JSON.stringify(words)}, "new-password", "wrong-password")`,
      vaultContext()
    ),
    /Master-Passwort falsch/
  );
});

test("legacy PBKDF2 vaults migrate to the ML-KEM envelope on unlock", async () => {
  const records = new Map();
  const password = "legacy-password";
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const material = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await webcrypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 600000, hash: "SHA-256" },
    material,
    256
  );
  const key = await webcrypto.subtle.importKey("raw", bits, { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const payload = JSON.stringify({ providers: [], prompts: [], agents: [] });
  const cipher = await webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(payload));
  records.set("vault", JSON.stringify({
    format: "opensearchy-vault",
    version: 1,
    kdf: { name: "PBKDF2", hash: "SHA-256", iterations: 600000, salt: Buffer.from(salt).toString("base64") },
    cipher: { name: "AES-GCM", iv: Buffer.from(iv).toString("base64") },
    data: Buffer.from(cipher).toString("base64"),
  }));
  const context = vaultContext(records);
  await vm.runInContext(`unlockVault(${JSON.stringify(password)})`, context);
  assert.equal(JSON.parse(records.get("vault")).version, 2);
  assert.equal(vm.runInContext("vaultData().providers.length", context), 4);
});
