const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");

function vaultContext(records = new Map(), sessionEntries = new Map()) {
  const source = fs.readFileSync("src/vault.js", "utf8")
    .replace(/^import .*;\n/gm, "")
    .replace(/^export /gm, "");
  const context = vm.createContext({
    TextEncoder,
    TextDecoder,
    crypto: webcrypto,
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
    /Wortfolge beginnt nicht mit OSY2/
  );
});

test("vault session restores after reload without another password prompt", async () => {
  const records = new Map();
  const sessionEntries = new Map();
  const firstPage = vaultContext(records, sessionEntries);
  await vm.runInContext('createVault("test-password")', firstPage);

  const reloadedPage = vaultContext(records, sessionEntries);
  assert.equal(await vm.runInContext("restoreVault()", reloadedPage), true);
  assert.equal(vm.runInContext("vaultData().providers.length", reloadedPage), 4);
});
