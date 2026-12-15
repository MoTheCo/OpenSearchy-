import { decapsulateKem, encapsulateKem, generateKemKeypair } from "/js/vault.js";

const ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64(bytes) {
  return btoa(String.fromCharCode(...bytes));
}

function fromBase64(text) {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

async function derivePeerKey(sharedSecret, salt, context) {
  try {
    const material = await crypto.subtle.importKey("raw", sharedSecret, "HKDF", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: encoder.encode(context) },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  } finally {
    sharedSecret.fill(0);
  }
}

export class PeerChatRoom {
  constructor({ roomId, token, peerId = crypto.randomUUID(), name, onEvent = () => {} }) {
    this.roomId = roomId;
    this.token = token;
    this.peerId = peerId;
    this.name = name;
    this.onEvent = onEvent;
    this.socket = null;
    this.peers = new Map();
    this.channels = new Map();
    this.cryptoKeys = new Map();
    this.handshakes = new Map();
    this.events = new Map();
    this.pendingCandidates = new Map();
  }

  connect(create = false) {
    const url = new URL(`/api/chat/rooms/${encodeURIComponent(this.roomId)}/signal`, location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    this.socket = new WebSocket(url);
    this.socket.addEventListener("open", () => {
      this.socket.send(JSON.stringify({
        type: create ? "create" : "join",
        token: this.token,
        peerId: this.peerId,
        name: this.name,
      }));
    });
    this.socket.addEventListener("message", (event) => this.receiveSignal(JSON.parse(event.data)));
    this.socket.addEventListener("close", () => this.onEvent({ type: "closed" }));
    this.socket.addEventListener("error", () => this.onEvent({ type: "error", message: "Die Verbindung zum Signalisierungsserver ist fehlgeschlagen." }));
    this.onEvent({ type: "connecting" });
    return this;
  }

  receiveSignal(message) {
    if (message.type !== "signal") {
      if (message.type === "peer-joined") {
        for (const peer of message.participants ?? []) {
          if (peer.peerId !== this.peerId) this.connectPeer(peer.peerId);
        }
      } else if (message.type === "peer-left") {
        this.closePeer(message.peerId);
      }
      this.onEvent(message);
      return;
    }

    const peerId = message.from;
    const peer = this.connectPeer(peerId);
    const data = message.data;
    if (data.description?.type === "offer") {
      peer.setRemoteDescription(data.description)
        .then(() => this.flushCandidates(peerId, peer))
        .then(() => peer.createAnswer())
        .then((answer) => peer.setLocalDescription(answer))
        .then(() => this.signal(peerId, { description: peer.localDescription }))
        .catch((error) => this.onEvent({ type: "error", message: error.message }));
    } else if (data.description?.type === "answer") {
      peer.setRemoteDescription(data.description)
        .then(() => this.flushCandidates(peerId, peer))
        .catch((error) => this.onEvent({ type: "error", message: error.message }));
    } else if (data.candidate) {
      if (peer.remoteDescription) {
        peer.addIceCandidate(data.candidate).catch((error) => this.onEvent({ type: "error", message: error.message }));
      } else {
        const candidates = this.pendingCandidates.get(peerId) ?? [];
        candidates.push(data.candidate);
        this.pendingCandidates.set(peerId, candidates);
      }
    }
  }

  connectPeer(peerId) {
    if (this.peers.has(peerId)) return this.peers.get(peerId);
    const peer = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.peers.set(peerId, peer);
    peer.addEventListener("icecandidate", ({ candidate }) => {
      if (candidate) this.signal(peerId, { candidate });
    });
    peer.addEventListener("datachannel", ({ channel }) => this.attachChannel(peerId, channel));
    if (this.peerId < peerId) {
      const channel = peer.createDataChannel("opensearchy-chat");
      this.attachChannel(peerId, channel);
      peer.createOffer()
        .then((offer) => peer.setLocalDescription(offer))
        .then(() => this.signal(peerId, { description: peer.localDescription }))
        .catch((error) => this.onEvent({ type: "error", message: error.message }));
    }
    return peer;
  }

  attachChannel(peerId, channel) {
    this.channels.set(peerId, channel);
    channel.addEventListener("open", () => {
      this.onEvent({ type: "peer-connected", peerId });
      if (this.peerId < peerId) {
        this.startHandshake(peerId).catch((error) => {
          this.onEvent({ type: "error", message: `ML-KEM-Schlüsselaustausch fehlgeschlagen: ${error.message}` });
        });
      }
    });
    channel.addEventListener("close", () => this.onEvent({ type: "peer-disconnected", peerId }));
    channel.addEventListener("message", (event) => {
      this.receivePacket(peerId, event.data).catch((error) => {
        this.onEvent({ type: "error", message: `Verschlüsselte Gruppenchat-Nachricht konnte nicht verarbeitet werden: ${error.message}` });
      });
    });
  }

  async startHandshake(peerId) {
    if (this.handshakes.has(peerId) || this.cryptoKeys.has(peerId)) return;
    const channel = this.channels.get(peerId);
    if (channel?.readyState !== "open") return;
    const keypair = await generateKemKeypair();
    const salt = crypto.getRandomValues(new Uint8Array(32));
    this.handshakes.set(peerId, { privateSeed: keypair.privateSeed, salt });
    channel.send(JSON.stringify({
      kind: "kem-init",
      publicKey: toBase64(keypair.publicKey),
      salt: toBase64(salt),
    }));
  }

  async receivePacket(peerId, serialized) {
    const packet = JSON.parse(serialized);
    if (packet.kind === "kem-init") {
      if (this.peerId < peerId || this.cryptoKeys.has(peerId) || this.handshakes.has(peerId)) {
        throw new Error("Unerwartete oder wiederholte ML-KEM-Anfrage.");
      }
      const salt = fromBase64(packet.salt);
      if (salt.length !== 32) throw new Error("Ungültige ML-KEM-Salz-Länge.");
      const { ciphertext, sharedSecret } = await encapsulateKem(fromBase64(packet.publicKey));
      const key = await derivePeerKey(sharedSecret, salt, this.peerContext(peerId));
      this.channels.get(peerId).send(JSON.stringify({
        kind: "kem-response",
        ciphertext: toBase64(ciphertext),
      }));
      this.completeHandshake(peerId, key);
      return;
    }

    if (packet.kind === "kem-response") {
      const handshake = this.handshakes.get(peerId);
      if (!handshake || this.peerId >= peerId || this.cryptoKeys.has(peerId)) {
        throw new Error("Unerwartete ML-KEM-Antwort.");
      }
      const sharedSecret = await decapsulateKem(handshake.privateSeed, fromBase64(packet.ciphertext));
      const key = await derivePeerKey(sharedSecret, handshake.salt, this.peerContext(peerId));
      this.handshakes.delete(peerId);
      this.completeHandshake(peerId, key);
      return;
    }

    if (packet.kind !== "encrypted" || !this.cryptoKeys.has(peerId)) {
      throw new Error("Nachricht ohne abgeschlossenen ML-KEM-Schlüsselaustausch.");
    }
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: fromBase64(packet.iv),
        additionalData: encoder.encode(this.peerContext(peerId)),
      },
      this.cryptoKeys.get(peerId),
      fromBase64(packet.data)
    );
    const message = JSON.parse(decoder.decode(plain));
    if (message.kind === "history" && Array.isArray(message.events)) {
      for (const item of message.events) this.receiveChat(item, peerId);
    } else if (message.kind === "chat") {
      this.receiveChat(message.event, peerId);
    } else {
      throw new Error("Unbekannter verschlüsselter Nachrichtentyp.");
    }
  }

  peerContext(peerId) {
    return `OpenSearchy shared chat v1|${this.roomId}|${[this.peerId, peerId].sort().join("|")}`;
  }

  completeHandshake(peerId, key) {
    this.cryptoKeys.set(peerId, key);
    this.onEvent({ type: "peer-secure", peerId });
    if (this.events.size) {
      this.sendEncrypted(peerId, { kind: "history", events: [...this.events.values()] })
        .catch((error) => this.onEvent({ type: "error", message: error.message }));
    }
  }

  async sendEncrypted(peerId, message) {
    const channel = this.channels.get(peerId);
    const key = this.cryptoKeys.get(peerId);
    if (channel?.readyState !== "open" || !key) return;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(this.peerContext(peerId)) },
      key,
      encoder.encode(JSON.stringify(message))
    );
    if (channel.readyState === "open") {
      channel.send(JSON.stringify({
        kind: "encrypted",
        iv: toBase64(iv),
        data: toBase64(new Uint8Array(ciphertext)),
      }));
    }
  }

  receiveChat(event, sourcePeerId = null) {
    if (!event || typeof event.id !== "string" || typeof event.text !== "string"
        || event.text.length > 20000 || this.events.has(event.id)) return;
    this.events.set(event.id, event);
    this.onEvent({ type: "chat", event });
    for (const [peerId, channel] of this.channels) {
      if (channel.readyState === "open" && peerId !== sourcePeerId && this.cryptoKeys.has(peerId)) {
        this.sendEncrypted(peerId, { kind: "chat", event })
          .catch((error) => this.onEvent({ type: "error", message: error.message }));
      }
    }
  }

  sendChat(event) {
    this.receiveChat(event);
  }

  seed(events) {
    for (const event of events) {
      if (event && typeof event.id === "string" && typeof event.text === "string") this.events.set(event.id, event);
    }
  }

  flushCandidates(peerId, peer) {
    const candidates = this.pendingCandidates.get(peerId) ?? [];
    this.pendingCandidates.delete(peerId);
    return Promise.all(candidates.map((candidate) => peer.addIceCandidate(candidate)));
  }

  signal(peerId, data) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ type: "signal", to: peerId, data }));
    }
  }

  approve(peerId) {
    this.socket?.send(JSON.stringify({ type: "approve", peerId }));
  }

  reject(peerId) {
    this.socket?.send(JSON.stringify({ type: "reject", peerId }));
  }

  closePeer(peerId) {
    this.channels.get(peerId)?.close();
    this.peers.get(peerId)?.close();
    this.channels.delete(peerId);
    this.peers.delete(peerId);
    this.cryptoKeys.delete(peerId);
    this.handshakes.delete(peerId);
    this.pendingCandidates.delete(peerId);
  }

  close() {
    this.socket?.send(JSON.stringify({ type: "leave" }));
    this.socket?.close();
    for (const peerId of this.peers.keys()) this.closePeer(peerId);
    this.onEvent({ type: "closed" });
  }
}
