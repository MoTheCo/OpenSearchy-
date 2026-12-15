const ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];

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
      if (this.events.size) channel.send(JSON.stringify({ kind: "history", events: [...this.events.values()] }));
    });
    channel.addEventListener("close", () => this.onEvent({ type: "peer-disconnected", peerId }));
    channel.addEventListener("message", (event) => {
      try {
        const packet = JSON.parse(event.data);
        if (packet.kind === "history") {
          for (const item of packet.events ?? []) this.receiveChat(item);
        } else if (packet.kind === "chat") {
          this.receiveChat(packet.event);
        }
      } catch {
        this.onEvent({ type: "error", message: "Eine Gruppenchat-Nachricht konnte nicht gelesen werden." });
      }
    });
  }

  receiveChat(event) {
    if (!event || typeof event.id !== "string" || typeof event.text !== "string"
        || event.text.length > 20000 || this.events.has(event.id)) return;
    this.events.set(event.id, event);
    this.onEvent({ type: "chat", event });
    const packet = JSON.stringify({ kind: "chat", event });
    for (const [peerId, channel] of this.channels) {
      if (channel.readyState === "open" && peerId !== event.senderId) channel.send(packet);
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
    this.pendingCandidates.delete(peerId);
  }

  close() {
    this.socket?.send(JSON.stringify({ type: "leave" }));
    this.socket?.close();
    for (const peerId of this.peers.keys()) this.closePeer(peerId);
    this.onEvent({ type: "closed" });
  }
}
