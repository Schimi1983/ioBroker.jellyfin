"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var api_exports = {};
__export(api_exports, {
  JellyfinApi: () => JellyfinApi,
  JellyfinHttpError: () => JellyfinHttpError,
  MAX_IDS_PER_REQUEST: () => MAX_IDS_PER_REQUEST,
  MAX_QUEUE: () => MAX_QUEUE,
  SEARCH_TYPES: () => SEARCH_TYPES,
  SHUFFLE_TYPES: () => SHUFFLE_TYPES,
  normalizeBaseUrl: () => normalizeBaseUrl
});
module.exports = __toCommonJS(api_exports);
const SEARCH_TYPES = "Movie,Series,Episode,Audio,MusicAlbum,MusicArtist,MusicVideo,Video,Playlist";
const MAX_IDS_PER_REQUEST = 200;
const MAX_QUEUE = 1e3;
const SHUFFLE_TYPES = "Playlist,MusicAlbum,MusicArtist,Series,Season,BoxSet";
class JellyfinHttpError extends Error {
  /**
   * @param status - HTTP status code (0 = network error / timeout)
   * @param path - request path without query (never contains the API key)
   * @param message - error text
   */
  constructor(status, path, message) {
    super(message);
    this.status = status;
    this.path = path;
    this.name = "JellyfinHttpError";
  }
}
function normalizeBaseUrl(url) {
  let value = (url != null ? url : "").trim();
  if (!value) {
    return null;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    if (!/^https?:\/\//i.test(value)) {
      return null;
    }
  } else {
    value = `http://${value}`;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, "");
  } catch {
    return null;
  }
}
class JellyfinApi {
  /** @param opts - connection settings */
  constructor(opts) {
    this.opts = opts;
    const esc = (v) => v.replace(/"/g, "");
    this.auth = `MediaBrowser Client="ioBroker", Device="ioBroker", DeviceId="${esc(opts.deviceId)}", Version="${esc(opts.version)}", Token="${esc(opts.apiKey)}"`;
  }
  auth;
  /** Base URL without trailing slash (also used for image URLs). */
  get baseUrl() {
    return this.opts.baseUrl;
  }
  // @KI_HINWEIS: Jellyfin 12 only accepts `ApiKey` (not the legacy `api_key`) in the query.
  /**
   * WebSocket URL. The key has to go into the query because Node's WebSocket cannot send headers.
   */
  get socketUrl() {
    const url = new URL(`${this.opts.baseUrl}/socket`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("ApiKey", this.opts.apiKey);
    url.searchParams.set("deviceId", this.opts.deviceId);
    return url.toString();
  }
  /**
   * Sends a request and returns the parsed JSON body (or `undefined` for empty answers like 204).
   *
   * @param method - HTTP method
   * @param path - path incl. query, starting with `/`
   * @param body - optional JSON body
   */
  async request(method, path, body) {
    var _a, _b;
    const headers = { Authorization: this.auth };
    if (body !== void 0) {
      headers["Content-Type"] = "application/json";
    }
    const plainPath = path.split("?")[0];
    let res;
    try {
      res = await fetch(`${this.opts.baseUrl}${path}`, {
        method,
        headers,
        body: body === void 0 ? void 0 : JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs)
      });
    } catch (e) {
      const err = e;
      const reason = err.name === "TimeoutError" ? "timeout" : (_b = (_a = err.cause) == null ? void 0 : _a.code) != null ? _b : err.message;
      throw new JellyfinHttpError(0, plainPath, `${method} ${plainPath} failed: ${reason}`);
    }
    const text = await res.text();
    if (!res.ok) {
      throw new JellyfinHttpError(res.status, plainPath, `${method} ${plainPath} \u2192 HTTP ${res.status}`);
    }
    if (!text) {
      return void 0;
    }
    try {
      return JSON.parse(text);
    } catch {
      return void 0;
    }
  }
  /** GET /System/Info */
  async getSystemInfo() {
    var _a;
    return (_a = await this.request("GET", "/System/Info")) != null ? _a : {};
  }
  /** GET /Sessions (all sessions incl. inactive, our own session is filtered out) */
  async getSessions() {
    const list = await this.request("GET", "/Sessions");
    return Array.isArray(list) ? list.filter((s) => s.DeviceId !== this.opts.deviceId) : [];
  }
  /**
   * POST /Sessions/{id}/Playing/{command}
   *
   * @param sessionId - Jellyfin session id
   * @param command - playstate command
   * @param seekPositionTicks - only for `Seek`
   */
  async playstate(sessionId, command, seekPositionTicks) {
    const query = seekPositionTicks !== void 0 ? `?seekPositionTicks=${Math.round(seekPositionTicks)}` : "";
    await this.request("POST", `/Sessions/${encodeURIComponent(sessionId)}/Playing/${command}${query}`);
  }
  /**
   * POST /Sessions/{id}/Command – general command with optional arguments.
   *
   * @param sessionId - Jellyfin session id
   * @param name - GeneralCommandType, e.g. `SetVolume`
   * @param args - command arguments (all values as strings)
   */
  async generalCommand(sessionId, name, args) {
    await this.request("POST", `/Sessions/${encodeURIComponent(sessionId)}/Command`, {
      Name: name,
      Arguments: args != null ? args : {}
    });
  }
  /**
   * POST /Sessions/{id}/Command – SetRepeatMode
   *
   * @param sessionId - Jellyfin session id
   * @param mode - repeat mode
   */
  async setRepeatMode(sessionId, mode) {
    await this.generalCommand(sessionId, "SetRepeatMode", { RepeatMode: mode });
  }
  /**
   * POST /Sessions/{id}/Message
   *
   * @param sessionId - Jellyfin session id
   * @param text - message text
   * @param header - optional header
   * @param timeoutMs - optional display time (ignored by the Android TV app)
   */
  async sendMessage(sessionId, text, header, timeoutMs) {
    const body = { Header: header || "ioBroker", Text: text };
    if (timeoutMs && timeoutMs > 0) {
      body.TimeoutMs = Math.round(timeoutMs);
    }
    await this.request("POST", `/Sessions/${encodeURIComponent(sessionId)}/Message`, body);
  }
  /**
   * Searches a playable item by name (movies, series, episodes, music, videos).
   * A series is played by Jellyfin from its first episode.
   *
   * @param term - search text
   * @param userId - user of the session (library permissions of this user apply)
   * @param types - item types to search (default: films, series, episodes, music, videos, playlists)
   * @returns best match or `undefined`
   */
  async findItem(term, userId, types = SEARCH_TYPES) {
    var _a, _b;
    const q = new URLSearchParams({
      searchTerm: term,
      includeItemTypes: types,
      recursive: "true",
      limit: "10"
    });
    if (userId) {
      q.set("userId", userId);
    }
    const res = await this.request("GET", `/Items?${q.toString()}`);
    const items = (_a = res == null ? void 0 : res.Items) != null ? _a : [];
    const lower = term.toLowerCase();
    return (_b = items.find((i) => {
      var _a2;
      return ((_a2 = i.Name) != null ? _a2 : "").toLowerCase() === lower;
    })) != null ? _b : items[0];
  }
  /** GET /Users – all users of the server (needs an API key with admin rights, which API keys have). */
  async getUsers() {
    const list = await this.request("GET", "/Users");
    return Array.isArray(list) ? list.filter((u) => !!(u == null ? void 0 : u.Id)) : [];
  }
  /**
   * Playlists of one user.
   *
   * @param userId - user id
   */
  async getPlaylists(userId) {
    var _a;
    const q = new URLSearchParams({
      userId,
      includeItemTypes: "Playlist",
      recursive: "true",
      sortBy: "SortName",
      fields: "ChildCount"
    });
    const res = await this.request("GET", `/Items?${q.toString()}`);
    return (_a = res == null ? void 0 : res.Items) != null ? _a : [];
  }
  // @KI_HINWEIS: the server expands an item id to its entries itself (SessionManager.SendPlayCommand), but sorts
  //     them by name - a playlist loses its order (tested with Jellyfin 12.4). Playlists, albums and artists are
  //     therefore expanded by the adapter (see entryIds), series and seasons are still left to the server.
  /**
   * POST /Sessions/{id}/Playing – sends items to a client.
   *
   * @param sessionId - Jellyfin session id
   * @param itemIds - ids of the items to play (keep below MAX_IDS_PER_REQUEST, the server rejects long URLs)
   * @param command - `PlayNow` replaces the queue, `PlayShuffle` replaces it in random order, `PlayLast` appends
   */
  async play(sessionId, itemIds, command = "PlayNow") {
    const q = new URLSearchParams({ playCommand: command, itemIds: itemIds.join(",") });
    await this.request("POST", `/Sessions/${encodeURIComponent(sessionId)}/Playing?${q.toString()}`);
  }
  /**
   * Ids of the entries of a playlist, album or artist in playing order; other items are returned unchanged.
   *
   * @param item - item found for a play command
   * @param userId - user of the session (library permissions of this user apply)
   * @returns ids in playing order, `[item.Id]` for single items and series, empty for an empty playlist
   */
  async entryIds(item, userId) {
    var _a;
    let path;
    const q = new URLSearchParams({ fields: "ParentId", limit: String(MAX_QUEUE) });
    if (userId) {
      q.set("userId", userId);
    }
    switch (item.Type) {
      case "Playlist":
        path = `/Playlists/${encodeURIComponent(item.Id)}/Items`;
        break;
      case "MusicAlbum":
        path = "/Items";
        q.set("parentId", item.Id);
        q.set("recursive", "true");
        q.set("includeItemTypes", "Audio");
        q.set("sortBy", "ParentIndexNumber,IndexNumber,SortName");
        break;
      case "MusicArtist":
        path = "/Items";
        q.set("artistIds", item.Id);
        q.set("recursive", "true");
        q.set("includeItemTypes", "Audio");
        q.set("sortBy", "ProductionYear,Album,ParentIndexNumber,IndexNumber,SortName");
        break;
      default:
        return [item.Id];
    }
    const res = await this.request("GET", `${path}?${q.toString()}`);
    return ((_a = res == null ? void 0 : res.Items) != null ? _a : []).map((i) => i.Id).filter((id) => !!id);
  }
  /** POST /Library/Refresh – starts a library scan (returns immediately). */
  async refreshLibrary() {
    await this.request("POST", "/Library/Refresh");
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  JellyfinApi,
  JellyfinHttpError,
  MAX_IDS_PER_REQUEST,
  MAX_QUEUE,
  SEARCH_TYPES,
  SHUFFLE_TYPES,
  normalizeBaseUrl
});
//# sourceMappingURL=api.js.map
