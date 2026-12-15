const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { createHash, webcrypto } = require("node:crypto");

function peerContext() {
  const source = fs.readFileSync("src/peer-chat.js", "utf8")
    .replace(/^import .*;\n/gm, "")
    .replace(/^export /gm, "");
  const keys = new Map();
  const encode = (bytes) => Buffer.from(bytes).toString("base64");
  const decode = (text) => new Uint8Array(Buffer.from(text, "base64"));
  const response = (value) => ({ ok: true, json: async () => value });
  const request = async (path, payload) => {
    const result = await fetch(path, payload ? { body: JSON.stringify(payload) } : {});
    if (!result.ok) throw new Error("ML-KEM test service failed");
    return result.json();
  };
  const generateKemKeypair = async () => {
    const result = await request("/api/crypto/mlkem/keygen");
    return { publicKey: decode(result.publicKey), privateSeed: decode(result.privateSeed) };
  };
  const encapsulateKem = async (publicKey) => {
    const result = await request("/api/crypto/mlkem/encapsulate", { public_key: encode(publicKey) });
    return { ciphertext: decode(result.ciphertext), sharedSecret: decode(result.sharedSecret) };
  };
  const decapsulateKem = async (privateSeed, ciphertext) => {
    const result = await request("/api/crypto/mlkem/decapsulate", {
      private_seed: encode(privateSeed),
      ciphertext: encode(ciphertext),
    });
    return decode(result.sharedSecret);
  };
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
    generateKemKeypair,
    encapsulateKem,
    decapsulateKem,
  });
  vm.runInContext(source, context);
  return context;
}

class FakeChannel {
  constructor() {
    this.readyState = "connecting";
    this.listeners = new Map();
    this.sent = [];
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  send(data) {
    this.sent.push(data);
    queueMicrotask(() => {
      for (const listener of this.peer.listeners.get("message") ?? []) listener({ data });
    });
  }

  open() {
    this.readyState = "open";
    for (const listener of this.listeners.get("open") ?? []) listener();
  }
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Timed out waiting for peer-chat event");
}

test("peer chat uses ML-KEM keys and encrypts chat payloads without plaintext fallback", async () => {
  const context = peerContext();
  const eventsA = [];
  const eventsB = [];
  const roomA = vm.runInContext(
    `new PeerChatRoom({ roomId: "room-id", token: "token", peerId: "a", name: "A", onEvent: (event) => globalThis.eventsA.push(event) })`,
    Object.assign(context, { eventsA })
  );
  const roomB = vm.runInContext(
    `new PeerChatRoom({ roomId: "room-id", token: "token", peerId: "b", name: "B", onEvent: (event) => globalThis.eventsB.push(event) })`,
    Object.assign(context, { eventsB })
  );
  const channelA = new FakeChannel();
  const channelB = new FakeChannel();
  channelA.peer = channelB;
  channelB.peer = channelA;
  roomA.attachChannel("b", channelA);
  roomB.attachChannel("a", channelB);
  channelA.open();
  channelB.open();

  await waitFor(() => eventsA.some((event) => event.type === "peer-secure")
    && eventsB.some((event) => event.type === "peer-secure"));
  const chatEvent = { id: "message-1", text: "private message", senderId: "a" };
  roomA.sendChat(chatEvent);
  await waitFor(() => roomB.events.has("message-1"));

  assert.equal(roomB.events.get("message-1").text, "private message");
  assert.ok(channelA.sent.some((packet) => JSON.parse(packet).kind === "kem-init"));
  assert.ok(channelB.sent.some((packet) => JSON.parse(packet).kind === "kem-response"));
  assert.ok(channelA.sent.some((packet) => JSON.parse(packet).kind === "encrypted"));
  assert.equal(channelA.sent.concat(channelB.sent).some((packet) => packet.includes("private message")), false);

  channelA.send(JSON.stringify({ kind: "chat", event: { id: "plaintext", text: "not encrypted" } }));
  await waitFor(() => eventsB.some((event) => event.type === "error"));
  assert.equal(roomB.events.has("plaintext"), false);
});
