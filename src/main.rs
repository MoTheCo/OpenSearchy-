use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        DefaultBodyLimit, Path, Query, State,
    },
    http::{header, HeaderMap, StatusCode},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use copilot_sdk::{
    Client, ClientMode, ClientOptions, CreateSessionOptions, MessageOptions, SystemMessageConfig,
};
use ml_kem::{
    kem::{Decapsulate, Encapsulate, Generate, KeyExport, TryKeyInit},
    Ciphertext, DecapsulationKey, EncapsulationKey, MlKem768, Seed,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, path::PathBuf, sync::Arc};
use tokio::sync::{mpsc, Mutex};
use zeroize::{Zeroize, Zeroizing};

const INDEX: &str = include_str!("index.html");
const APP: &str = include_str!("app.js");
const STYLE: &str = include_str!("style.css");
const MODULES: &[(&str, &str)] = &[
    ("dom.js", include_str!("dom.js")),
    ("vault.js", include_str!("vault.js")),
    ("store.js", include_str!("store.js")),
    ("llm.js", include_str!("llm.js")),
    ("models.js", include_str!("models.js")),
    ("rag.js", include_str!("rag.js")),
    ("search-providers.js", include_str!("search-providers.js")),
    ("search-i18n.js", include_str!("search-i18n.js")),
    ("map-routing.js", include_str!("map-routing.js")),
    ("peer-chat.js", include_str!("peer-chat.js")),
    ("chat.js", include_str!("chat.js")),
    ("settings.js", include_str!("settings.js")),
    ("views.js", include_str!("views.js")),
];
// Nur diese Datensätze dürfen gelesen und geschrieben werden; der Inhalt ist im Browser verschlüsselt.
const STORE_NAMES: &[&str] = &["vault"];

#[tokio::main]
async fn main() {
    let signal_state = SignalState::default();
    let app = Router::new()
        .route("/", get(index))
        .route("/app.js", get(app_js))
        .route("/style.css", get(style))
        .route("/js/{name}", get(module))
        .route("/api/search/serpapi", get(serpapi_search))
        .route("/api/maps/directions", axum::routing::post(map_directions))
        .route("/api/images/wikimedia", get(wikimedia_images))
        .route("/api/maps/search", get(map_search))
        .route("/api/maps/nearby", get(map_nearby))
        .route("/api/copilot/v1/models", get(copilot_models))
        .route("/api/copilot/v1/chat/completions", post(copilot_chat))
        .route("/api/crypto/mlkem/keygen", post(mlkem_keygen))
        .route("/api/crypto/mlkem/encapsulate", post(mlkem_encapsulate))
        .route("/api/crypto/mlkem/decapsulate", post(mlkem_decapsulate))
        .route("/api/chat/rooms/{room_id}/signal", get(room_signal))
        .route(
            "/api/store/{name}",
            get(read_record).put(write_record).delete(delete_record),
        )
        .layer(DefaultBodyLimit::max(32 * 1024 * 1024))
        .with_state(signal_state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:3000")
        .await
        .expect("Port 3000 ist belegt");
    println!("OpenSearchy läuft auf http://127.0.0.1:3000");
    axum::serve(listener, app).await.expect("Serverfehler");
}

#[derive(Deserialize)]
struct CopilotChatRequest {
    messages: Vec<CopilotMessage>,
    model: Option<String>,
}

#[derive(Deserialize)]
struct CopilotMessage {
    role: String,
    content: String,
}

fn copilot_request_prompt(request: &CopilotChatRequest) -> Result<(String, String), &'static str> {
    if request.messages.is_empty() || request.messages.len() > 50 {
        return Err("Die Nachrichtenanzahl muss zwischen 1 und 50 liegen.");
    }
    if request
        .model
        .as_deref()
        .is_some_and(|model| model.is_empty() || model.len() > 128)
    {
        return Err("Ungültige Modell-ID.");
    }

    let mut system = Vec::new();
    let mut conversation = Vec::new();
    let mut total_chars = 0;
    for message in &request.messages {
        if !matches!(message.role.as_str(), "system" | "user" | "assistant")
            || message.content.chars().count() > 32_000
        {
            return Err("Ungültige Rolle oder Nachricht zu lang.");
        }
        total_chars += message.content.chars().count();
        if total_chars > 100_000 {
            return Err("Der Chatverlauf ist zu lang.");
        }
        match message.role.as_str() {
            "system" => system.push(message.content.as_str()),
            "user" | "assistant" => {
                let role = if message.role == "user" {
                    "Nutzer"
                } else {
                    "Assistent"
                };
                conversation.push(format!("{role}: {}", message.content));
            }
            _ => unreachable!(),
        }
    }

    if !conversation
        .iter()
        .any(|message| message.starts_with("Nutzer: "))
    {
        return Err("Mindestens eine Nutzernachricht ist erforderlich.");
    }

    Ok((system.join("\n\n"), conversation.join("\n\n")))
}

fn copilot_origin_allowed(headers: &HeaderMap) -> bool {
    headers.get(header::ORIGIN).is_none_or(|origin| {
        matches!(
            origin.to_str().ok(),
            Some("http://127.0.0.1:3000" | "http://localhost:3000")
        )
    })
}

fn decode_mlkem_bytes(value: &str, expected_len: usize) -> Result<Vec<u8>, &'static str> {
    let bytes = BASE64.decode(value).map_err(|_| "Ungültige ML-KEM-Daten.")?;
    if bytes.len() != expected_len {
        return Err("Ungültige ML-KEM-Datenlänge.");
    }
    Ok(bytes)
}

fn mlkem_keypair() -> Result<(Vec<u8>, Zeroizing<Vec<u8>>), &'static str> {
    let decapsulation_key = DecapsulationKey::<MlKem768>::try_generate()
        .map_err(|_| "Der sichere Zufallszahlengenerator ist fehlgeschlagen.")?;
    let public_key = decapsulation_key.encapsulation_key().to_bytes();
    let private_seed = decapsulation_key
        .to_seed()
        .ok_or("Der ML-KEM-Schlüssel konnte nicht exportiert werden.")?;
    Ok((public_key.to_vec(), Zeroizing::new(private_seed.to_vec())))
}

fn mlkem_encapsulate_bytes(
    public_key: &[u8],
) -> Result<(Vec<u8>, Zeroizing<Vec<u8>>), &'static str> {
    let public_key = <EncapsulationKey<MlKem768> as TryKeyInit>::new_from_slice(public_key)
        .map_err(|_| "Ungültiger ML-KEM-Public-Key.")?;
    let (ciphertext, shared_secret) = public_key.encapsulate();
    Ok((ciphertext.to_vec(), Zeroizing::new(shared_secret.to_vec())))
}

fn mlkem_decapsulate_bytes(
    private_seed: &[u8],
    ciphertext: &[u8],
) -> Result<Zeroizing<Vec<u8>>, &'static str> {
    let private_seed = Seed::try_from(private_seed).map_err(|_| "Ungültiger ML-KEM-Private-Key.")?;
    let private_key = DecapsulationKey::<MlKem768>::from_seed(private_seed);
    let ciphertext = Ciphertext::<MlKem768>::try_from(ciphertext)
        .map_err(|_| "Ungültiger ML-KEM-Ciphertext.")?;
    Ok(Zeroizing::new(
        private_key.decapsulate(&ciphertext).to_vec(),
    ))
}

async fn mlkem_keygen(headers: HeaderMap) -> Response {
    if !copilot_origin_allowed(&headers) {
        return copilot_error(StatusCode::FORBIDDEN, "Ungültiger Anfrage-Ursprung.");
    }
    match mlkem_keypair() {
        Ok((public_key, private_seed)) => Json(json!({
            "publicKey": BASE64.encode(public_key),
            "privateSeed": BASE64.encode(private_seed.as_slice())
        }))
        .into_response(),
        Err(error) => copilot_error(StatusCode::INTERNAL_SERVER_ERROR, error),
    }
}

#[derive(Deserialize)]
struct MlKemEncapsulateRequest {
    public_key: String,
}

async fn mlkem_encapsulate(
    headers: HeaderMap,
    Json(request): Json<MlKemEncapsulateRequest>,
) -> Response {
    if !copilot_origin_allowed(&headers) {
        return copilot_error(StatusCode::FORBIDDEN, "Ungültiger Anfrage-Ursprung.");
    }
    let public_key = match decode_mlkem_bytes(&request.public_key, 1184) {
        Ok(bytes) => bytes,
        Err(error) => return copilot_error(StatusCode::BAD_REQUEST, error),
    };
    match mlkem_encapsulate_bytes(&public_key) {
        Ok((ciphertext, shared_secret)) => Json(json!({
            "ciphertext": BASE64.encode(ciphertext),
            "sharedSecret": BASE64.encode(shared_secret.as_slice())
        }))
        .into_response(),
        Err(error) => copilot_error(StatusCode::BAD_REQUEST, error),
    }
}

#[derive(Deserialize)]
struct MlKemDecapsulateRequest {
    private_seed: String,
    ciphertext: String,
}

async fn mlkem_decapsulate(
    headers: HeaderMap,
    Json(mut request): Json<MlKemDecapsulateRequest>,
) -> Response {
    if !copilot_origin_allowed(&headers) {
        return copilot_error(StatusCode::FORBIDDEN, "Ungültiger Anfrage-Ursprung.");
    }
    let private_seed = match decode_mlkem_bytes(&request.private_seed, 64) {
        Ok(bytes) => Zeroizing::new(bytes),
        Err(error) => return copilot_error(StatusCode::BAD_REQUEST, error),
    };
    request.private_seed.zeroize();
    let ciphertext = match decode_mlkem_bytes(&request.ciphertext, 1088) {
        Ok(bytes) => bytes,
        Err(error) => return copilot_error(StatusCode::BAD_REQUEST, error),
    };
    match mlkem_decapsulate_bytes(&private_seed, &ciphertext) {
        Ok(shared_secret) => Json(json!({"sharedSecret": BASE64.encode(shared_secret.as_slice())})).into_response(),
        Err(error) => copilot_error(StatusCode::BAD_REQUEST, error),
    }
}

fn copilot_error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({"error":{"message":message.into()}}))).into_response()
}

async fn start_copilot() -> Result<Client, String> {
    let options = ClientOptions::new(ClientMode::CodingAgent)
        .with_observability(|options| options.with_disable_client_telemetry(true));
    Client::start(options)
        .await
        .map_err(|error| error.to_string())
}

async fn copilot_models(headers: HeaderMap) -> Response {
    if !copilot_origin_allowed(&headers) {
        return copilot_error(StatusCode::FORBIDDEN, "Ungültiger Anfrage-Ursprung.");
    }
    let client = match start_copilot().await {
        Ok(client) => client,
        Err(error) => return copilot_error(StatusCode::BAD_GATEWAY, error),
    };
    let result = client.list_models().await;
    if let Err(error) = client.stop().await {
        eprintln!("Copilot CLI konnte nicht sauber beendet werden: {error}");
    }
    match result {
        Ok(models) => Json(json!({
            "data": models.into_iter().map(|model| json!({
                "id": model.id,
                "object": "model",
                "owned_by": "GitHub Copilot"
            })).collect::<Vec<_>>()
        }))
        .into_response(),
        Err(error) => copilot_error(StatusCode::BAD_GATEWAY, error.to_string()),
    }
}

async fn copilot_chat(headers: HeaderMap, Json(request): Json<CopilotChatRequest>) -> Response {
    if !copilot_origin_allowed(&headers) {
        return copilot_error(StatusCode::FORBIDDEN, "Ungültiger Anfrage-Ursprung.");
    }
    let (system, prompt) = match copilot_request_prompt(&request) {
        Ok(prompt) => prompt,
        Err(error) => return copilot_error(StatusCode::BAD_REQUEST, error),
    };
    let client = match start_copilot().await {
        Ok(client) => client,
        Err(error) => return copilot_error(StatusCode::BAD_GATEWAY, error),
    };

    let mut options = CreateSessionOptions::default()
        .with_working_directory(std::env::temp_dir())
        .with_system_message(
            SystemMessageConfig::new()
                .with_mode("replace")
                .with_content(format!(
                    "{system}\n\nYou are a conversational assistant. Do not use tools, \
                     access files, or perform actions."
                )),
        )
        .with_tools(|tools| tools.with_available_tools(std::iter::empty::<String>()))
        .with_extensions(|extensions| extensions.with_enabled(false))
        .with_mcp(|mcp| mcp.with_servers(Default::default()))
        .with_agents(|agents| {
            agents
                .with_included_builtin_agents(std::iter::empty::<String>())
                .with_definitions(std::iter::empty())
                .with_directories(std::iter::empty::<PathBuf>())
        })
        .with_skills(|skills| {
            skills
                .with_enabled(false)
                .with_included_builtin_skills(std::iter::empty::<String>())
                .with_directories(std::iter::empty::<PathBuf>())
        });
    options.enable_config_discovery = Some(false);
    if let Some(model) = request.model.as_deref().filter(|model| *model != "auto") {
        options = options.with_model(model);
    }

    let result = async {
        let session = client
            .create_session(options)
            .await
            .map_err(|error| error.to_string())?;
        let response = session
            .send_and_wait(MessageOptions::new(prompt))
            .await
            .map_err(|error| error.to_string())?;
        response
            .and_then(|event| {
                event
                    .data
                    .get("content")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .ok_or_else(|| "Copilot hat keine Textantwort zurückgegeben.".to_owned())
    }
    .await;
    if let Err(error) = client.stop().await {
        eprintln!("Copilot CLI konnte nicht sauber beendet werden: {error}");
    }
    match result {
        Ok(content) => {
            let chunk = json!({"choices":[{"index":0,"delta":{"content":content}}]});
            let body = format!("data: {chunk}\n\ndata: [DONE]\n\n");
            (
                [(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")],
                body,
            )
                .into_response()
        }
        Err(error) => copilot_error(StatusCode::BAD_GATEWAY, error),
    }
}

#[derive(Clone, Default)]
struct SignalState(Arc<Mutex<HashMap<String, SignalRoom>>>);

struct SignalPeer {
    name: String,
    sender: mpsc::UnboundedSender<String>,
}

struct SignalRoom {
    token: String,
    host_id: String,
    approved: HashMap<String, SignalPeer>,
    pending: HashMap<String, SignalPeer>,
}

async fn room_signal(
    State(state): State<SignalState>,
    Path(room_id): Path<String>,
    upgrade: WebSocketUpgrade,
) -> Response {
    upgrade.on_upgrade(move |socket| handle_room_signal(socket, state, room_id))
}

async fn handle_room_signal(mut socket: WebSocket, state: SignalState, room_id: String) {
    let Some(Ok(Message::Text(initial))) = socket.recv().await else {
        return;
    };
    let Ok(initial) = serde_json::from_str::<Value>(&initial) else {
        let _ = socket.send(Message::Text(json!({"type":"error","message":"Ungültige Anmeldung."}).to_string().into())).await;
        return;
    };
    let Some(kind) = initial["type"].as_str() else {
        return;
    };
    let Some(peer_id) = initial["peerId"].as_str().filter(|value| !value.is_empty() && value.len() <= 64) else {
        return;
    };
    let name = initial["name"].as_str().unwrap_or("").trim();
    if name.is_empty() || name.chars().count() > 40 || room_id.len() > 64 {
        let _ = socket.send(Message::Text(json!({"type":"error","message":"Name oder Raumkennung ist ungültig."}).to_string().into())).await;
        return;
    }

    let (sender, mut receiver) = mpsc::unbounded_channel::<String>();
    let registered = {
        let mut rooms = state.0.lock().await;
        match kind {
            "create" => {
                let token = initial["token"].as_str().unwrap_or("");
                if token.len() < 32 || rooms.contains_key(&room_id) || rooms.len() >= 256 {
                    false
                } else {
                    let mut approved = HashMap::new();
                    approved.insert(peer_id.to_owned(), SignalPeer { name: name.to_owned(), sender: sender.clone() });
                    rooms.insert(room_id.clone(), SignalRoom {
                        token: token.to_owned(),
                        host_id: peer_id.to_owned(),
                        approved,
                        pending: HashMap::new(),
                    });
                    true
                }
            }
            "join" => {
                let token = initial["token"].as_str().unwrap_or("");
                if let Some(room) = rooms.get_mut(&room_id).filter(|room| room.token == token) {
                    if room.approved.contains_key(peer_id) || room.pending.contains_key(peer_id)
                        || room.approved.len() >= 12 || room.pending.len() >= 20
                    {
                        false
                    } else if let Some(host) = room.approved.get(&room.host_id).map(|peer| peer.sender.clone()) {
                        room.pending.insert(peer_id.to_owned(), SignalPeer {
                            name: name.to_owned(),
                            sender: sender.clone(),
                        });
                        let _ = host.send(json!({"type":"join-request","peerId":peer_id,"name":name}).to_string());
                        true
                    } else {
                        false
                    }
                } else {
                    false
                }
            }
            _ => false,
        }
    };
    if !registered {
        let _ = socket.send(Message::Text(json!({"type":"error","message":"Raum nicht gefunden oder Anmeldung abgelehnt."}).to_string().into())).await;
        return;
    }
    let _ = socket.send(Message::Text(json!({"type":if kind == "create" {"created"} else {"pending"}}).to_string().into())).await;

    loop {
        tokio::select! {
            outgoing = receiver.recv() => {
                let Some(text) = outgoing else { break; };
                if socket.send(Message::Text(text.into())).await.is_err() { break; }
            }
            incoming = socket.recv() => {
                let Some(Ok(Message::Text(text))) = incoming else { break; };
                let Ok(message) = serde_json::from_str::<Value>(&text) else { continue; };
                let event_type = message["type"].as_str().unwrap_or("");
                match event_type {
                    "approve" | "reject" => {
                        let target_id = message["peerId"].as_str().unwrap_or("");
                        let mut rooms = state.0.lock().await;
                        if let Some(room) = rooms.get_mut(&room_id).filter(|room| room.host_id == peer_id) {
                            if event_type == "approve" {
                                if let Some(peer) = room.pending.remove(target_id) {
                                    let _ = peer.sender.send(json!({"type":"approved","peerId":target_id}).to_string());
                                    room.approved.insert(target_id.to_owned(), peer);
                                    let roster: Vec<_> = room.approved.iter().map(|(id, peer)| json!({"peerId":id,"name":peer.name})).collect();
                                    let event = json!({"type":"peer-joined","peerId":target_id,"name":room.approved[target_id].name,"participants":roster}).to_string();
                                    for peer in room.approved.values() { let _ = peer.sender.send(event.clone()); }
                                }
                            } else if let Some(peer) = room.pending.remove(target_id) {
                                let _ = peer.sender.send(json!({"type":"rejected"}).to_string());
                            }
                        }
                    }
                    "signal" => {
                        let target_id = message["to"].as_str().unwrap_or("");
                        let mut rooms = state.0.lock().await;
                        if let Some(room) = rooms.get_mut(&room_id) {
                            if room.approved.contains_key(peer_id) && room.approved.contains_key(target_id) {
                                if let Some(target) = room.approved.get(target_id) {
                                    let _ = target.sender.send(json!({"type":"signal","from":peer_id,"data":message["data"]}).to_string());
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    let mut rooms = state.0.lock().await;
    let remove_room = if let Some(room) = rooms.get_mut(&room_id) {
        if peer_id == room.host_id {
            for (id, peer) in room.approved.iter().chain(room.pending.iter()) {
                if id != peer_id { let _ = peer.sender.send(json!({"type":"room-closed"}).to_string()); }
            }
            true
        } else {
            room.pending.remove(peer_id);
            if room.approved.remove(peer_id).is_some() {
                let event = json!({"type":"peer-left","peerId":peer_id}).to_string();
                for peer in room.approved.values() { let _ = peer.sender.send(event.clone()); }
            }
            false
        }
    } else {
        false
    };
    if remove_room { rooms.remove(&room_id); }
}

#[derive(Deserialize)]
struct ImageQuery {
    q: String,
}

#[derive(Deserialize)]
struct SerpApiQuery {
    q: Option<String>,
    engine: String,
    start: Option<usize>,
    client: Option<String>,
    country: Option<String>,
    lang: Option<String>,
    place_id: Option<String>,
    data_id: Option<String>,
    lat: Option<f64>,
    lon: Option<f64>,
}

#[derive(Deserialize)]
struct DirectionsQuery {
    origin: String,
    lat: f64,
    lon: f64,
    mode: String,
    country: Option<String>,
    lang: Option<String>,
}

fn directions_params(query: &DirectionsQuery) -> Option<Vec<(&'static str, String)>> {
    let origin = query.origin.trim();
    let mode = match query.mode.as_str() {
        "driving" => "0",
        "walking" => "2",
        "transit" => "3",
        _ => return None,
    };
    if origin.is_empty() || origin.chars().count() > 200
        || !query.lat.is_finite() || !(-90.0..=90.0).contains(&query.lat)
        || !query.lon.is_finite() || !(-180.0..=180.0).contains(&query.lon)
    {
        return None;
    }
    Some(vec![
        ("start_addr", origin.to_owned()),
        ("end_coords", format!("{},{}", query.lat, query.lon)),
        ("travel_mode", mode.to_owned()),
        ("distance_unit", "0".to_owned()),
    ])
}

fn is_supported_serpapi_engine(engine: &str) -> bool {
    matches!(
        engine,
        "google"
            | "youtube"
            | "amazon"
            | "ebay"
            | "bing"
            | "duckduckgo"
            | "yahoo"
            | "walmart"
            | "google_news"
            | "google_maps"
            | "google_images"
            | "google_autocomplete"
            | "amazon_autocomplete"
    )
}

fn serpapi_search_term_parameter(engine: &str) -> &'static str {
    match engine {
        "youtube" => "search_query",
        "amazon" | "amazon_autocomplete" => "k",
        "ebay" => "_nkw",
        "yahoo" => "p",
        "walmart" => "query",
        _ => "q",
    }
}

fn sanitized_serpapi_error(body: &[u8], api_key: &str) -> String {
    let message = serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .and_then(|value| {
            value
                .get("error")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned)
        })
        .unwrap_or_else(|| "Unbekannter Fehler.".to_owned());
    let message = if api_key.is_empty() {
        message
    } else {
        message.replace(api_key, "[geschwärzt]")
    };
    message.chars().take(300).collect()
}

fn normalize_country(value: Option<&str>) -> Option<String> {
    let code = value?.trim();
    (code.len() == 2 && code.chars().all(|c| c.is_ascii_alphabetic()))
        .then(|| code.to_ascii_uppercase())
}

fn normalize_lang(value: Option<&str>) -> Option<String> {
    let code = value?.trim();
    (code.len() == 2 && code.chars().all(|c| c.is_ascii_alphabetic()))
        .then(|| code.to_ascii_lowercase())
}

fn region_from_accept_language(headers: &HeaderMap) -> (Option<String>, Option<String>) {
    let Some(header_val) = headers
        .get(header::ACCEPT_LANGUAGE)
        .and_then(|v| v.to_str().ok())
    else {
        return (None, None);
    };
    let first = header_val.split(',').next().unwrap_or("").split(';').next().unwrap_or("").trim();
    let mut parts = first.split(['-', '_']);
    let lang = normalize_lang(parts.next());
    let country = parts.find_map(|part| normalize_country(Some(part)));
    (country, lang)
}

fn resolve_region(
    headers: &HeaderMap,
    country: Option<&str>,
    lang: Option<&str>,
) -> (Option<String>, Option<String>) {
    let (header_country, header_lang) = region_from_accept_language(headers);
    (
        normalize_country(country).or(header_country),
        normalize_lang(lang).or(header_lang),
    )
}

fn serpapi_region_params(
    engine: &str,
    country: Option<&str>,
    lang: Option<&str>,
) -> Vec<(&'static str, String)> {
    let mut params = Vec::new();
    match engine {
        "duckduckgo" => {
            // DuckDuckGo uses its own region codes rather than arbitrary country-language pairs.
            const REGIONS: &str = "ar-es au-en at-de be-fr be-nl br-pt bg-bg ca-en ca-fr cl-es cn-zh co-es hr-hr cz-cs dk-da ee-et fi-fi fr-fr de-de gr-el hk-tzh hu-hu is-is in-en id-en ie-en il-en it-it jp-jp kr-kr lv-lv lt-lt my-en mx-es nl-nl nz-en no-no pk-en pe-es ph-en pl-pl pt-pt ro-ro ru-ru xa-ar sg-en sk-sk sl-sl za-en es-ca es-es se-sv ch-de ch-fr tw-tzh th-en tr-tr us-en us-es ua-uk uk-en vn-en";
            if let Some(country) = country {
                let code = match country {
                    "GB" => "uk",
                    "SA" => "xa",
                    "SI" => "sl",
                    _ => country,
                }.to_ascii_lowercase();
                let matching = |region: &&str| region.starts_with(&format!("{code}-"));
                let regions: Vec<_> = REGIONS.split_whitespace().filter(matching).collect();
                let preferred = lang.and_then(|language| regions.iter().find(|region| region.split_once('-').is_some_and(|(_, l)| l == language)));
                if let Some(region) = preferred.or_else(|| regions.first()) {
                    params.push(("kl", (*region).to_owned()));
                }
            }
        }
        "google_autocomplete" => {
            if let Some(c) = country {
                params.push(("gl", c.to_ascii_lowercase()));
            }
            if let Some(l) = lang {
                params.push(("hl", l.to_owned()));
            }
        }
        "google" | "google_news" | "google_maps" | "google_images" => {
            if let Some(c) = country {
                params.push(("gl", c.to_ascii_lowercase()));
                let domain = match c {
                    "DE" => Some("google.de"),
                    "AT" => Some("google.at"),
                    "CH" => Some("google.ch"),
                    "GB" => Some("google.co.uk"),
                    "FR" => Some("google.fr"),
                    "ES" => Some("google.es"),
                    "IT" => Some("google.it"),
                    "NL" => Some("google.nl"),
                    "PL" => Some("google.pl"),
                    "SE" => Some("google.se"),
                    "BE" => Some("google.be"),
                    "PT" => Some("google.pt"),
                    "JP" => Some("google.co.jp"),
                    "CA" => Some("google.ca"),
                    "AU" => Some("google.com.au"),
                    "US" => Some("google.com"),
                    _ => None,
                };
                if let Some(d) = domain {
                    params.push(("google_domain", d.to_owned()));
                }
            }
            if let Some(l) = lang {
                params.push(("hl", l.to_owned()));
            }
        }
        "bing" => {
            if let Some(c) = country {
                params.push(("cc", c.to_owned()));
                if let Some(l) = lang {
                    params.push(("mkt", format!("{l}-{c}")));
                }
            }
        }
        "youtube" => {
            if let Some(c) = country {
                params.push(("gl", c.to_owned()));
            }
            if let Some(l) = lang {
                params.push(("hl", l.to_owned()));
            }
        }
        "amazon" | "amazon_autocomplete" => {
            if let Some(c) = country {
                let domain = match c {
                    "DE" | "AT" => Some("amazon.de"),
                    "GB" => Some("amazon.co.uk"),
                    "FR" => Some("amazon.fr"),
                    "ES" => Some("amazon.es"),
                    "IT" => Some("amazon.it"),
                    "NL" => Some("amazon.nl"),
                    "PL" => Some("amazon.pl"),
                    "SE" => Some("amazon.se"),
                    "BE" => Some("amazon.com.be"),
                    "JP" => Some("amazon.co.jp"),
                    "CA" => Some("amazon.ca"),
                    "AU" => Some("amazon.com.au"),
                    "US" => Some("amazon.com"),
                    _ => None,
                };
                if let Some(d) = domain {
                    params.push(("amazon_domain", d.to_owned()));
                }
            }
        }
        "ebay" => {
            if let Some(c) = country {
                let domain = match c {
                    "DE" => Some("ebay.de"),
                    "AT" => Some("ebay.at"),
                    "CH" => Some("ebay.ch"),
                    "GB" => Some("ebay.co.uk"),
                    "FR" => Some("ebay.fr"),
                    "ES" => Some("ebay.es"),
                    "IT" => Some("ebay.it"),
                    "NL" => Some("ebay.nl"),
                    "PL" => Some("ebay.pl"),
                    "BE" => Some("ebay.be"),
                    "CA" => Some("ebay.ca"),
                    "AU" => Some("ebay.com.au"),
                    "US" => Some("ebay.com"),
                    _ => None,
                };
                if let Some(d) = domain {
                    params.push(("ebay_domain", d.to_owned()));
                }
            }
        }
        "yahoo" => {
            if let Some(c) = country {
                params.push(("vc", c.to_ascii_lowercase()));
            }
            if let Some(l) = lang {
                params.push(("vl", format!("lang_{l}")));
            }
        }
        _ => {}
    }
    params
}

fn serpapi_query_params(query: &SerpApiQuery) -> Option<Vec<(&'static str, String)>> {
    if !is_supported_serpapi_engine(&query.engine) {
        return None;
    }
    if let Some(client) = query.client.as_deref() {
        if query.engine != "google_autocomplete" || !matches!(client, "youtube" | "gws-wiz-local") {
            return None;
        }
    }
    let detail = query.place_id.is_some() || query.data_id.is_some()
        || query.lat.is_some() || query.lon.is_some();
    if detail && query.start.is_some() {
        return None;
    }
    if !detail {
        let q = query.q.as_deref()?.trim();
        if q.is_empty() || q.chars().count() > 200 {
            return None;
        }
        let paginated_engine = matches!(
            query.engine.as_str(),
            "google" | "youtube" | "amazon" | "ebay" | "bing" | "duckduckgo" | "yahoo" | "walmart" | "google_news"
        );
        if query.start.is_some_and(|start| start > 90 || !paginated_engine) {
            return None;
        }
        let mut params = vec![(serpapi_search_term_parameter(&query.engine), q.to_owned())];
        if let Some(client) = query.client.as_deref() {
            params.push(("client", client.to_owned()));
        }
        if let Some(start) = query.start.filter(|start| *start > 0) {
            params.push(("start", start.to_string()));
        }
        return Some(params);
    }
    if query.engine != "google_maps" || query.q.is_some() {
        return None;
    }
    if let Some(id) = query.place_id.as_deref() {
        if query.data_id.is_some() || query.lat.is_some() || query.lon.is_some()
            || id.is_empty() || id.len() > 200
            || !id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        {
            return None;
        }
        return Some(vec![("type", "place".to_owned()), ("place_id", id.to_owned())]);
    }
    let id = query.data_id.as_deref()?;
    let (left, right) = id.split_once(':')?;
    let valid_hex = |part: &str| {
        part.strip_prefix("0x")
            .is_some_and(|hex| !hex.is_empty() && hex.len() <= 16 && hex.bytes().all(|c| c.is_ascii_hexdigit()))
    };
    let (lat, lon) = (query.lat?, query.lon?);
    if !valid_hex(left) || !valid_hex(right) || !lat.is_finite() || !lon.is_finite()
        || !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon)
    {
        return None;
    }
    Some(vec![
        ("type", "place".to_owned()),
        ("data", format!("!4m5!3m4!1s{id}!8m2!3d{lat}!4d{lon}")),
    ])
}

async fn serpapi_search(headers: HeaderMap, Query(query): Query<SerpApiQuery>) -> Response {
    let Some(search_params) = serpapi_query_params(&query) else {
        return (StatusCode::BAD_REQUEST, "Ungültige SerpApi-Suchanfrage.").into_response();
    };
    let (country, lang) = resolve_region(&headers, query.country.as_deref(), query.lang.as_deref());
    serpapi_request(&headers, &query.engine, search_params, country.as_deref(), lang.as_deref()).await
}

async fn map_directions(headers: HeaderMap, Json(query): Json<DirectionsQuery>) -> Response {
    let Some(params) = directions_params(&query) else {
        return (StatusCode::BAD_REQUEST, "Ungültige Routenanfrage.").into_response();
    };
    let (country, lang) = resolve_region(&headers, query.country.as_deref(), query.lang.as_deref());
    serpapi_request(&headers, "google_maps_directions", params, country.as_deref(), lang.as_deref()).await
}

async fn serpapi_request(
    headers: &HeaderMap,
    engine: &str,
    search_params: Vec<(&'static str, String)>,
    country: Option<&str>,
    lang: Option<&str>,
) -> Response {
    let Some(api_key) = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .filter(|value| !value.is_empty())
    else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let mut url = reqwest::Url::parse("https://serpapi.com/search.json")
        .expect("SerpApi-URL ist ungültig");
    {
        let mut pairs = url.query_pairs_mut();
        pairs
            .append_pair("engine", engine)
            .append_pair("api_key", api_key);
        for (key, value) in search_params {
            pairs.append_pair(key, &value);
        }
        let region_params = if engine == "google_maps_directions" {
            [country.map(|c| ("gl", c.to_ascii_lowercase())), lang.map(|l| ("hl", l.to_owned()))]
                .into_iter().flatten().collect()
        } else {
            serpapi_region_params(engine, country, lang)
        };
        for (key, value) in region_params {
            pairs.append_pair(key, &value);
        }
    }
    let url = url.to_string();
    let upstream = match reqwest::Client::new().get(url).send().await {
        Ok(response) => response,
        Err(_) => {
            eprintln!("SerpApi-Suche fehlgeschlagen.");
            return (StatusCode::BAD_GATEWAY, "SerpApi ist nicht erreichbar.").into_response();
        }
    };
    let status = upstream.status();
    if !status.is_success() {
        let body = match upstream.bytes().await {
            Ok(body) => body,
            Err(_) => {
                eprintln!("SerpApi-Fehlerantwort konnte nicht gelesen werden.");
                return (
                    StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY),
                    format!("SerpApi antwortet mit HTTP {status}; Fehlerdetails nicht verfügbar."),
                )
                    .into_response();
            }
        };
        let detail = sanitized_serpapi_error(&body, api_key);
        return (
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY),
            format!("SerpApi meldet: {detail}"),
        )
            .into_response();
    }
    let bytes = match upstream.bytes().await {
        Ok(bytes) => bytes,
        Err(err) => {
            eprintln!("SerpApi-Antwort konnte nicht gelesen werden: {err}");
            return StatusCode::BAD_GATEWAY.into_response();
        }
    };
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
        bytes,
    )
        .into_response()
}

async fn image_proxy(url: String, provider_name: &str) -> Response {
    let client = reqwest::Client::builder()
        .user_agent("OpenSearchy/0.1")
        .build()
        .expect("HTTP-Client konnte nicht erstellt werden");
    let upstream = match client.get(url).header(header::ACCEPT, "application/json").send().await {
        Ok(response) => response,
        Err(err) => {
            eprintln!("{provider_name}-Bildsuche fehlgeschlagen: {err}");
            return (
                StatusCode::BAD_GATEWAY,
                format!("{provider_name} ist nicht erreichbar."),
            )
                .into_response();
        }
    };
    let status = upstream.status();
    let content_type = upstream
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("application/json")
        .to_owned();
    let bytes = match upstream.bytes().await {
        Ok(bytes) => bytes,
        Err(err) => {
            eprintln!("{provider_name}-Bildantwort konnte nicht gelesen werden: {err}");
            return StatusCode::BAD_GATEWAY.into_response();
        }
    };
    (
        StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY),
        [(header::CONTENT_TYPE, content_type)],
        bytes,
    )
        .into_response()
}

async fn wikimedia_images(Query(query): Query<ImageQuery>) -> Response {
    let url = reqwest::Url::parse("https://commons.wikimedia.org/w/api.php")
        .expect("Wikimedia-URL ist ungültig")
        .query_pairs_mut()
        .append_pair("action", "query")
        .append_pair("generator", "search")
        .append_pair("gsrsearch", &query.q.trim())
        .append_pair("gsrnamespace", "6")
        .append_pair("gsrlimit", "12")
        .append_pair("prop", "imageinfo")
        .append_pair("iiprop", "url|extmetadata")
        .append_pair("iiurlwidth", "800")
        .append_pair("format", "json")
        .append_pair("formatversion", "2")
        .finish()
        .to_string();
    image_proxy(url, "Wikimedia Commons").await
}

async fn map_search(Query(query): Query<ImageQuery>) -> Response {
    let url = reqwest::Url::parse("https://nominatim.openstreetmap.org/search")
        .expect("Nominatim-URL ist ungültig")
        .query_pairs_mut()
        .append_pair("q", query.q.trim())
        .append_pair("format", "jsonv2")
        .append_pair("addressdetails", "1")
        .append_pair("limit", "6")
        .finish()
        .to_string();
    let client = reqwest::Client::builder()
        .user_agent("OpenSearchy/0.1 (local search application)")
        .build()
        .expect("HTTP-Client konnte nicht erstellt werden");
    let upstream = match client
        .get(url)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
    {
        Ok(response) => response,
        Err(err) => {
            eprintln!("Karten-Suche fehlgeschlagen: {err}");
            return (
                StatusCode::BAD_GATEWAY,
                "OpenStreetMap ist nicht erreichbar.",
            )
                .into_response();
        }
    };
    let status = upstream.status();
    let bytes = match upstream.bytes().await {
        Ok(bytes) => bytes,
        Err(err) => {
            eprintln!("Karten-Antwort konnte nicht gelesen werden: {err}");
            return StatusCode::BAD_GATEWAY.into_response();
        }
    };
    (
        StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY),
        [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
        bytes,
    )
        .into_response()
}

#[derive(Deserialize)]
struct NearbyQuery {
    category: String,
    term: Option<String>,
    south: f64,
    west: f64,
    north: f64,
    east: f64,
}

async fn map_nearby(Query(query): Query<NearbyQuery>) -> Response {
    let tags: &[(&str, &str)] = match query.category.as_str() {
        "doctors" => &[
            ("amenity", "doctors"),
            ("amenity", "clinic"),
            ("healthcare", "doctor"),
        ],
        "dentist" => &[("amenity", "dentist"), ("healthcare", "dentist")],
        "hospital" => &[("amenity", "hospital"), ("healthcare", "hospital")],
        "pharmacy" => &[("amenity", "pharmacy"), ("healthcare", "pharmacy")],
        "physician" => &[("amenity", "doctors"), ("healthcare", "physiotherapist")],
        "named" => &[],
        _ => return (StatusCode::BAD_REQUEST, "Unbekannte Kartenkategorie.").into_response(),
    };
    if ![query.south, query.west, query.north, query.east]
        .iter()
        .all(|value| value.is_finite())
        || query.south < -90.0
        || query.north > 90.0
        || query.west < -180.0
        || query.east > 180.0
        || query.south >= query.north
        || query.west >= query.east
        || (query.north - query.south) * (query.east - query.west) > 4.0
    {
        return (StatusCode::BAD_REQUEST, "Ungültiger Suchbereich.").into_response();
    }
    let bbox = format!(
        "{},{},{},{}",
        query.south, query.west, query.north, query.east
    );
    let filters = if query.category == "named" {
        let Some(term) = query
            .term
            .as_deref()
            .filter(|value| !value.trim().is_empty())
        else {
            return (StatusCode::BAD_REQUEST, "Ein Name ist erforderlich.").into_response();
        };
        let escaped = term.chars().fold(String::new(), |mut result, character| {
            if "\\.^$|?*+()[]{}".contains(character) {
                result.push('\\');
            }
            if character == '"' {
                result.push('\\');
            }
            result.push(character);
            result
        });
        format!(
            "nwr[\"name\"~\"{escaped}\",i]({bbox});nwr[\"operator\"~\"{escaped}\",i]({bbox});nwr[\"healthcare:speciality\"~\"{escaped}\",i]({bbox});"
        )
    } else {
        tags.iter()
            .map(|(key, value)| format!("nwr[\"{key}\"=\"{value}\"]({bbox});"))
            .collect::<String>()
    };
    let overpass_query = format!("[out:json][timeout:25];({filters});out center 60;");
    let client = reqwest::Client::builder()
        .user_agent("OpenSearchy/0.1 (local search application)")
        .build()
        .expect("HTTP-Client konnte nicht erstellt werden");
    let endpoints = [
        "https://overpass-api.de/api/interpreter",
        "https://overpass.kumi.systems/api/interpreter",
        "https://overpass.private.coffee/api/interpreter",
    ];
    for endpoint in endpoints {
        let upstream = match client
            .post(endpoint)
            .form(&[("data", &overpass_query)])
            .send()
            .await
        {
            Ok(response) if response.status().is_server_error() => {
                eprintln!(
                    "Overpass-Instanz {endpoint} antwortet mit {}",
                    response.status()
                );
                continue;
            }
            Ok(response) => response,
            Err(err) => {
                eprintln!("Overpass-Instanz {endpoint} fehlgeschlagen: {err}");
                continue;
            }
        };
        let status = upstream.status();
        let bytes = match upstream.bytes().await {
            Ok(bytes) => bytes,
            Err(err) => {
                eprintln!("Overpass-Antwort von {endpoint} konnte nicht gelesen werden: {err}");
                continue;
            }
        };
        return (
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY),
            [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
            bytes,
        )
            .into_response();
    }
    (
        StatusCode::BAD_GATEWAY,
        "OpenStreetMap-Detailsuche ist derzeit nicht erreichbar.",
    )
        .into_response()
}

// Speicherort auf dem Gerät: ~/Library/Application Support/OpenSearchy (macOS), sonst ~/.local/share/opensearchy.
// Mit OPENSEARCHY_DATA_DIR lässt sich der Ort überschreiben.
fn data_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("OPENSEARCHY_DATA_DIR") {
        return PathBuf::from(dir);
    }
    let home = PathBuf::from(std::env::var("HOME").expect("HOME ist nicht gesetzt"));
    if cfg!(target_os = "macos") {
        home.join("Library/Application Support/OpenSearchy")
    } else {
        home.join(".local/share/opensearchy")
    }
}

fn record_path(name: &str) -> Option<PathBuf> {
    STORE_NAMES
        .contains(&name)
        .then(|| data_dir().join(format!("{name}.json")))
}

async fn read_record(Path(name): Path<String>) -> Response {
    let Some(path) = record_path(&name) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match tokio::fs::read_to_string(&path).await {
        Ok(text) => (
            [
                (header::CONTENT_TYPE, "application/json; charset=utf-8"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            text,
        )
            .into_response(),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            StatusCode::NOT_FOUND.into_response()
        }
        Err(err) => {
            eprintln!("Lesen von {} fehlgeschlagen: {err}", path.display());
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

// Schreibt atomar über eine temporäre Datei, damit ein Absturz keine halbe Datei hinterlässt.
async fn write_record(Path(name): Path<String>, body: String) -> Response {
    let Some(path) = record_path(&name) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let result = async {
        let dir = path.parent().unwrap_or(&path);
        tokio::fs::create_dir_all(dir).await?;
        let tmp = path.with_extension("json.tmp");
        tokio::fs::write(&tmp, body).await?;
        tokio::fs::rename(&tmp, &path).await
    }
    .await;
    match result {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => {
            eprintln!("Schreiben von {} fehlgeschlagen: {err}", path.display());
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

async fn delete_record(Path(name): Path<String>) -> Response {
    let Some(path) = record_path(&name) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match tokio::fs::remove_file(&path).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            StatusCode::NO_CONTENT.into_response()
        }
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn index() -> Html<&'static str> {
    Html(INDEX)
}

async fn app_js() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
        APP,
    )
}

async fn style() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/css; charset=utf-8")], STYLE)
}

async fn module(Path(name): Path<String>) -> Response {
    match MODULES.iter().find(|(file, _)| *file == name) {
        Some((_, source)) => (
            [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
            *source,
        )
            .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        copilot_origin_allowed, copilot_request_prompt, decode_mlkem_bytes, directions_params,
        is_supported_serpapi_engine, region_from_accept_language, sanitized_serpapi_error,
        mlkem_decapsulate_bytes, mlkem_encapsulate_bytes, mlkem_keypair, serpapi_query_params,
        serpapi_region_params, serpapi_search_term_parameter, CopilotChatRequest, CopilotMessage,
        DirectionsQuery, SerpApiQuery,
    };
    use axum::http::{header, HeaderMap, HeaderValue};

    #[test]
    fn builds_copilot_prompt_from_valid_chat_messages() {
        let request = CopilotChatRequest {
            model: Some("auto".to_owned()),
            messages: vec![
                CopilotMessage {
                    role: "system".to_owned(),
                    content: "Be helpful.".to_owned(),
                },
                CopilotMessage {
                    role: "user".to_owned(),
                    content: "Hello".to_owned(),
                },
                CopilotMessage {
                    role: "assistant".to_owned(),
                    content: "Hi".to_owned(),
                },
                CopilotMessage {
                    role: "user".to_owned(),
                    content: "Again".to_owned(),
                },
            ],
        };
        assert_eq!(
            copilot_request_prompt(&request),
            Ok((
                "Be helpful.".to_owned(),
                "Nutzer: Hello\n\nAssistent: Hi\n\nNutzer: Again".to_owned()
            ))
        );
    }

    #[test]
    fn rejects_invalid_copilot_chat_messages() {
        for messages in [
            vec![],
            vec![CopilotMessage {
                role: "tool".to_owned(),
                content: "No tools".to_owned(),
            }],
            vec![CopilotMessage {
                role: "assistant".to_owned(),
                content: "No user".to_owned(),
            }],
            vec![CopilotMessage {
                role: "user".to_owned(),
                content: "x".repeat(32_001),
            }],
        ] {
            let request = CopilotChatRequest {
                model: None,
                messages,
            };
            assert!(copilot_request_prompt(&request).is_err());
        }
        let invalid_model = CopilotChatRequest {
            model: Some("x".repeat(129)),
            messages: vec![CopilotMessage {
                role: "user".to_owned(),
                content: "Hello".to_owned(),
            }],
        };
        assert!(copilot_request_prompt(&invalid_model).is_err());
    }

    #[test]
    fn only_allows_local_origins_for_copilot_requests() {
        let mut headers = HeaderMap::new();
        assert!(copilot_origin_allowed(&headers));
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://127.0.0.1:3000"),
        );
        assert!(copilot_origin_allowed(&headers));
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://attacker.example"),
        );
        assert!(!copilot_origin_allowed(&headers));
    }

    #[test]
    fn mlkem768_encapsulation_roundtrips_and_rejects_invalid_lengths() {
        let (public_key, private_seed) = mlkem_keypair().expect("ML-KEM key generation");
        let (ciphertext, encapsulated_secret) =
            mlkem_encapsulate_bytes(&public_key).expect("ML-KEM encapsulation");
        let decapsulated_secret =
            mlkem_decapsulate_bytes(&private_seed, &ciphertext).expect("ML-KEM decapsulation");
        assert_eq!(encapsulated_secret, decapsulated_secret);
        assert!(decode_mlkem_bytes("AA==", 1184).is_err());
        assert!(mlkem_decapsulate_bytes(&private_seed, &[0; 1087]).is_err());
    }

    #[test]
    fn directions_validate_origin_destination_and_travel_mode() {
        let query = |value| serde_json::from_value::<DirectionsQuery>(value).unwrap();
        for (mode, expected) in [("driving", "0"), ("walking", "2"), ("transit", "3")] {
            let value = query(serde_json::json!({"origin": " Berlin Hbf ", "lat": 52.5, "lon": 13.4, "mode": mode}));
            assert_eq!(directions_params(&value), Some(vec![
                ("start_addr", "Berlin Hbf".to_owned()),
                ("end_coords", "52.5,13.4".to_owned()),
                ("travel_mode", expected.to_owned()),
                ("distance_unit", "0".to_owned()),
            ]));
        }
        for value in [
            serde_json::json!({"origin": " ", "lat": 52, "lon": 13, "mode": "driving"}),
            serde_json::json!({"origin": "x".repeat(201), "lat": 52, "lon": 13, "mode": "driving"}),
            serde_json::json!({"origin": "Berlin", "lat": 91, "lon": 13, "mode": "driving"}),
            serde_json::json!({"origin": "Berlin", "lat": 52, "lon": -181, "mode": "walking"}),
            serde_json::json!({"origin": "Berlin", "lat": 52, "lon": 13, "mode": "flight"}),
        ] {
            assert!(directions_params(&query(value)).is_none());
        }
    }

    #[test]
    fn allows_only_supported_search_engines() {
        for engine in [
            "google",
            "youtube",
            "amazon",
            "ebay",
            "bing",
            "duckduckgo",
            "yahoo",
            "walmart",
            "google_news",
            "google_maps",
            "google_images",
            "google_autocomplete",
            "amazon_autocomplete",
        ] {
            assert!(is_supported_serpapi_engine(engine));
        }
        for engine in ["", "images", "bingg", "../google"] {
            assert!(!is_supported_serpapi_engine(engine));
        }
    }

    #[test]
    fn redacts_api_key_from_upstream_errors() {
        let body = br#"{"error":"Invalid API key: test-secret"}"#;
        assert_eq!(
            sanitized_serpapi_error(body, "test-secret"),
            "Invalid API key: [geschwärzt]"
        );
    }

    #[test]
    fn uses_provider_specific_search_query_parameters() {
        assert_eq!(serpapi_search_term_parameter("youtube"), "search_query");
        assert_eq!(serpapi_search_term_parameter("amazon"), "k");
        assert_eq!(serpapi_search_term_parameter("ebay"), "_nkw");
        assert_eq!(serpapi_search_term_parameter("yahoo"), "p");
        assert_eq!(serpapi_search_term_parameter("walmart"), "query");
        assert_eq!(serpapi_search_term_parameter("bing"), "q");
        assert_eq!(serpapi_search_term_parameter("google_maps"), "q");
    }

    #[test]
    fn parses_region_from_accept_language_header() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::ACCEPT_LANGUAGE,
            HeaderValue::from_static("de-DE,de;q=0.9,en-US;q=0.8"),
        );
        assert_eq!(
            region_from_accept_language(&headers),
            (Some("DE".to_owned()), Some("de".to_owned()))
        );
    }

    #[test]
    fn maps_serpapi_region_parameters_by_engine() {
        assert_eq!(
            serpapi_region_params("google", Some("DE"), Some("de")),
            vec![
                ("gl", "de".to_owned()),
                ("google_domain", "google.de".to_owned()),
                ("hl", "de".to_owned()),
            ]
        );
        assert_eq!(
            serpapi_region_params("google_images", Some("DE"), Some("de")),
            serpapi_region_params("google", Some("DE"), Some("de"))
        );
        assert_eq!(
            serpapi_region_params("google_autocomplete", Some("DE"), Some("de")),
            vec![("gl", "de".to_owned()), ("hl", "de".to_owned())]
        );
        assert_eq!(
            serpapi_region_params("amazon_autocomplete", Some("DE"), Some("de")),
            vec![("amazon_domain", "amazon.de".to_owned())]
        );
        assert_eq!(
            serpapi_region_params("amazon", Some("DE"), Some("de")),
            vec![("amazon_domain", "amazon.de".to_owned())]
        );
        assert_eq!(
            serpapi_region_params("bing", Some("AT"), Some("de")),
            vec![("cc", "AT".to_owned()), ("mkt", "de-AT".to_owned())]
        );
        for (country, lang, expected) in [
            ("DE", "de", "de-de"), ("CH", "fr", "ch-fr"),
            ("GB", "en", "uk-en"), ("JP", "ja", "jp-jp"),
            ("AT", "en", "at-de"),
        ] {
            assert_eq!(serpapi_region_params("duckduckgo", Some(country), Some(lang)), vec![("kl", expected.to_owned())]);
        }
        assert!(serpapi_region_params("duckduckgo", Some("ZZ"), Some("de")).is_empty());
    }

    #[test]
    fn maps_place_details_use_identifiers_and_validate_input() {
        let query = |value| serde_json::from_value::<SerpApiQuery>(value).unwrap();
        let place = query(serde_json::json!({"engine": "google_maps", "place_id": "ChIJabc-123"}));
        assert_eq!(serpapi_query_params(&place), Some(vec![
            ("type", "place".to_owned()), ("place_id", "ChIJabc-123".to_owned())
        ]));
        let data = query(serde_json::json!({
            "engine": "google_maps", "data_id": "0x12:0xab", "lat": 52.5, "lon": 13.4
        }));
        assert_eq!(serpapi_query_params(&data), Some(vec![
            ("type", "place".to_owned()),
            ("data", "!4m5!3m4!1s0x12:0xab!8m2!3d52.5!4d13.4".to_owned())
        ]));
        for value in [
            serde_json::json!({"engine": "google", "place_id": "ChIJabc"}),
            serde_json::json!({"engine": "google_maps", "q": "bakery", "place_id": "ChIJabc"}),
            serde_json::json!({"engine": "google_maps", "place_id": "invalid&hl=en"}),
            serde_json::json!({"engine": "google_maps", "data_id": "0x12:0xab", "lat": 91, "lon": 13}),
            serde_json::json!({"engine": "google_maps", "data_id": "0x12:0xab", "lat": 52}),
        ] {
            assert!(serpapi_query_params(&query(value)).is_none());
        }
        let ordinary = query(serde_json::json!({"engine": "youtube", "q": " bread "}));
        assert_eq!(serpapi_query_params(&ordinary), Some(vec![("search_query", "bread".to_owned())]));
        for engine in ["duckduckgo"] {
            let query = query(serde_json::json!({"engine": engine, "q": " Brot "}));
            assert_eq!(serpapi_query_params(&query), Some(vec![("q", "Brot".to_owned())]));
        }
        let page = query(serde_json::json!({"engine": "google", "q": "cats", "start": 20}));
        assert_eq!(serpapi_query_params(&page), Some(vec![
            ("q", "cats".to_owned()), ("start", "20".to_owned())
        ]));
        for value in [
            serde_json::json!({"engine": "google", "q": "cats", "start": 100}),
            serde_json::json!({"engine": "google_maps", "q": "cats", "start": 10}),
            serde_json::json!({"engine": "google_maps", "place_id": "ChIJabc", "start": 10}),
        ] {
            assert!(serpapi_query_params(&query(value)).is_none());
        }
    }

    #[test]
    fn autocomplete_uses_correct_parameters_and_rejects_untrusted_clients() {
        let query = |value| serde_json::from_value::<SerpApiQuery>(value).unwrap();
        let amazon = query(serde_json::json!({"engine": "amazon_autocomplete", "q": " Brot "}));
        assert_eq!(serpapi_query_params(&amazon), Some(vec![("k", "Brot".to_owned())]));
        for client in ["youtube", "gws-wiz-local"] {
            let google = query(serde_json::json!({"engine": "google_autocomplete", "q": "Brot", "client": client}));
            assert_eq!(serpapi_query_params(&google), Some(vec![
                ("q", "Brot".to_owned()), ("client", client.to_owned())
            ]));
        }
        for (engine, client) in [("google_autocomplete", "invalid"), ("amazon_autocomplete", "youtube"), ("google", "youtube")] {
            let invalid = query(serde_json::json!({"engine": engine, "q": "Brot", "client": client}));
            assert!(serpapi_query_params(&invalid).is_none());
        }
    }
}
