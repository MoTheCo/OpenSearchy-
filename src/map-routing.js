import { el } from "/js/dom.js";
import { searchDirections } from "/js/rag.js";
import { requireVault } from "/js/settings.js";
import { vaultData } from "/js/vault.js";

function stopText(stop) {
  if (!stop || typeof stop.name !== "string" || !stop.name.trim()) return "";
  return `${stop.name.trim()}${typeof stop.time === "string" && stop.time ? ` · ${stop.time}` : ""}`;
}

function renderDirection(direction) {
  const section = el("section", "map-route-direction");
  const summary = [direction.via, direction.formatted_duration, direction.formatted_distance,
    direction.start_time && direction.end_time ? `${direction.start_time}–${direction.end_time}` : ""]
    .filter((value) => typeof value === "string" && value.trim()).join(" · ");
  section.append(el("strong", "", summary || "Route"));
  const trips = Array.isArray(direction.trips) ? direction.trips : [];
  if (!trips.length) {
    section.append(el("p", "", "Keine Routendetails verfügbar."));
    return section;
  }
  for (const trip of trips) {
    if (!trip || typeof trip !== "object") continue;
    const block = el("div", "map-route-trip");
    const title = [trip.title, trip.formatted_duration]
      .filter((value) => typeof value === "string" && value.trim()).join(" · ");
    block.append(el("strong", "", title || "Routenabschnitt"));
    if (trip.travel_mode === "Transit" || trip.start_stop || trip.end_stop) {
      const start = stopText(trip.start_stop);
      const end = stopText(trip.end_stop);
      block.append(el("div", "", start ? `Einstieg: ${start}` : "Einstieg nicht verfügbar."));
      if (Array.isArray(trip.stops) && trip.stops.length) {
        const list = el("ol", "map-route-stops");
        for (const stop of trip.stops) {
          const text = stopText(stop);
          if (text) list.append(el("li", "", text));
        }
        block.append(list);
      } else if (!Array.isArray(trip.stops)) {
        block.append(el("div", "", "Zwischenstopps nicht verfügbar."));
      }
      block.append(el("div", "", end ? `Ausstieg: ${end}` : "Ausstieg nicht verfügbar."));
    }
    if (Array.isArray(trip.details)) {
      const list = el("ol", "map-route-steps");
      for (const detail of trip.details) {
        if (typeof detail?.title === "string" && detail.title.trim()) {
          const distance = typeof detail.formatted_distance === "string" && detail.formatted_distance ? ` · ${detail.formatted_distance}` : "";
          list.append(el("li", "", detail.title + distance));
        }
      }
      if (list.children.length) block.append(list);
    }
    section.append(block);
  }
  return section;
}

export function createRoutePopup(place) {
  const popup = el("div", "map-route-popup");
  popup.append(el("strong", "map-route-destination", place.display_name));
  const form = el("form", "map-route-form");
  const label = el("label", "", "Startadresse");
  const origin = el("input", "", undefined, {
    type: "text", required: "", maxlength: "200", placeholder: "Straße, Hausnummer, Ort",
    autocomplete: "street-address",
  });
  label.append(origin);
  const modes = el("div", "map-route-modes", "", { role: "group", "aria-label": "Verkehrsmittel" });
  let selectedMode = "driving";
  const modeButtons = [];
  function selectMode(value) {
    selectedMode = value;
    for (const [id, button] of modeButtons) button.setAttribute("aria-pressed", String(id === value));
  }
  for (const [value, icon, text] of [["driving", "🚗", "Auto"], ["transit", "🚌", "Öffentliche Verkehrsmittel"], ["walking", "🚶", "Zu Fuß"]]) {
    const button = el("button", "map-route-mode", icon, { type: "button", title: text, "aria-label": text, "aria-pressed": "false" });
    button.addEventListener("click", () => { selectMode(value); invalidate(); });
    modeButtons.push([value, button]);
    modes.append(button);
  }
  selectMode(selectedMode);
  const submit = el("button", "map-route-submit", "Route berechnen", { type: "submit" });
  const status = el("div", "map-route-status", "", { role: "status", "aria-live": "polite" });
  const result = el("div", "map-route-results");
  form.append(label, modes, submit, el("small", "", "Start und Ziel werden an SerpApi übermittelt; die Anfrage kann kostenpflichtig sein."), status, result);
  popup.append(form);
  let generation = 0;
  function invalidate() {
    generation++;
    submit.disabled = false;
    status.textContent = "";
    result.replaceChildren();
  }
  origin.addEventListener("input", invalidate);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const start = origin.value.trim();
    if (!start || start.length > 200) {
      status.textContent = "Bitte eine Startadresse mit höchstens 200 Zeichen eingeben.";
      return;
    }
    const routeMode = selectedMode;
    const request = ++generation;
    submit.disabled = true;
    status.textContent = "Route wird berechnet …";
    result.replaceChildren();
    try {
      if (!(await requireVault())) throw new Error("Speicher ist gesperrt.");
      if (request !== generation) return;
      const apiKey = vaultData()?.searchSettings?.serpApiKey;
      if (!apiKey) throw new Error("SerpApi-API-Key fehlt. Bitte in Einstellungen → Provider hinterlegen.");
      const data = await searchDirections({ apiKey, origin: start, lat: place.lat, lon: place.lon, mode: routeMode });
      if (request !== generation) return;
      if (typeof data?.error === "string") throw new Error(data.error.replaceAll(apiKey, "[geschwärzt]"));
      if (!Array.isArray(data?.directions) || data.directions.some((direction) => !direction || typeof direction !== "object" || Array.isArray(direction))) {
        throw new Error("SerpApi hat keine gültigen Routendaten geliefert.");
      }
      if (!data.directions.length) {
        status.textContent = "Keine Route gefunden.";
        return;
      }
      status.textContent = `${data.directions.length} ${data.directions.length === 1 ? "Route gefunden" : "Routen gefunden"}.`;
      for (const direction of data.directions) result.append(renderDirection(direction));
      const url = new URL("https://www.google.com/maps/dir/");
      url.search = new URLSearchParams({
        api: "1", origin: start, destination: `${place.lat},${place.lon}`, travelmode: routeMode,
      }).toString();
      const link = el("a", "map-route-share", "Route in Google Maps öffnen", {
        href: url.href, target: "_blank", rel: "noopener noreferrer",
      });
      const copy = el("button", "map-route-copy", "Link kopieren", { type: "button" });
      const copyStatus = el("span", "map-route-status", "", { role: "status" });
      copy.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(url.href);
          copyStatus.textContent = "Link kopiert.";
        } catch {
          copyStatus.textContent = "Kopieren nicht möglich. Bitte den Google-Maps-Link manuell kopieren.";
        }
      });
      result.append(link, copy, copyStatus, el("small", "", "Google Maps kann beim Öffnen eine andere Verbindung berechnen."));
    } catch (err) {
      if (request === generation) status.textContent = `Fehler: ${err.message}`;
    } finally {
      if (request === generation) submit.disabled = false;
    }
  });
  L.DomEvent.disableClickPropagation(popup);
  L.DomEvent.disableScrollPropagation(popup);
  return popup;
}
