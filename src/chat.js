import { el } from "/js/dom.js";
import { streamChat } from "/js/llm.js";
import { loadModels } from "/js/models.js";
import { pickOpenRouter, retrieveSources } from "/js/rag.js";
import { confirmDialog, openNewAgent, requireVault } from "/js/settings.js";
import { showView } from "/js/views.js";
import { isUnlocked, saveVault, vaultData } from "/js/vault.js";
import { providers as searchProviders } from "/js/search-providers.js";
import { PeerChatRoom } from "/js/peer-chat.js";

const DIRECT_SYSTEM_PROMPT = "Du bist ein hilfreicher Assistent.";
const DRAFT_INSTRUCTIONS =
  'Antworte auf Deutsch aus deinem eigenen Wissen. Gib ausschließlich JSON zurück: {"answer": "<deine Antwort>", "confidence": <Zahl von 0 bis 1 für deine Sicherheit>}.';
// Ergänzung des Systemprompts, nur wenn der Nutzer nach Quellen fragt.
const KEYWORD_INSTRUCTIONS =
  'Der Nutzer möchte Quellen. Ergänze das JSON um "keywords": ein Array mit 2 bis 5 Suchbegriffen für die Websuche, abgeleitet aus dem gesamten Gespräch (Eigennamen und Fachbegriffe, ohne Fragewörter).';
// Wörter, die im Nutzertext die Quellensuche auslösen.
const SOURCE_TRIGGER = /quell|beleg|nachweis|\bsources?\b|\breferences?\b/i;
const MAX_KEYWORDS = 5;
const CHECK_INSTRUCTIONS =
  'Prüfe den Entwurf anhand der Quellenauszüge und korrigiere ihn bei Bedarf. Kennzeichne belegte Aussagen mit der Quellennummer, z. B. [1]. Gib ausschließlich JSON zurück: {"answer": "<Antwort auf Deutsch>", "uses_sources": <true, wenn die Auszüge die Antwort stützen oder korrigieren, sonst false>, "sources": [<verwendete Quellennummern>]}.';
// Unter diesem Wert prüft das LLM mit Quellen.
const CONFIDENCE_THRESHOLD = 0.45;
const DIRECT_TEMPERATURE = 0.7;
const DIRECT_MAX_TOKENS = 4000;
const HISTORY_MESSAGES = 20;
const STREAM_CHARACTER_DELAY = 12;
const COPILOT_PROVIDER = {
  id: "github-copilot",
  name: "GitHub Copilot",
  baseUrl: "/api/copilot/v1",
  apiKey: "",
};

const sourcesPanel = document.getElementById("sources-panel");
const sourcesCount = document.getElementById("sources-count");
const messagesEl = document.getElementById("chat-messages");
const form = document.getElementById("chat-form");
const input = document.getElementById("chat-input");
const submitBtn = document.getElementById("chat-submit");
const newChatBtn = document.getElementById("new-chat-btn");
const chatWorkspace = document.getElementById("chat-workspace");
const historyList = document.getElementById("chat-history-list");
const chatTitle = document.getElementById("chat-title");
const openHistoryBtn = document.getElementById("open-history-btn");
const closeHistoryBtn = document.getElementById("close-history-btn");

const MENTION = /(^|\s)@([^\s@]*)$/;

const CHAT_KEY = "opensearchy.chat";
// Verlauf für das LLM, Anzeige-Einträge und letzter Quellenstand; liegen verschlüsselt im Vault und werden nach dem Entsperren geladen.
let history = [];
let transcript = [];
let sourcesState = null;
let archivedChats = [];
let activeChatId = null;
let historyOpen = true;
let chatLoaded = false;
let busy = false;
let currentSources = [];
let firstMentionPick = null;
let mentionRun = 0;
// Gewähltes Ziel: { agentId } oder { providerId, model }. Liegt zusammen mit den Chats verschlüsselt im Vault.
const TARGET_KEY = "opensearchy.chatTarget";
const RECENT_KEY = "opensearchy.recentTargets";
const RECENT_LIMIT = 5;
const chipsEl = document.getElementById("chat-chips");
const peerChatModal = document.getElementById("peer-chat-modal");
const peerChatName = document.getElementById("peer-chat-name");
const peerChatStatus = document.getElementById("peer-chat-status");
const peerChatInvite = document.getElementById("peer-chat-invite");
const peerChatLink = document.getElementById("peer-chat-link");
const peerChatRequests = document.getElementById("peer-chat-requests");
const peerChatParticipants = document.getElementById("peer-chat-participants");
let peerRoom = null;
let peerName = "";
let peerRoster = [];
let pendingInvite = null;
let respondingToPeer = null;
let savedRoomDraft = "";
let target = null;
let recentTargets = [];

function readJson(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function normalizeHistory(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (message) =>
      message &&
      (message.role === "user" || message.role === "assistant") &&
      typeof message.content === "string" &&
      message.content.trim().length > 0
  );
}

function sameTarget(a, b) {
  return a?.agentId === b?.agentId && a?.providerId === b?.providerId && a?.model === b?.model;
}

function setTarget(next) {
  target = next;
  if (next) {
    recentTargets = [next, ...recentTargets.filter((item) => !sameTarget(item, next))].slice(0, RECENT_LIMIT);
  }
  saveChat();
  renderChips();
  updateSubmit();
}

// Anzeigename, der im Text als @Name erscheint.
function targetName(item) {
  if (!item || !isUnlocked()) return "";
  if (item.agentId) return vaultData().agents.find((agent) => agent.id === item.agentId)?.name ?? "";
  if (item.providerId === COPILOT_PROVIDER.id && item.model === "auto") return COPILOT_PROVIDER.name;
  return item.model ?? "";
}

function targetExists(item) {
  const data = vaultData();
  if (item.agentId) return data.agents.some((agent) => agent.id === item.agentId);
  if (item.providerId === COPILOT_PROVIDER.id) return true;
  return data.providers.some((provider) => provider.id === item.providerId);
}

function chatProviders(data = vaultData()) {
  return [...data.providers, COPILOT_PROVIDER];
}

function renderChips() {
  const items = [];
  if (isUnlocked()) {
    const data = vaultData();
    for (const agent of usableAgents(data)) items.push({ item: { agentId: agent.id }, label: agent.name });
    for (const item of recentTargets) {
      if (!targetExists(item) || items.some((entry) => sameTarget(entry.item, item))) continue;
      items.push({ item, label: targetName(item) });
    }
    if (target && !items.some((entry) => sameTarget(entry.item, target)) && targetExists(target)) {
      items.unshift({ item: target, label: targetName(target) });
    }
  }
  chipsEl.hidden = items.length === 0;
  chipsEl.replaceChildren(
    ...items.map(({ item, label }) => {
      const chip = el("button", sameTarget(item, target) ? "chip active" : "chip", label, { type: "button" });
      chip.addEventListener("click", () => selectTarget(item));
      return chip;
    })
  );
}

// Wählt ein Ziel und setzt die @-Erwähnung in das Eingabefeld.
function selectTarget(item) {
  setTarget(item);
  insertMention(targetName(item));
  input.focus();
}

const mentionMenu = el("div", "mention-menu");
mentionMenu.hidden = true;
document.getElementById("chat-input-wrap").append(mentionMenu);
const historyMenu = el("div", "chat-history-menu");
historyMenu.hidden = true;
document.body.append(historyMenu);

export function initChat() {
  newChatBtn.addEventListener("click", resetChat);
  document.getElementById("share-chat-btn").addEventListener("click", openPeerChat);
  document.getElementById("peer-chat-close").addEventListener("click", () => { peerChatModal.hidden = true; });
  document.getElementById("peer-chat-create").addEventListener("click", createPeerChat);
  document.getElementById("peer-chat-join").addEventListener("click", joinPeerChat);
  document.getElementById("peer-chat-leave").addEventListener("click", leavePeerChat);
  document.getElementById("peer-chat-copy").addEventListener("click", copyPeerInvite);
  openHistoryBtn.addEventListener("click", () => setHistoryOpen(true));
  closeHistoryBtn.addEventListener("click", () => setHistoryOpen(false));
  document.addEventListener("click", closeHistoryMenu);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeHistoryMenu();
  });
  window.addEventListener("resize", closeHistoryMenu);
  input.addEventListener("input", () => {
    updateSubmit();
    updateMention();
  });
  input.addEventListener("blur", (event) => {
    if (mentionMenu.contains(event.relatedTarget)) return;
    mentionRun++;
    mentionMenu.hidden = true;
  });
  mentionMenu.addEventListener("focusout", (event) => {
    if (event.relatedTarget === input || mentionMenu.contains(event.relatedTarget)) return;
    mentionRun++;
    mentionMenu.hidden = true;
  });
  input.addEventListener("keydown", (event) => {
    if (!mentionMenu.hidden) {
      if (event.key === "Escape") {
        event.preventDefault();
        mentionMenu.hidden = true;
        return;
      }

      if (event.key === "Enter") {
        event.preventDefault();
        firstMentionPick?.();
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  form.addEventListener("submit", onSubmit);
  window.addEventListener("vault-changed", (event) => {
    dropStaleTarget();
    if (isUnlocked()) {
      if (event.detail?.replaced) {
        loadChat();
      } else if (!chatLoaded) {
        loadChat();
      }
    } else {
      clearLoadedChat();
    }
  });
  renderChips();
}

export async function joinSharedChatFromUrl() {
  const params = new URLSearchParams(location.search);
  const roomId = params.get("room");
  const token = params.get("invite");
  if (!roomId || !token) return false;
  pendingInvite = { roomId, token };
  if (!(await showView("chat"))) return false;
  openPeerChat();
  document.getElementById("peer-chat-create").hidden = true;
  document.getElementById("peer-chat-join").hidden = false;
  peerChatStatus.textContent = "Gib deinen Namen ein und frage den Host um Beitritt.";
  return true;
}

function openPeerChat() {
  peerChatName.value = peerName || localStorage.getItem("opensearchy.peerName") || "";
  peerChatModal.hidden = false;
  document.getElementById("peer-chat-create").hidden = Boolean(peerRoom || pendingInvite);
  document.getElementById("peer-chat-join").hidden = Boolean(peerRoom || !pendingInvite);
  document.getElementById("peer-chat-leave").hidden = !peerRoom;
  peerChatInvite.hidden = !peerRoom || !peerRoom.isHost;
}

function participantName() {
  const name = peerChatName.value.trim();
  if (!name || name.length > 40) {
    peerChatStatus.textContent = "Bitte einen Namen mit höchstens 40 Zeichen eingeben.";
    return "";
  }
  peerName = name;
  localStorage.setItem("opensearchy.peerName", name);
  return name;
}

function createPeerChat() {
  const name = participantName();
  if (!name) return;
  const roomId = crypto.randomUUID();
  const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  peerRoster = [];
  peerRoom = new PeerChatRoom({ roomId, token, name, onEvent: onPeerRoomEvent });
  peerRoom.isHost = true;
  peerRoom.connect(true);
  peerChatStatus.textContent = "Gruppenraum wird erstellt …";
  document.getElementById("peer-chat-create").hidden = true;
  document.getElementById("peer-chat-leave").hidden = false;
}

function joinPeerChat() {
  const name = participantName();
  if (!name || !pendingInvite) return;
  peerName = name;
  peerRoster = [];
  peerRoom = new PeerChatRoom({ ...pendingInvite, name, onEvent: onPeerRoomEvent });
  peerRoom.connect();
  peerChatStatus.textContent = "Beitrittsanfrage wird gesendet …";
  document.getElementById("peer-chat-join").hidden = true;
  document.getElementById("peer-chat-leave").hidden = false;
}

function leavePeerChat() {
  const room = peerRoom;
  peerRoom = null;
  room?.close();
  peerRoster = [];
  pendingInvite = null;
  peerChatRequests.replaceChildren();
  peerChatParticipants.replaceChildren();
  peerChatInvite.hidden = true;
  document.getElementById("peer-chat-leave").hidden = true;
  document.getElementById("peer-chat-create").hidden = false;
  document.getElementById("peer-chat-join").hidden = true;
  peerChatStatus.textContent = "Du hast den Gruppenchat verlassen.";
}

async function copyPeerInvite() {
  try {
    await navigator.clipboard.writeText(peerChatLink.value);
    peerChatStatus.textContent = "Einladungslink kopiert.";
  } catch (error) {
    peerChatStatus.textContent = `Link konnte nicht kopiert werden: ${error.message}`;
  }
}

function onPeerRoomEvent(event) {
  if (event.type === "created") {
    peerRoster = [{ peerId: peerRoom.peerId, name: peerName }];
    renderPeerParticipants();
    const url = new URL("/", location.href);
    url.searchParams.set("room", peerRoom.roomId);
    url.searchParams.set("invite", peerRoom.token);
    peerChatLink.value = url.href;
    peerChatInvite.hidden = false;
    peerChatStatus.textContent = "Raum ist aktiv. Teile den Link und bestätige Beitrittsanfragen.";
    peerRoom.seed(transcript.map((entry, index) => ({
      id: `initial-${activeChatId}-${index}`,
      senderId: "history",
      senderName: "Bisheriger Verlauf",
      role: entry.role,
      text: entry.text,
    })));
  } else if (event.type === "pending") {
    peerChatStatus.textContent = "Anfrage gesendet. Warte auf die Freigabe durch den Host.";
  } else if (event.type === "join-request") {
    const row = el("div", "peer-request");
    row.append(el("span", null, `${event.name} möchte beitreten.`));
    const approve = el("button", "btn-primary", "Freigeben", { type: "button" });
    const reject = el("button", "btn-secondary", "Ablehnen", { type: "button" });
    approve.addEventListener("click", () => { peerRoom?.approve(event.peerId); row.remove(); });
    reject.addEventListener("click", () => { peerRoom?.reject(event.peerId); row.remove(); });
    row.append(approve, reject);
    peerChatRequests.append(row);
  } else if (event.type === "peer-joined") {
    peerRoster = event.participants ?? peerRoster;
    renderPeerParticipants();
    peerChatStatus.textContent = `${event.name} ist beigetreten. Schreibe @Name, um das eigene Modell anzusprechen.`;
  } else if (event.type === "peer-left") {
    peerRoster = peerRoster.filter((peer) => peer.peerId !== event.peerId);
    renderPeerParticipants();
  } else if (event.type === "approved") {
    peerChatStatus.textContent = "Beitritt freigegeben. Verbinde dich direkt mit den Teilnehmenden …";
    archiveCurrentChat();
    activeChatId = crypto.randomUUID();
    history = [];
    transcript = [];
    messagesEl.replaceChildren();
    updateChatTitle();
    renderChatHistory();
    saveChat();
  } else if (event.type === "rejected") {
    peerChatStatus.textContent = "Der Host hat die Beitrittsanfrage abgelehnt.";
    leavePeerChat();
  } else if (event.type === "room-closed") {
    peerChatStatus.textContent = "Der Host hat den Gruppenraum geschlossen.";
    leavePeerChat();
  } else if (event.type === "error") {
    peerChatStatus.textContent = event.message;
  } else if (event.type === "chat") {
    receivePeerChatMessage(event.event);
  } else if (event.type === "closed" && peerRoom) {
    peerChatStatus.textContent = "Verbindung zum Gruppenchat beendet.";
  }
}

function renderPeerParticipants() {
  peerChatParticipants.replaceChildren(
    el("p", "hint", `Teilnehmende: ${peerRoster.map((peer) => `@${peer.name}`).join(", ") || "nur du"}`)
  );
}

function receivePeerChatMessage(event) {
  if (event.senderId === peerRoom?.peerId) return;
  const label = `${event.senderName}${event.role === "assistant" ? " · LLM" : ""}`;
  const bubble = appendMessage(event.role, event.text, label);
  if (event.role === "assistant") renderAnswer(bubble, event.text, event.sources ?? []);
  transcript.push({ role: event.role, text: event.text, sources: event.sources ?? [], speaker: event.senderName });
  updateChatTitle();
  renderChatHistory();
  const mentioned = event.role === "user" && mentionsPeer(event.text, peerName);
  if (event.role === "user" && (!mentioned || busy)) history.push({ role: "user", content: event.text });
  if (event.role === "assistant") history.push({ role: "assistant", content: event.text });
  saveChat();
  if (mentioned && !busy) {
    respondingToPeer = event;
    savedRoomDraft = input.value;
    input.value = event.text;
    form.requestSubmit();
  }
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Übergibt eine Frage von außen (z. B. aus der Suche) an den Chat und sendet sie.
export function sendQuestion(text) {
  input.value = text;
  updateSubmit();
  form.requestSubmit();
}

export function focusChatDraft(text = "") {
  if (text) {
    input.value = text;
    updateSubmit();
  }
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

// Entfernt das Ziel, wenn Agent oder Provider inzwischen gelöscht wurden.
function dropStaleTarget() {
  if (target && isUnlocked() && !targetExists(target)) {
    setTarget(null);
    return;
  }
  renderChips();
  updateSubmit();
}

function updateSubmit() {
  submitBtn.disabled = busy || !input.value.trim();
}

// Agent ist nutzbar, wenn er einen eigenen Key oder einen Provider mit Key hat.
function usableAgents(data) {
  return data.agents.filter((agent) => agent.apiKey || data.providers.find((item) => item.id === agent.providerId)?.apiKey);
}

function updateMention() {
  const match = input.value.slice(0, input.selectionStart).match(MENTION);
  if (!match) {
    mentionRun++;
    mentionMenu.hidden = true;
    return;
  }
  renderMentionMenu(match[2].toLowerCase());
}

async function renderMentionMenu(query) {
  const run = ++mentionRun;
  const data = isUnlocked() ? vaultData() : { providers: [], agents: [] };
  const keyed = [...data.providers.filter((provider) => provider.apiKey), COPILOT_PROVIDER];
  const searchCol = el("div", "mention-col");
  searchCol.append(el("h3", null, "Suche"));
  const searchOptions = [{ id: "suche", label: "Alle Anbieter" }, ...searchProviders.filter((provider) => provider.id !== "chat")];
  let firstSearchPick = null;
  let exactSearchPick = null;
  for (const provider of searchOptions) {
    if (!provider.id.startsWith(query) && !provider.label.toLowerCase().startsWith(query)
      && !provider.aliases?.some((alias) => alias.startsWith(query))) continue;
    const pick = () => {
      const cursor = input.selectionStart;
      const before = input.value.slice(0, cursor).replace(/@[^\s@]*$/, "");
      const text = (before + input.value.slice(cursor)).trim();
      mentionRun++;
      mentionMenu.hidden = true;
      input.value = text;
      updateSubmit();
      window.dispatchEvent(new CustomEvent("search-provider-selected", { detail: { provider: provider.id, text } }));
    };
    searchCol.append(makeMentionItem(`@${provider.id} · ${provider.label}`, pick));
    firstSearchPick ??= pick;
    if (query && (provider.id === query || provider.aliases?.includes(query))) exactSearchPick = pick;
  }
  firstMentionPick = exactSearchPick;
  mentionMenu.replaceChildren(el("p", "hint", "Modelle und Agenten werden geladen …"), searchCol);
  mentionMenu.hidden = false;
  const lists = await Promise.all(keyed.map((provider) => loadModels(provider)));
  if (run !== mentionRun || document.activeElement !== input) return;
  firstMentionPick = null;

  const modelCol = el("div", "mention-col");
  modelCol.append(el("h3", null, "Modelle"));
  const recent = recentTargets.filter((item) => {
    if (!isUnlocked() || !item.providerId || !targetExists(item)) return false;
    const providerName = chatProviders(data).find((provider) => provider.id === item.providerId)?.name ?? "";
    return `${providerName} ${item.model}`.toLowerCase().includes(query);
  });
  if (recent.length) {
    modelCol.append(el("div", "mention-group", "Zuletzt verwendet"));
    for (const item of recent) {
      addMentionItem(modelCol, modelTargetLabel(item.providerId, item.model), () => pickModel(item.providerId, item.model));
    }
  }
  keyed.forEach((provider, index) => {
    const models = lists[index];
    const matching = models.filter((model) => `${provider.name} ${model}`.toLowerCase().includes(query));
    const custom = !models.length && provider.name.toLowerCase().includes(query);
    if (!matching.length && !custom) return;
    modelCol.append(el("div", "mention-group", provider.name));
    for (const model of matching) {
      addMentionItem(modelCol, modelTargetLabel(provider.id, model), () => pickModel(provider.id, model));
    }
    if (custom) addMentionItem(modelCol, "Eigene Modell-ID …", () => pickCustomModel(provider.id));
  });
  if (!keyed.length) modelCol.append(el("p", "hint", "Kein API-Key hinterlegt. Bitte in den Einstellungen eintragen."));
  else if (!firstMentionPick) modelCol.append(el("p", "hint", "Keine passenden Modelle."));

  const agentCol = el("div", "mention-col");
  agentCol.append(el("h3", null, "Agenten"));
  const usable = usableAgents(data);
  const recentAgents = recentTargets
    .filter((item) => item.agentId && isUnlocked() && targetExists(item))
    .map((item) => usable.find((agent) => agent.id === item.agentId))
    .filter((agent) => agent && agent.name.toLowerCase().includes(query));
  if (recentAgents.length) {
    agentCol.append(el("div", "mention-group", "Zuletzt verwendet"));
    for (const agent of recentAgents) addMentionItem(agentCol, agent.name, () => pickAgent(agent.id));
  }
  const agents = usable.filter((agent) => agent.name.toLowerCase().includes(query));
  if (agents.length) agentCol.append(el("div", "mention-group", "Alle Agenten"));
  for (const agent of agents) addMentionItem(agentCol, agent.name, () => pickAgent(agent.id));
  if (!agents.length) agentCol.append(el("p", "hint", "Keine passenden Agenten."));
  agentCol.append(makeMentionItem("＋ Neuer Agent …", () => {
    finishMention();
    openNewAgent();
  }));

  firstMentionPick = exactSearchPick ?? firstMentionPick ?? firstSearchPick;
  mentionMenu.replaceChildren(modelCol, agentCol, searchCol);
  mentionMenu.hidden = false;
}

function makeMentionItem(label, pick) {
  const item = el("button", "mention-item", label, { type: "button" });
  // mousedown statt click, damit das Textfeld den Fokus behält.
  item.addEventListener("mousedown", (event) => {
    event.preventDefault();
    pick();
  });
  item.addEventListener("click", (event) => {
    if (event.detail === 0) pick();
  });
  return item;
}

function addMentionItem(parent, label, pick) {
  parent.append(makeMentionItem(label, pick));
  firstMentionPick ??= pick;
}

function pickModel(providerId, model) {
  setTarget({ providerId, model });
  finishMention(modelTargetLabel(providerId, model));
}

function modelTargetLabel(providerId, model) {
  return providerId === COPILOT_PROVIDER.id && model === "auto" ? COPILOT_PROVIDER.name : model;
}

function pickCustomModel(providerId) {
  const model = window.prompt("Modell-ID des Anbieters:")?.trim();
  if (model) pickModel(providerId, model);
  else finishMention();
}

function pickAgent(agentId) {
  setTarget({ agentId });
  finishMention(targetName({ agentId }));
}

// Ersetzt den @-Suchtext vor dem Cursor durch die gewählte Erwähnung (leer = entfernen).
function finishMention(name = "") {
  const cursor = input.selectionStart;
  const before = input.value.slice(0, cursor).replace(/@[^\s@]*$/, name ? `@${name} ` : "");
  input.value = before + input.value.slice(cursor);
  input.setSelectionRange(before.length, before.length);
  mentionMenu.hidden = true;
  updateSubmit();
  input.focus();
}

// Setzt die Erwähnung des Ziels an den Anfang des Eingabefelds, ohne eine vorherige zu duplizieren.
function insertMention(name) {
  if (!name) return;
  input.value = `@${name} ${input.value.replace(/^@\S*\s*/, "")}`;
  updateSubmit();
}

// Entfernt die Erwähnung des gewählten Ziels aus dem Fragetext.
function questionText() {
  const raw = input.value.trim();
  const name = targetName(target);
  return name ? raw.split(`@${name}`).join("").trim() : raw;
}

function archiveCurrentChat() {
  if (transcript.length || history.length) {
    const firstQuestion = transcript.find((entry) => entry.role === "user")?.text ?? "Chat";
    const id = activeChatId ?? crypto.randomUUID();
    archivedChats = archivedChats.filter((chat) => chat.id !== id);
    archivedChats.unshift({
      id,
      createdAt: new Date().toISOString(),
      title: firstQuestion.slice(0, 80),
      history,
      transcript,
      sources: sourcesState,
    });
  }
}

function resetChat() {
  archiveCurrentChat();
  activeChatId = crypto.randomUUID();
  history = [];
  transcript = [];
  sourcesState = null;
  messagesEl.replaceChildren();
  renderSources([]);
  renderChatHistory();
  updateChatTitle();
  saveChat();
}

function saveChat() {
  if (!chatLoaded || !isUnlocked()) return;
  const data = vaultData();
  data.chat = { id: activeChatId, history, transcript, sources: sourcesState };
  data.chats = archivedChats;
  data.chatPreferences = { target, recent: recentTargets, historyOpen };
  saveVault().catch((err) => console.warn("Chat konnte nicht gespeichert werden", err));
}

function clearLoadedChat() {
  chatLoaded = false;
  history = [];
  transcript = [];
  sourcesState = null;
  archivedChats = [];
  activeChatId = null;
  target = null;
  recentTargets = [];
  messagesEl.replaceChildren();
  renderSources([]);
  renderChatHistory();
  updateChatTitle();
  renderChips();
}

// Lädt Verlauf, Archiv und zuletzt verwendetes Ziel aus dem entsperrten Vault.
// Alte Browserdaten werden genau einmal übernommen und anschließend entfernt.
function loadChat() {
  const data = vaultData();
  const legacyChat = readJson(CHAT_KEY, null);
  const legacyTarget = readJson(TARGET_KEY, null);
  const legacyRecent = readJson(RECENT_KEY, []);
  const saved = data.chat ?? legacyChat ?? {};
  archivedChats = Array.isArray(data.chats) ? data.chats : [];
  activeChatId = saved.id ?? crypto.randomUUID();
  history = normalizeHistory(saved.history);
  transcript = saved.transcript ?? [];
  sourcesState = saved.sources ?? null;
  currentSources = sourcesState?.sources ?? [];
  target = data.chatPreferences?.target ?? legacyTarget;
  recentTargets = Array.isArray(data.chatPreferences?.recent) ? data.chatPreferences.recent : legacyRecent;
  historyOpen = data.chatPreferences?.historyOpen !== false;
  chatLoaded = true;
  messagesEl.replaceChildren();
  restoreChat();
  setHistoryOpen(historyOpen, false);
  renderChatHistory();
  updateChatTitle();
  renderChips();
  if (legacyChat !== null || legacyTarget !== null || legacyRecent.length) {
    localStorage.removeItem(CHAT_KEY);
    localStorage.removeItem(TARGET_KEY);
    localStorage.removeItem(RECENT_KEY);
    saveChat();
  }
}

function setHistoryOpen(open, persist = true) {
  historyOpen = open;
  chatWorkspace.classList.toggle("history-closed", !open);
  if (persist) saveChat();
}

function updateChatTitle() {
  const question = transcript.find((entry) => entry.role === "user")?.text ?? "";
  chatTitle.textContent = question ? question.slice(0, 48) : "Chat";
}

function renderChatHistory() {
  historyList.replaceChildren();
  const visibleChats = [...archivedChats.filter((chat) => chat.id !== activeChatId)];
  if (transcript.length || history.length) {
    const question = transcript.find((entry) => entry.role === "user")?.text ?? "Chat";
    visibleChats.unshift({
      id: activeChatId,
      createdAt: new Date().toISOString(),
      title: question.slice(0, 80),
    });
  }
  if (!visibleChats.length) {
    historyList.append(el("p", "chat-history-empty", "Noch keine vergangenen Chats. Mit „＋“ wird der aktuelle Chat hier abgelegt."));
    return;
  }
  for (const chat of visibleChats) {
    const item = el("button", "chat-history-item", undefined, {
      type: "button",
      title: chat.title ?? "Chat öffnen",
    });
    item.append(el("span", "chat-history-item-title", chat.title ?? "Chat"));
    item.classList.toggle("active", chat.id === activeChatId);
    if (chat.createdAt) {
      const date = new Date(chat.createdAt);
      if (!Number.isNaN(date.valueOf())) {
        item.append(el("span", "chat-history-item-date", new Intl.DateTimeFormat("de", {
          dateStyle: "medium",
          timeStyle: "short",
        }).format(date)));
      }
    }
    item.addEventListener("click", () => openArchivedChat(chat.id));
    item.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      showHistoryMenu(event.clientX, event.clientY, chat);
    });
    historyList.append(item);
  }
}

function closeHistoryMenu() {
  historyMenu.hidden = true;
  historyMenu.replaceChildren();
}

function showHistoryMenu(x, y, chat) {
  closeHistoryMenu();
  const remove = el("button", "chat-history-menu-action", "Chat löschen", { type: "button" });
  remove.addEventListener("click", async () => {
    closeHistoryMenu();
    if (!(await confirmDialog(`„${chat.title ?? "Chat"}“ löschen?`))) return;
    archivedChats = archivedChats.filter((item) => item.id !== chat.id);
    if (activeChatId === chat.id) {
      activeChatId = crypto.randomUUID();
      history = [];
      transcript = [];
      sourcesState = null;
      currentSources = [];
      messagesEl.replaceChildren();
      renderSources([]);
      updateChatTitle();
    }
    renderChatHistory();
    saveChat();
  });
  historyMenu.append(remove);
  historyMenu.hidden = false;
  const left = Math.min(x, window.innerWidth - historyMenu.offsetWidth - 8);
  const top = Math.min(y, window.innerHeight - historyMenu.offsetHeight - 8);
  historyMenu.style.left = `${Math.max(8, left)}px`;
  historyMenu.style.top = `${Math.max(8, top)}px`;
}

function openArchivedChat(id) {
  if (id === activeChatId) return;
  const selected = archivedChats.find((chat) => chat.id === id);
  if (!selected) return;
  archiveCurrentChat();
  activeChatId = selected.id;
  history = normalizeHistory(selected.history);
  transcript = selected.transcript ?? [];
  sourcesState = selected.sources ?? null;
  currentSources = sourcesState?.sources ?? [];
  messagesEl.replaceChildren();
  restoreChat();
  renderChatHistory();
  updateChatTitle();
  saveChat();
  input.focus();
}

// Zeigt den gespeicherten Verlauf und die Quellen des letzten Stands.
function restoreChat() {
  renderSources(sourcesState?.sources ?? [], sourcesState?.question ?? "", sourcesState?.notice ?? "");
  for (const entry of transcript) {
    const bubble = appendMessage(entry.role, entry.text);
    if (entry.role === "assistant") renderAnswer(bubble, entry.text, entry.sources);
  }
}

// Liefert Provider, Modell und Einstellungen; bei Agent aus dem Agenten, sonst aus dem Modell-Ziel.
function chatConfig() {
  const data = vaultData();
  const agent = target?.agentId ? data.agents.find((item) => item.id === target.agentId) ?? null : null;
  const providerId = agent ? agent.providerId : target?.providerId;
  const provider = chatProviders(data).find((item) => item.id === providerId) ?? null;
  return {
    agent,
    provider,
    model: agent ? agent.model : target?.model,
    baseUrl: agent?.baseUrl || provider?.baseUrl,
    apiKey: provider?.apiKey || agent?.apiKey,
    systemPrompt: agent ? agent.systemPrompt : DIRECT_SYSTEM_PROMPT,
    temperature: agent ? agent.temperature : DIRECT_TEMPERATURE,
    maxTokens: agent ? agent.maxTokens : DIRECT_MAX_TOKENS,
  };
}

async function onSubmit(event) {
  event.preventDefault();
  const incoming = respondingToPeer;
  respondingToPeer = null;
  const rawQuestion = incoming?.text ?? input.value.trim();
  const question = peerRoom
    ? rawQuestion.replace(new RegExp(`(^|\\s)@${escapeRegExp(peerName)}(?=\\s|$|[,!?])`, "ig"), " ").trim()
    : questionText();
  const restoreDraft = incoming ? savedRoomDraft : "";
  if (!question || busy) return;
  if (!isUnlocked() && !(await requireVault())) return;

  if (peerRoom && !incoming) {
    input.value = "";
    updateSubmit();
    appendMessage("user", rawQuestion, peerName);
    transcript.push({ role: "user", text: rawQuestion, speaker: peerName });
    updateChatTitle();
    renderChatHistory();
    peerRoom.sendChat({
      id: crypto.randomUUID(),
      senderId: peerRoom.peerId,
      senderName: peerName,
      role: "user",
      text: rawQuestion,
    });
    if (!mentionsPeer(rawQuestion, peerName)) {
      history.push({ role: "user", content: rawQuestion });
      saveChat();
      return;
    }
  }

  if (peerRoom && incoming) input.value = "";
  const config = chatConfig();
  if (!target || (!config.provider && !config.agent)) {
    appendMessage("error", "Bitte mit @ ein Modell oder einen Agenten wählen.");
    restorePeerDraft(restoreDraft);
    return;
  }
  if (!config.apiKey && config.provider?.id !== COPILOT_PROVIDER.id) {
    appendMessage("error", "Für diesen Anbieter fehlt der API-Key. Bitte in den Einstellungen eintragen.");
    restorePeerDraft(restoreDraft);
    return;
  }
  if (!config.model) {
    appendMessage("error", "Bitte ein Modell auswählen.");
    restorePeerDraft(restoreDraft);
    return;
  }
  if (!config.baseUrl) {
    appendMessage("error", "Dem Anbieter fehlt eine Base URL.");
    restorePeerDraft(restoreDraft);
    return;
  }

  busy = true;
  if (!peerRoom) input.value = "";
  updateSubmit();
  if (!peerRoom) {
    appendMessage("user", question);
    transcript.push({ role: "user", text: question });
    updateChatTitle();
    renderChatHistory();
    saveChat();
  }
  const bubble = appendMessage("assistant", "Antwort wird aus eigenem Wissen erstellt …");
  bubble.setAttribute("aria-live", "polite");
  if (peerRoom) bubble.dataset.speaker = `${peerName} · ${targetName(target)} (LLM)`;

  const base = { baseUrl: config.baseUrl, apiKey: config.apiKey, model: config.model, temperature: config.temperature, maxTokens: config.maxTokens };
  const wantsSources = SOURCE_TRIGGER.test(question);
  try {
    const draft = await streamReply({
      ...base,
      messages: [
        { role: "system", content: `${config.systemPrompt}\n\n${DRAFT_INSTRUCTIONS}${wantsSources ? `\n\n${KEYWORD_INSTRUCTIONS}` : ""}` },
        ...history.slice(-HISTORY_MESSAGES),
        { role: "user", content: question },
      ],
      bubble,
    });
    let answer = typeof draft.answer === "string" ? draft.answer : "";

    if (!wantsSources && normalizeConfidence(draft.confidence) >= CONFIDENCE_THRESHOLD) {
      renderSources([], question, "Antwort aus eigenem Wissen, nicht über Quellen geprüft.");
    } else {
      // Mit Keywords des LLMs suchen; ohne Keywords dient die Frage als Suchtext.
      const query = (wantsSources && keywordQuery(draft.keywords)) || question;
      bubble.textContent = "Quellen werden gesucht …";
      let sources = [];
      let context = "";
      let notice = "";
      try {
        ({ sources, context } = await retrieveSources(query, pickOpenRouter(vaultData().providers)));
      } catch (err) {
        notice = `Quellensuche fehlgeschlagen (${err.message}).`;
      }
      if (context) {
        bubble.textContent = "Entwurf wird mit Quellen geprüft …";
        const check = await streamReply({
          ...base,
          messages: [
            { role: "system", content: `${config.systemPrompt}\n\n${CHECK_INSTRUCTIONS}\n\nQuellenauszüge:\n\n${context}` },
            { role: "user", content: `Frage: ${question}\n\nEntwurf: ${answer}` },
          ],
          bubble,
        });
        if (typeof check.answer === "string" && check.answer) answer = check.answer;
        // Quellen erscheinen bei Signal des LLMs oder wenn der Nutzer sie ausdrücklich verlangt.
        const used = Array.isArray(check.sources) ? check.sources.map(String) : [];
        const shown = sources.filter((source) => used.includes(String(source.n)));
        const signal = wantsSources || check.uses_sources === true;
        renderSources(signal ? (shown.length ? shown : sources) : [], question, notice);
      } else {
        renderSources([], question, wantsSources && !notice ? "Keine passenden Quellen gefunden." : notice);
      }
    }

    history.push({ role: "user", content: question });
    if (answer.trim()) history.push({ role: "assistant", content: answer });
    const finalText = answer || "(leere Antwort)";
    transcript.push({ role: "assistant", text: finalText, sources: citationsOf(currentSources) });
    renderAnswer(bubble, finalText);
    if (peerRoom) {
      peerRoom.sendChat({
        id: crypto.randomUUID(),
        senderId: peerRoom.peerId,
        senderName: `${peerName} · ${targetName(target)} (LLM)`,
        role: "assistant",
        text: finalText,
        sources: citationsOf(currentSources),
      });
    }
    saveChat();
  } catch (err) {
    const text = `Fehler: ${err.message}`;
    bubble.className = "message error";
    bubble.textContent = text;
    transcript.push({ role: "error", text });
    if (peerRoom) {
      peerRoom.sendChat({
        id: crypto.randomUUID(),
        senderId: peerRoom.peerId,
        senderName: peerName,
        role: "error",
        text,
      });
    }
    saveChat();
  } finally {
    busy = false;
    updateSubmit();
    restorePeerDraft(restoreDraft);
  }
}

function mentionsPeer(text, name) {
  return Boolean(name && new RegExp(`(^|\\s)@${escapeRegExp(name)}(?=\\s|$|[,!?])`, "i").test(text));
}

function restorePeerDraft(draft) {
  if (draft && !input.value) {
    input.value = draft;
    updateSubmit();
  }
}

async function streamReply({ bubble, messages, ...config }) {
  let raw = "";
  let displayed = "";
  let started = false;
  let queue = Promise.resolve();
  bubble.classList.add("streaming");
  messagesEl.scrollTop = messagesEl.scrollHeight;
  try {
    await streamChat({
      ...config,
      messages,
      onToken(token) {
        raw += token;
        const answer = streamedAnswer(raw);
        if (answer.length > displayed.length) {
          const added = answer.slice(displayed.length);
          displayed = answer;
          if (!started) {
            started = true;
            bubble.textContent = "";
          }
          queue = queue.then(() => revealStreamText(bubble, added));
        }
      },
    });
    await queue;
  } finally {
    bubble.classList.remove("streaming");
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
  return parseReply(raw);
}

async function revealStreamText(bubble, added) {
  const frameSize = 2;
  let remaining = added;
  while (remaining) {
    const next = remaining.slice(0, frameSize);
    remaining = remaining.slice(frameSize);
    bubble.textContent += next;
    messagesEl.scrollTop = messagesEl.scrollHeight;
    await delay(STREAM_CHARACTER_DELAY);
  }
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// Liest einen noch nicht abgeschlossenen JSON-String aus dem Feld "answer".
function streamedAnswer(text) {
  const match = text.match(/"answer"\s*:\s*"((?:\\.|[^"\\])*)/);
  if (!match) return "";
  const encoded = match[1];
  let decoded = "";
  for (let index = 0; index < encoded.length; index += 1) {
    if (encoded[index] !== "\\") {
      decoded += encoded[index];
      continue;
    }
    const escape = encoded[++index];
    if (escape === undefined) break;
    const simple = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", '"': '"', "\\": "\\", "/": "/" };
    if (escape in simple) {
      decoded += simple[escape];
    } else if (escape === "u") {
      const hex = encoded.slice(index + 1, index + 5);
      if (!/^[0-9a-f]{4}$/i.test(hex)) break;
      decoded += String.fromCharCode(Number.parseInt(hex, 16));
      index += 4;
    } else {
      decoded += escape;
    }
  }
  return decoded;
}

// Das LLM antwortet mit JSON; ohne lesbares JSON gilt der Text als Antwort ohne Prüfsignal.
function parseReply(text) {
  const match = text.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      return JSON.parse(match[0]);
    } catch {
      // Fällt auf den Rohtext zurück.
    }
  }
  return { answer: text.trim() };
}

// Keywords des LLMs als Suchtext; leere oder ungültige Werte ergeben "".
function keywordQuery(keywords) {
  if (!Array.isArray(keywords)) return "";
  return keywords
    .map((keyword) => String(keyword).trim())
    .filter(Boolean)
    .slice(0, MAX_KEYWORDS)
    .join(" ");
}

// Sicherheit als Anteil zwischen 0 und 1; fehlende oder unlesbare Werte gelten als unsicher.
function normalizeConfidence(value) {
  let number = Number(value);
  if (!Number.isFinite(number)) return 0;
  if (number > 1) number /= 100;
  return Math.min(Math.max(number, 0), 1);
}

function appendMessage(role, text, speaker = "") {
  const bubble = el("div", `message ${role}`, text);
  if (speaker) bubble.dataset.speaker = speaker;
  messagesEl.append(bubble);
  messagesEl.scrollTop = messagesEl.scrollHeight;
  return bubble;
}

function renderAnswer(bubble, text, sources = currentSources) {
  const answer = normalizeAnswerText(text);
  bubble.replaceChildren();
  bubble.classList.add("rendered", "copyable");
  bubble.tabIndex = 0;
  bubble.setAttribute("role", "button");
  bubble.setAttribute("aria-label", "Nachricht kopieren");
  bubble.onclick = (event) => copyAssistantMessage(event, bubble, answer);
  bubble.onkeydown = (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    copyAssistantMessage(event, bubble, answer);
  };
  renderMarkdown(bubble, answer, sources);
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function normalizeAnswerText(text) {
  const value = String(text ?? "").trim();
  if (!value) return "";
  try {
    const parsed = JSON.parse(value);
    if (typeof parsed === "string") return parsed.trim();
    if (parsed && typeof parsed.answer === "string") return parsed.answer.trim();
  } catch {
    // Normale Markdown-Antworten sind kein JSON-Dokument.
  }
  return value;
}

function startsBlock(line) {
  return /^(?:#{1,6}\s+|>\s?|[-+*]\s+|\d+[.)]\s+|```)/.test(line);
}

function appendInline(parent, text, sources) {
  for (const part of text.split(/(\[\d+\]|\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*|__[^_]+__)/)) {
    if (!part) continue;
    const number = part.match(/^\[(\d+)\]$/)?.[1];
    if (number) {
      const source = sources.find((item) => String(item.n) === number);
      parent.append(source
        ? el("a", "cite", part, { href: source.url, target: "_blank", rel: "noopener noreferrer", title: source.title })
        : document.createTextNode(part));
      continue;
    }
    const link = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if (link && /^https?:\/\//i.test(link[2])) {
      parent.append(el("a", "message-link", link[1], {
        href: link[2],
        target: "_blank",
        rel: "noopener noreferrer",
      }));
      continue;
    }
    if ((part.startsWith("**") && part.endsWith("**")) || (part.startsWith("__") && part.endsWith("__"))) {
      parent.append(el("strong", null, part.slice(2, -2)));
      continue;
    }
    if (part.startsWith("*") && part.endsWith("*")) {
      parent.append(el("em", null, part.slice(1, -1)));
      continue;
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      parent.append(el("code", null, part.slice(1, -1)));
      continue;
    }
    parent.append(document.createTextNode(part));
  }
}

function renderMarkdown(parent, text, sources) {
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }
    if (/^```/.test(line.trim())) {
      const codeLines = [];
      index += 1;
      while (index < lines.length && !/^```/.test(lines[index].trim())) {
        codeLines.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      const pre = el("pre", "message-code");
      pre.append(el("code", null, codeLines.join("\n")));
      parent.append(pre);
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      const tag = `h${Math.min(heading[1].length, 4) + 1}`;
      const node = el(tag, "message-heading");
      appendInline(node, heading[2], sources);
      parent.append(node);
      index += 1;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const quote = el("blockquote");
      const quoteLines = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
        quoteLines.push(lines[index].replace(/^\s*>\s?/, ""));
        index += 1;
      }
      appendInline(quote, quoteLines.join("\n"), sources);
      parent.append(quote);
      continue;
    }
    const listMatch = line.match(/^\s*(?:([-+*])|(\d+)[.)])\s+(.+)$/);
    if (listMatch) {
      const ordered = Boolean(listMatch[2]);
      const list = document.createElement(ordered ? "ol" : "ul");
      while (index < lines.length) {
        const itemMatch = lines[index].match(/^\s*(?:([-+*])|(\d+)[.)])\s+(.+)$/);
        if (!itemMatch || Boolean(itemMatch[2]) !== ordered) break;
        const item = el("li");
        appendInline(item, itemMatch[3], sources);
        list.append(item);
        index += 1;
      }
      parent.append(list);
      continue;
    }
    const paragraphLines = [line.trim()];
    index += 1;
    while (index < lines.length && lines[index].trim() && !startsBlock(lines[index])) {
      paragraphLines.push(lines[index].trim());
      index += 1;
    }
    const paragraph = el("p");
    appendInline(paragraph, paragraphLines.join(" "), sources);
    parent.append(paragraph);
  }
}

function cleanCopyText(text) {
  let clean = normalizeAnswerText(text);
  clean = clean
    .replace(/```[^\n]*\n?/g, "")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-+*]\s+/gm, "• ")
    .replace(/(\*\*|__)/g, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:)[^)]+\)/g, "$1")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (/^(["“”])[\s\S]*\1$/.test(clean)) clean = clean.slice(1, -1);
  return clean;
}

async function copyAssistantMessage(event, bubble, sourceText) {
  if (event.target.closest("a") || bubble.classList.contains("streaming")) return;
  const plain = cleanCopyText(sourceText);
  const clone = bubble.cloneNode(true);
  clone.removeAttribute("role");
  clone.removeAttribute("tabindex");
  clone.removeAttribute("aria-label");
  const copy = document.createElement("textarea");
  copy.value = plain;
  try {
    if (navigator.clipboard?.write && globalThis.ClipboardItem) {
      await navigator.clipboard.write([new ClipboardItem({
        "text/plain": new Blob([plain], { type: "text/plain" }),
        "text/html": new Blob([clone.innerHTML], { type: "text/html" }),
      })]);
    } else {
      copy.setAttribute("aria-hidden", "true");
      document.body.append(copy);
      copy.select();
      if (!document.execCommand("copy")) throw new Error("Kopieren wurde vom Browser abgelehnt.");
      copy.remove();
    }
    bubble.classList.add("copied");
    window.setTimeout(() => bubble.classList.remove("copied"), 1600);
  } catch (err) {
    console.warn("Nachricht konnte nicht kopiert werden:", err);
    bubble.classList.add("copy-failed");
    window.setTimeout(() => bubble.classList.remove("copy-failed"), 1600);
  } finally {
    copy.remove();
  }
}

// Nur die Felder, die für die Zitat-Links nötig sind.
function citationsOf(sources) {
  return sources.map(({ n, title, url }) => ({ n, title, url }));
}

function renderSources(sources, question = "", notice = "") {
  currentSources = sources;
  sourcesState = { sources, question, notice };
  saveChat();
  const parts = [el("h2", null, "Quellen")];
  if (question) parts.push(el("p", "sources-query", `Frage: ${question}`));
  if (notice) parts.push(el("p", "hint", notice));
  if (sources.length) {
    const list = el("ol", "sources-list");
    for (const source of sources) list.append(sourceItem(source));
    parts.push(list);
  } else {
    parts.push(el("p", "sources-empty", question ? "Keine Quellen für diese Antwort." : "Noch keine Quellen."));
  }
  sourcesPanel.replaceChildren(...parts);
  sourcesCount.textContent = sources.length ? `(${sources.length})` : "";
}

function sourceItem(source) {
  const item = el("li", "source");
  item.id = `source-${source.n}`;
  const heading = el("div");
  heading.append(el("span", "source-number", `[${source.n}]`));
  heading.append(el("a", "source-title", source.title, { href: source.url, target: "_blank", rel: "noopener noreferrer" }));
  item.append(heading);
  for (const passage of source.passages) item.append(el("p", "source-passage", passage.text));
  return item;
}
