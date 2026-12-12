"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var utils = __toESM(require("@iobroker/adapter-core"));
var import_api = require("./lib/api");
var import_playlists = require("./lib/playlists");
var import_devices = require("./lib/devices");
var import_objects = require("./lib/objects");
var import_names = require("./lib/names");
var import_commands = require("./lib/commands");
var import_session = require("./lib/session");
var import_progress = require("./lib/progress");
var import_pausehold = require("./lib/pausehold");
var import_queue = require("./lib/queue");
const OWN_DEVICE_PREFIX = "ioBroker-";
const MIN_SERVER_MAJOR = 12;
const RECONNECT_MIN_MS = 5e3;
const RECONNECT_MAX_MS = 6e4;
const SERVER_INFO_INTERVAL_MS = 10 * 6e4;
const PROGRESS_INTERVAL_MS = 1e3;
const PLAYSTATE_BUTTONS = {
  "command.play": "Unpause",
  "command.pause": "Pause",
  "command.playPause": "PlayPause",
  "command.stop": "Stop",
  "command.next": "NextTrack",
  "command.previous": "PreviousTrack",
  "command.forward": "FastForward",
  "command.rewind": "Rewind"
};
const PLAY_TYPES = {
  "command.playPlaylist": "Playlist",
  "command.playAlbum": "MusicAlbum",
  "command.playArtist": "MusicArtist",
  "command.playShuffled": import_api.SHUFFLE_TYPES
};
const GENERAL_BUTTONS = {
  "command.volumeUp": "VolumeUp",
  "command.volumeDown": "VolumeDown",
  "command.toggleMute": "ToggleMute"
};
class Jellyfin extends utils.Adapter {
  api = null;
  socket = null;
  keepAliveTimer;
  reconnectTimer;
  connectTimer;
  requestTimeoutMs = 1e4;
  serverInfoTimer;
  reconnectDelay = RECONNECT_MIN_MS;
  stopping = false;
  connectedOnce = false;
  lastConnectError = "";
  sessionIntervalMs = 5e3;
  coverHeight = 300;
  onlyRemote = false;
  /** Id of the Jellyfin server (from /System/Info) */
  serverId = "";
  /** Current session per device object id. */
  sessions = /* @__PURE__ */ new Map();
  /** Devices whose objects exist (from the database or created in this run). */
  knownDevices = /* @__PURE__ */ new Set();
  /** Devices whose objects were created/updated in this run, value = device name written. */
  preparedDevices = /* @__PURE__ */ new Map();
  /** Devices whose channel and state objects were updated in this run. */
  updatedDevices = /* @__PURE__ */ new Set();
  /** Devices currently marked as not connected (avoids rewriting the offline values every push). */
  offlineDevices = /* @__PURE__ */ new Set();
  /** Last written value per state id (relative), we are the only writer of ack values. */
  valueCache = /* @__PURE__ */ new Map();
  /** Sessions waiting for processing (only the latest push is kept). */
  pendingSessions = null;
  /** Playback position per playing device (counted on between the server reports). */
  progress = /* @__PURE__ */ new Map();
  /** Pauses shown by the adapter for DLNA devices, see pausehold.ts */
  pauseHolds = /* @__PURE__ */ new Map();
  progressTimer;
  /** Last logged report summary per device (debug log only when it changes). */
  lastReport = /* @__PURE__ */ new Map();
  /** Playlists of all users (refreshed with the server info). */
  playlists = [];
  /** Value list of `command.playPlaylist` as written last (JSON), '' = not yet loaded. */
  playlistStatesJson = "";
  processing = false;
  constructor(options = {}) {
    super({ ...options, name: "jellyfin" });
    this.on("ready", this.onReady.bind(this));
    this.on("stateChange", this.onStateChange.bind(this));
    this.on("message", this.onMessage.bind(this));
    this.on("unload", this.onUnload.bind(this));
  }
  /** Own device id; our WebSocket connection shows up as a session with this id and is filtered out. */
  get ownDeviceId() {
    return `ioBroker-${this.namespace}`;
  }
  async onReady() {
    var _a, _b, _c;
    await this.setState("info.connection", false, true);
    const baseUrl = (0, import_api.normalizeBaseUrl)(this.config.url);
    if (!baseUrl) {
      this.log.error("Please enter the address of your Jellyfin server in the instance settings.");
      return;
    }
    const apiKey = ((_a = this.config.apiKey) != null ? _a : "").trim();
    if (!apiKey) {
      this.log.error("Please enter an API key in the instance settings (Jellyfin dashboard \u2192 API keys).");
      return;
    }
    this.sessionIntervalMs = clamp(Number(this.config.updateInterval) || 5, 2, 60) * 1e3;
    this.coverHeight = clamp(Number((_b = this.config.coverHeight) != null ? _b : 300), 0, 2e3);
    this.onlyRemote = this.config.onlyRemoteControllable === true;
    this.requestTimeoutMs = clamp(Number(this.config.requestTimeout) || 10, 2, 60) * 1e3;
    this.api = new import_api.JellyfinApi({
      baseUrl,
      apiKey,
      deviceId: this.ownDeviceId,
      version: (_c = this.version) != null ? _c : "0.0.0",
      timeoutMs: this.requestTimeoutMs
    });
    await this.createServerObjects();
    for (const dev of await this.getDevicesAsync()) {
      const id = dev._id.slice(this.namespace.length + 1);
      this.knownDevices.add(id);
      await this.updateDeviceObjects(id);
    }
    for (const pattern of [
      "*.command.*",
      "*.media.seek",
      "*.media.volume",
      "*.media.mute",
      "*.media.repeat",
      "*.media.shuffle"
    ]) {
      this.subscribeStates(pattern);
    }
    this.subscribeStates("server.refreshLibrary");
    this.serverInfoTimer = this.setInterval(() => {
      void this.refreshServerInfo(false);
      void this.refreshPlaylists();
    }, SERVER_INFO_INTERVAL_MS);
    await this.connect();
  }
  // ---------------------------------------------------------------- connection
  /** Checks the server via REST, loads the sessions once and opens the WebSocket. */
  async connect() {
    this.reconnectTimer = void 0;
    if (this.stopping || !this.api) {
      return;
    }
    if (!await this.refreshServerInfo(true)) {
      this.scheduleReconnect();
      return;
    }
    try {
      this.queueSessions(await this.api.getSessions());
    } catch (e) {
      this.log.debug(`Initial session list failed: ${e.message}`);
    }
    this.openSocket();
    void this.refreshPlaylists();
  }
  /** Loads the playlists of all users, writes `server.playlists` and the selection list of `command.playPlaylist`. */
  async refreshPlaylists() {
    const api = this.api;
    if (!api || this.stopping) {
      return;
    }
    try {
      const users = await api.getUsers();
      const lists = [];
      for (const user of users) {
        lists.push(await api.getPlaylists(user.Id));
      }
      this.playlists = (0, import_playlists.mergePlaylists)(
        lists,
        users.map((u) => u.Id)
      );
    } catch (e) {
      this.log.debug(`Loading the playlists failed: ${e.message}`);
      return;
    }
    await this.writeValue("server.playlists", JSON.stringify(this.playlists.map(({ userId: _u, ...p }) => p)));
    const json = JSON.stringify((0, import_playlists.playlistStates)(this.playlists));
    if (json !== this.playlistStatesJson) {
      this.playlistStatesJson = json;
      for (const id of this.knownDevices) {
        await this.applyPlaylistStates(id);
      }
    }
  }
  /**
   * Writes the playlists as value list of `command.playPlaylist` of one device (selection in VIS and admin).
   *
   * @param id - device object id
   */
  async applyPlaylistStates(id) {
    if (!this.playlistStatesJson) {
      return;
    }
    const stateId = `${id}.command.playPlaylist`;
    try {
      await this.extendObject(stateId, { common: { states: null } });
      await this.extendObject(stateId, {
        common: { states: JSON.parse(this.playlistStatesJson) }
      });
    } catch (e) {
      this.log.debug(`Updating the playlist selection of ${id} failed: ${e.message}`);
    }
  }
  /**
   * Reads /System/Info and writes the server states.
   *
   * @param logErrors - log connection errors (only the first occurrence of each error)
   * @returns true if the server answered
   */
  async refreshServerInfo(logErrors) {
    var _a, _b, _c, _d;
    if (!this.api) {
      return false;
    }
    let info;
    try {
      info = await this.api.getSystemInfo();
    } catch (e) {
      if (logErrors) {
        this.logConnectError(e);
      }
      return false;
    }
    this.serverId = (_a = info.Id) != null ? _a : this.serverId;
    await this.writeValue("server.name", (_b = info.ServerName) != null ? _b : "");
    await this.writeValue("server.version", (_c = info.Version) != null ? _c : "");
    await this.writeValue("server.updateAvailable", info.HasUpdateAvailable === true);
    await this.writeValue("server.restartPending", info.HasPendingRestart === true);
    const major = parseInt((_d = info.Version) != null ? _d : "", 10);
    if (logErrors && !Number.isNaN(major) && major < MIN_SERVER_MAJOR) {
      this.log.warn(
        `Jellyfin ${info.Version} is not supported. Please update the server to version ${MIN_SERVER_MAJOR} or newer.`
      );
    }
    return true;
  }
  /**
   * Logs a connection error once (repeated identical errors only on debug level).
   *
   * @param e - error
   */
  logConnectError(e) {
    let text;
    if (e instanceof import_api.JellyfinHttpError && (e.status === 401 || e.status === 403)) {
      text = "The Jellyfin server rejected the API key. Please check the key in the instance settings.";
    } else if (e instanceof import_api.JellyfinHttpError && e.status === 404) {
      text = "Jellyfin was not found at this address. Please check the server address (incl. port and base path).";
    } else {
      text = `Cannot reach the Jellyfin server: ${e.message}`;
    }
    if (text !== this.lastConnectError) {
      this.lastConnectError = text;
      this.log.error(text);
    } else {
      this.log.debug(text);
    }
  }
  /** Opens the WebSocket. Reconnects are scheduled from the close handler only. */
  openSocket() {
    if (!this.api || this.stopping) {
      return;
    }
    let ws;
    try {
      ws = new WebSocket(this.api.socketUrl);
    } catch (e) {
      this.logConnectError(e);
      this.scheduleReconnect();
      return;
    }
    this.socket = ws;
    this.clearConnectTimer();
    this.connectTimer = this.setTimeout(() => {
      this.connectTimer = void 0;
      if (ws.readyState === WebSocket.CONNECTING) {
        this.log.debug("WebSocket connect timeout");
        ws.close();
      }
    }, this.requestTimeoutMs);
    ws.onopen = () => {
      var _a;
      this.clearConnectTimer();
      this.reconnectDelay = RECONNECT_MIN_MS;
      this.lastConnectError = "";
      ws.send(JSON.stringify({ MessageType: "SessionsStart", Data: `0,${this.sessionIntervalMs}` }));
      void this.setState("info.connection", true, true);
      if (!this.connectedOnce) {
        this.log.info(`Connected to Jellyfin at ${(_a = this.api) == null ? void 0 : _a.baseUrl}`);
        this.connectedOnce = true;
      } else {
        this.log.info("Connection to Jellyfin restored");
      }
    };
    ws.onmessage = (ev) => this.onSocketMessage(ev.data);
    ws.onerror = () => {
      this.log.debug("WebSocket error");
    };
    ws.onclose = (ev) => {
      if (this.socket !== ws) {
        return;
      }
      this.socket = null;
      this.clearConnectTimer();
      this.stopKeepAlive();
      void this.setState("info.connection", false, true);
      if (this.stopping) {
        return;
      }
      this.log.info(`Connection to Jellyfin closed (code ${ev.code}), reconnecting \u2026`);
      this.markAllOffline();
      this.scheduleReconnect();
    };
  }
  /** Stops the connect timeout of the WebSocket. */
  clearConnectTimer() {
    if (this.connectTimer) {
      this.clearTimeout(this.connectTimer);
      this.connectTimer = void 0;
    }
  }
  scheduleReconnect() {
    if (this.stopping || this.reconnectTimer) {
      return;
    }
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(delay * 2, RECONNECT_MAX_MS);
    this.reconnectTimer = this.setTimeout(() => void this.connect(), delay);
  }
  /**
   * Handles one WebSocket message.
   *
   * @param raw - message text
   */
  onSocketMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      this.log.debug("Ignoring invalid WebSocket message");
      return;
    }
    switch (msg == null ? void 0 : msg.MessageType) {
      case "ForceKeepAlive":
        this.startKeepAlive(Number(msg.Data) || 60);
        break;
      case "KeepAlive":
        break;
      case "Sessions":
        if (Array.isArray(msg.Data)) {
          this.queueSessions(msg.Data);
        }
        break;
      case "RestartRequired":
        void this.refreshServerInfo(false);
        break;
      case "ServerRestarting":
      case "ServerShuttingDown":
        this.log.info(`Jellyfin server: ${msg.MessageType}`);
        break;
      default:
        this.log.silly(`Unhandled WebSocket message ${msg == null ? void 0 : msg.MessageType}`);
    }
  }
  /**
   * The server asks for a KeepAlive within `seconds`; we answer at half the interval.
   *
   * @param seconds - timeout announced by the server
   */
  startKeepAlive(seconds) {
    this.stopKeepAlive();
    this.sendSocket({ MessageType: "KeepAlive" });
    this.keepAliveTimer = this.setInterval(
      () => this.sendSocket({ MessageType: "KeepAlive" }),
      Math.max(5, seconds / 2) * 1e3
    );
  }
  stopKeepAlive() {
    if (this.keepAliveTimer) {
      this.clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = void 0;
    }
  }
  /**
   * Sends a message if the socket is open.
   *
   * @param msg - message
   */
  sendSocket(msg) {
    var _a;
    if (((_a = this.socket) == null ? void 0 : _a.readyState) === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(msg));
    }
  }
  // ---------------------------------------------------------------- sessions
  /**
   * Queues a session list; while one list is processed only the newest one is kept.
   *
   * @param list - sessions from REST or WebSocket
   */
  queueSessions(list) {
    this.pendingSessions = list;
    if (!this.processing) {
      void this.processSessions();
    }
  }
  async processSessions() {
    this.processing = true;
    try {
      while (this.pendingSessions && !this.stopping) {
        const list = this.pendingSessions;
        this.pendingSessions = null;
        await this.handleSessions(list);
      }
    } catch (e) {
      this.log.warn(`Processing sessions failed: ${e.message}`);
    } finally {
      this.processing = false;
    }
  }
  /**
   * Writes all sessions to their device objects and marks missing devices as not connected.
   *
   * @param list - sessions
   */
  async handleSessions(list) {
    var _a, _b;
    const own = list.filter(
      // @KI_HINWEIS: sessions of ioBroker itself (this and other jellyfin instances, test scripts) are no devices.
      //     Jellyfin 12 registers our own WebSocket connection with DeviceId = server id ("Jellyfin Server",
      //     client = name of the API key) – it is filtered out as well.
      (s) => !!(s == null ? void 0 : s.DeviceId) && !!s.Id && !s.DeviceId.startsWith(OWN_DEVICE_PREFIX) && !(this.serverId !== "" && s.DeviceId === this.serverId)
    );
    const current = /* @__PURE__ */ new Map();
    for (const dev of (0, import_devices.groupSessions)(own, Date.now()).values()) {
      if (this.onlyRemote && !dev.members.some((m) => m.SupportsRemoteControl) && !this.knownDevices.has(dev.id)) {
        continue;
      }
      current.set(dev.id, dev.view);
    }
    const opts = { baseUrl: (_b = (_a = this.api) == null ? void 0 : _a.baseUrl) != null ? _b : "", coverHeight: this.coverHeight };
    const now = Date.now();
    let playing = 0;
    this.sessions = current;
    for (const [id, s] of current) {
      await this.prepareDevice(id, s);
      this.offlineDevices.delete(id);
      if (this.log.level === "debug" || this.log.level === "silly") {
        const summary = (0, import_session.reportSummary)(s);
        if (this.lastReport.get(id) !== summary) {
          this.lastReport.set(id, summary);
          this.log.debug(`${this.deviceName(id, s)}: Jellyfin reports ${summary}`);
        }
      }
      let view = s;
      const hold = this.pauseHolds.get(id);
      if (hold) {
        const held = (0, import_pausehold.applyPauseHold)(s, hold);
        if (held) {
          view = held;
        } else {
          this.pauseHolds.delete(id);
        }
      }
      if (view.NowPlayingItem) {
        playing++;
      }
      const values = (0, import_session.sessionValues)(view, opts);
      const progress = (0, import_progress.updateProgress)(this.progress.get(id), view, now);
      if (progress) {
        this.progress.set(id, progress);
        Object.assign(values, (0, import_progress.progressValues)(progress, now));
      } else {
        this.progress.delete(id);
      }
      for (const [key, val] of Object.entries(values)) {
        await this.writeValue(`${id}.${key}`, val);
      }
    }
    for (const id of this.progress.keys()) {
      if (!current.has(id)) {
        this.progress.delete(id);
      }
    }
    for (const id of this.pauseHolds.keys()) {
      if (!current.has(id)) {
        this.pauseHolds.delete(id);
      }
    }
    this.updateProgressTimer();
    for (const id of this.knownDevices) {
      if (!current.has(id)) {
        await this.markOffline(id);
      }
    }
    await this.writeValue("server.activeDevices", current.size);
    await this.writeValue("server.playingDevices", playing);
  }
  /**
   * Creates or updates the objects of a device once per adapter run (and when its name changes).
   *
   * @param id - device object id
   * @param s - session
   */
  async prepareDevice(id, s) {
    const name = [(0, import_devices.displayName)(s), s.Client].filter(Boolean).join(" \u2013 ") || s.DeviceId;
    if (this.preparedDevices.get(id) === name) {
      return;
    }
    await this.extendObject(id, {
      type: "device",
      common: { name, statusStates: { onlineId: `${this.namespace}.${id}.info.reachable` } },
      native: { deviceId: s.DeviceId }
    });
    if (!this.preparedDevices.has(id)) {
      await this.updateDeviceObjects(id);
      if (!this.knownDevices.has(id)) {
        this.log.info(`New Jellyfin device: ${name}`);
      }
    }
    this.knownDevices.add(id);
    this.preparedDevices.set(id, name);
  }
  /**
   * Creates or updates the channels and states of a device (once per adapter run).
   *
   * @param id - device object id
   */
  async updateDeviceObjects(id) {
    if (this.updatedDevices.has(id)) {
      return;
    }
    this.updatedDevices.add(id);
    for (const [ch, chName] of Object.entries(import_objects.DEVICE_CHANNELS)) {
      await this.extendObject(`${id}.${ch}`, { type: "channel", common: { name: (0, import_names.tr)(chName) }, native: {} });
    }
    for (const def of import_objects.DEVICE_STATES) {
      const stateId = `${id}.${def.id}`;
      const common = (0, import_objects.toCommon)(def);
      const existing = await this.getObjectAsync(stateId);
      if ((existing == null ? void 0 : existing.type) === "state" && common.states && JSON.stringify(existing.common.states) !== JSON.stringify(common.states)) {
        await this.extendObject(stateId, {
          common: { states: null }
        });
      }
      await this.extendObject(stateId, { type: "state", common, native: {} });
    }
    await this.applyPlaylistStates(id);
    const repeat = await this.getStateAsync(`${id}.media.repeat`);
    if (repeat && typeof repeat.val === "string") {
      const idx = import_objects.REPEAT_MODES.findIndex((m) => m === repeat.val);
      await this.setState(`${id}.media.repeat`, idx >= 0 ? idx : null, true);
    }
  }
  /**
   * Marks a device as not connected (once).
   *
   * @param id - device object id
   */
  async markOffline(id) {
    if (this.offlineDevices.has(id)) {
      return;
    }
    this.offlineDevices.add(id);
    this.lastReport.delete(id);
    this.log.debug(`${this.deviceName(id, void 0)}: no longer reported by Jellyfin`);
    await this.writeValue(`${id}.info.reachable`, false);
    await this.writeValue(`${id}.info.unreachable`, true);
    await this.writeValue(`${id}.info.remoteControl`, false);
    await this.writeValue(`${id}.media.state`, "stop");
  }
  /** Starts the progress timer while a device is playing and stops it otherwise. */
  updateProgressTimer() {
    const running = [...this.progress.values()].some((p) => p.running);
    if (running && !this.progressTimer) {
      this.progressTimer = this.setInterval(() => void this.tickProgress(), PROGRESS_INTERVAL_MS);
    } else if (!running && this.progressTimer) {
      this.clearInterval(this.progressTimer);
      this.progressTimer = void 0;
    }
  }
  // @KI_HINWEIS: Jellyfin reports the position only every few seconds (some clients much less often), so a
  //     player widget would jump. Between the reports the adapter counts on locally; writeValue skips unchanged values.
  /** Writes the counted-on elapsed time of all playing devices. */
  async tickProgress() {
    const now = Date.now();
    try {
      for (const [id, p] of this.progress) {
        if (!p.running) {
          continue;
        }
        for (const [key, val] of Object.entries((0, import_progress.progressValues)(p, now))) {
          await this.writeValue(`${id}.${key}`, val);
        }
      }
    } catch (e) {
      this.log.debug(`Updating the elapsed time failed: ${e.message}`);
    }
  }
  /** Marks all devices as not connected (connection to the server lost). */
  markAllOffline() {
    this.sessions.clear();
    this.progress.clear();
    this.updateProgressTimer();
    void (async () => {
      try {
        for (const id of this.knownDevices) {
          await this.markOffline(id);
        }
      } catch (e) {
        this.log.warn(`Marking devices as not connected failed: ${e.message}`);
      }
    })();
  }
  // @KI_HINWEIS: Jellyfin pushes the full session list every few seconds even without changes; the cache avoids
  //     a database read (setStateChanged) for every unchanged state.
  /**
   * Writes an acknowledged value if it differs from the last written one.
   *
   * @param id - state id relative to the namespace
   * @param val - value
   */
  async writeValue(id, val) {
    if (this.valueCache.has(id) && this.valueCache.get(id) === val) {
      return;
    }
    this.valueCache.set(id, val);
    await this.setState(id, val, true);
  }
  /** Creates the `server` channel. */
  async createServerObjects() {
    await this.extendObject("info", { common: { name: (0, import_names.tr)("Information") } });
    await this.extendObject("info.connection", { common: { name: (0, import_names.tr)("Connected to Jellyfin") } });
    await this.extendObject("server", { type: "channel", common: { name: (0, import_names.tr)("Jellyfin server") }, native: {} });
    for (const def of import_objects.SERVER_STATES) {
      await this.extendObject(def.id, { type: "state", common: (0, import_objects.toCommon)(def), native: {} });
    }
  }
  /** Reloads the sessions via REST (e.g. after a command hit a session that no longer exists). */
  async reloadSessions() {
    try {
      if (this.api) {
        this.queueSessions(await this.api.getSessions());
      }
    } catch (e) {
      this.log.debug(`Reloading sessions failed: ${e.message}`);
    }
  }
  // ---------------------------------------------------------------- commands
  async onStateChange(fullId, state) {
    var _a;
    const api = this.api;
    if (!state || state.ack || !api) {
      return;
    }
    const id = fullId.slice(this.namespace.length + 1);
    if (id === "server.refreshLibrary") {
      await this.run(id, "library scan", () => api.refreshLibrary(), state.val);
      return;
    }
    const dot = id.indexOf(".");
    if (dot < 0) {
      return;
    }
    const device = id.slice(0, dot);
    const key = id.slice(dot + 1);
    const s = this.sessions.get(device);
    if (key in PLAYSTATE_BUTTONS) {
      const button = PLAYSTATE_BUTTONS[key];
      const cmd = button === "PlayPause" ? (0, import_pausehold.resolvePlayPause)(s, this.pauseHolds.get(device)) : button;
      if (this.allowed(device, s, cmd, { type: "playstate" })) {
        if (await this.run(id, cmd, () => api.playstate(s.Id, cmd), true)) {
          await this.updatePauseHold(device, s, cmd);
        }
      }
      return;
    }
    if (key in GENERAL_BUTTONS) {
      const cmd = GENERAL_BUTTONS[key];
      if (this.allowed(device, s, cmd, { type: "general", name: cmd })) {
        await this.run(id, cmd, () => api.generalCommand(s.Id, cmd), true);
      }
      return;
    }
    switch (key) {
      case "media.seek": {
        const pct = Number(state.val);
        const ticks = (_a = s == null ? void 0 : s.NowPlayingItem) == null ? void 0 : _a.RunTimeTicks;
        let ok = false;
        if (!Number.isFinite(pct) || !ticks) {
          this.log.warn(
            `${this.deviceName(device, s)}: cannot jump, nothing with a known duration is playing`
          );
        } else if (this.allowed(device, s, "Seek", { type: "playstate" })) {
          const target = clamp(pct, 0, 100) / 100 * ticks;
          ok = await this.run(id, "Seek", () => api.playstate(s.Id, "Seek", target), void 0);
        }
        await this.afterValueCommand(id, ok);
        return;
      }
      case "media.volume": {
        const vol = Math.round(clamp(Number(state.val), 0, 100));
        let ok = false;
        if (this.allowed(device, s, "SetVolume", { type: "general", name: "SetVolume" })) {
          ok = await this.runAudio(
            id,
            s,
            "SetVolume",
            vol,
            () => api.generalCommand(s.Id, "SetVolume", { Volume: String(vol) })
          );
        }
        if (!ok) {
          await this.afterValueCommand(id, false);
        }
        return;
      }
      case "media.mute": {
        const mute = state.val === true || state.val === "true" || state.val === 1;
        const cmd = mute ? "Mute" : "Unmute";
        let ok = false;
        if (this.allowed(device, s, cmd, { type: "general", name: cmd })) {
          ok = await this.runAudio(id, s, cmd, mute, () => api.generalCommand(s.Id, cmd));
        }
        if (!ok) {
          await this.afterValueCommand(id, false);
        }
        return;
      }
      case "media.repeat": {
        const raw = state.val;
        const mode = typeof raw === "number" ? import_objects.REPEAT_MODES[raw] : import_objects.REPEAT_MODES.find((m) => m === String(raw));
        let ok = false;
        if (!mode) {
          this.log.warn(`Invalid repeat mode "${String(raw)}", allowed: 0 (off), 1 (all), 2 (one)`);
        } else if (this.allowed(device, s, "SetRepeatMode", { type: "general", name: "SetRepeatMode" })) {
          ok = await this.run(id, "SetRepeatMode", () => api.setRepeatMode(s.Id, mode), void 0);
        }
        await this.afterValueCommand(id, ok);
        return;
      }
      case "media.shuffle": {
        const on = state.val === true || state.val === "true" || state.val === 1;
        let ok = false;
        if (this.allowed(device, s, "SetShuffleQueue", { type: "general", name: "SetShuffleQueue" })) {
          ok = await this.run(
            id,
            "SetShuffleQueue",
            () => api.generalCommand(s.Id, "SetShuffleQueue", { ShuffleMode: on ? "Shuffle" : "Sorted" }),
            void 0
          );
        }
        await this.afterValueCommand(id, ok);
        return;
      }
      case "command.playTitle":
      case "command.playPlaylist":
      case "command.playAlbum":
      case "command.playArtist":
      case "command.playShuffled": {
        const term = typeof state.val === "string" ? state.val.trim() : "";
        if (!term) {
          return;
        }
        const shuffle = key === "command.playShuffled";
        const command = shuffle ? "PlayShuffle" : "PlayNow";
        if (this.allowed(device, s, command, { type: "playstate" })) {
          await this.run(
            id,
            command,
            async () => {
              const userId = (0, import_session.sessionUserId)(s);
              const item = await this.resolveItem(key, term, userId);
              if (!item) {
                throw new Error(`nothing found for "${term}"`);
              }
              const steps = (0, import_queue.playSteps)(await this.entriesOf(item, userId), shuffle);
              if (steps.length === 0) {
                throw new Error(`"${itemLabel(item)}" has no entries`);
              }
              this.log.info(
                `${this.deviceName(device, s)}: playing "${itemLabel(item)}"${shuffle ? " in random order" : ""}`
              );
              this.pauseHolds.delete(device);
              for (const step of steps) {
                await api.play(s.Id, step.ids, step.command);
              }
            },
            state.val
          );
        }
        return;
      }
      case "command.message": {
        const msg = (0, import_commands.parseMessage)(state.val);
        if (!msg) {
          return;
        }
        if (this.allowed(device, s, "DisplayMessage", { type: "general", name: "DisplayMessage" })) {
          await this.run(
            id,
            "DisplayMessage",
            () => api.sendMessage(s.Id, msg.text, msg.header, msg.timeoutMs),
            state.val
          );
        }
        return;
      }
      case "command.generalCommand": {
        const cmd = (0, import_commands.parseGeneralCommand)(state.val);
        if (!cmd) {
          this.log.warn(`${this.deviceName(device, s)}: invalid command "${String(state.val)}"`);
          return;
        }
        if (this.allowed(device, s, cmd.name, { type: "general", name: cmd.name })) {
          await this.run(id, cmd.name, () => api.generalCommand(s.Id, cmd.name, cmd.args), state.val);
        }
        return;
      }
      default:
        return;
    }
  }
  /**
   * Checks a command and logs why it is not sent.
   *
   * @param device - device object id
   * @param s - current session
   * @param label - command name for the log
   * @param kind - command kind
   */
  allowed(device, s, label, kind) {
    const reason = (0, import_session.checkCommand)(s, kind);
    if (reason) {
      this.log.warn(`${this.deviceName(device, s)}: ${label} not sent \u2013 ${reason}`);
      return false;
    }
    return true;
  }
  /**
   * Sends a command; on success the state is acknowledged with `ackValue` (undefined = wait for the report).
   *
   * @param id - state id relative to the namespace
   * @param label - command name for the log
   * @param fn - request
   * @param ackValue - value to acknowledge
   */
  async run(id, label, fn, ackValue) {
    try {
      await fn();
    } catch (e) {
      if (e instanceof import_api.JellyfinHttpError && e.status === 404) {
        this.log.warn(`${label}: the device is no longer connected to the server`);
        await this.reloadSessions();
      } else if (e instanceof import_api.JellyfinHttpError && e.status === 400) {
        this.log.warn(`${label}: rejected by the server (unknown command or invalid value)`);
      } else {
        this.log.warn(`${label} failed: ${e.message}`);
      }
      return false;
    }
    this.log.debug(`${label} sent (${id})`);
    if (ackValue !== void 0) {
      await this.setState(id, ackValue, true);
    }
    return true;
  }
  /**
   * Volume/mute: clients that report their audio status confirm the value with the next session report,
   * all others (Android TV app) get the commanded value acknowledged directly.
   *
   * @param id - state id relative to the namespace
   * @param s - session
   * @param label - command name for the log
   * @param value - commanded value
   * @param fn - request
   * @returns true if the command was sent
   */
  async runAudio(id, s, label, value, fn) {
    const reported = (0, import_session.reportsAudio)(s);
    if (!await this.run(id, label, fn, reported ? void 0 : value)) {
      return false;
    }
    if (reported) {
      this.valueCache.delete(id);
    } else {
      this.valueCache.set(id, value);
    }
    return true;
  }
  /**
   * After a command on a value state: on success the next session report writes the real value (cache cleared),
   * otherwise the state jumps back to the last acknowledged value instead of keeping the rejected one (ack=false).
   *
   * @param id - state id relative to the namespace
   * @param ok - command was sent successfully
   */
  async afterValueCommand(id, ok) {
    if (ok) {
      this.valueCache.delete(id);
      return;
    }
    const last = this.valueCache.get(id);
    await this.setState(id, last === void 0 ? null : last, true);
  }
  /**
   * Finds the item for a play command: item id, a known playlist or a search on the server.
   *
   * @param key - command state (relative to the device)
   * @param term - name or id written to the state
   * @param userId - user of the session (library permissions of this user apply)
   */
  async resolveItem(key, term, userId) {
    var _a;
    if (/^[0-9a-f]{32}$/i.test(term)) {
      return { Id: term, Name: term };
    }
    if (key === "command.playPlaylist" || key === "command.playShuffled") {
      const playlist = (0, import_playlists.findPlaylist)(this.playlists, term);
      if (playlist) {
        return { Id: playlist.id, Name: playlist.name, Type: "Playlist" };
      }
    }
    return (_a = this.api) == null ? void 0 : _a.findItem(term, userId, PLAY_TYPES[key]);
  }
  /**
   * Entries of a play command in playing order (see JellyfinApi.entryIds).
   *
   * @param item - item found for the command
   * @param userId - user of the session (undefined for DLNA devices)
   */
  async entriesOf(item, userId) {
    var _a;
    const api = this.api;
    if (!api) {
      return [];
    }
    const owner = item.Type === "Playlist" ? (_a = this.playlists.find((p) => p.id === item.Id)) == null ? void 0 : _a.userId : void 0;
    try {
      return await api.entryIds(item, owner != null ? owner : userId);
    } catch (e) {
      if (e instanceof import_api.JellyfinHttpError && [400, 403, 404].includes(e.status)) {
        this.log.debug(
          `Reading the entries of "${itemLabel(item)}" failed (${e.status}), the server expands it`
        );
        return [item.Id];
      }
      throw e;
    }
  }
  /**
   * Shows or ends the adapter's own pause of a DLNA device after a playback command (see pausehold.ts).
   *
   * @param device - device object id
   * @param s - session before the command
   * @param cmd - command that was sent successfully
   */
  async updatePauseHold(device, s, cmd) {
    const prev = this.pauseHolds.get(device);
    const p = this.progress.get(device);
    const ticks = Math.round((p ? (0, import_progress.elapsedAt)(p, Date.now()) : 0) * import_session.TICKS_PER_SECOND);
    const next = (0, import_pausehold.holdAfterCommand)(cmd, s, prev, ticks);
    if (next === prev) {
      return;
    }
    if (next) {
      this.pauseHolds.set(device, next);
    } else {
      this.pauseHolds.delete(device);
    }
    await this.reloadSessions();
  }
  /**
   * Readable device name for log messages.
   *
   * @param device - device object id
   * @param s - session
   */
  deviceName(device, s) {
    return (s == null ? void 0 : s.DeviceName) || this.preparedDevices.get(device) || device;
  }
  // ---------------------------------------------------------------- sendTo
  /**
   * `sendTo('jellyfin.0', 'message', { text, header?, timeoutMs?, device? })`
   * – shows a message on one device (object id or name) or on all devices that support messages.
   *
   * @param obj - message
   */
  async onMessage(obj) {
    var _a, _b;
    if (!obj || obj.command !== "message") {
      return;
    }
    const payload = typeof obj.message === "string" ? { text: obj.message } : obj.message;
    const msg = (0, import_commands.parseMessage)(payload);
    let sent = 0;
    const errors = [];
    if (!msg || !this.api) {
      errors.push(!msg ? "text is missing" : "adapter is not connected");
    } else {
      const filter = typeof (payload == null ? void 0 : payload.device) === "string" ? payload.device.trim().toLowerCase() : "";
      for (const [id, s] of this.sessions) {
        const match = !filter || id.toLowerCase() === filter || ((_a = s.DeviceName) != null ? _a : "").toLowerCase().includes(filter) || ((_b = this.preparedDevices.get(id)) != null ? _b : "").toLowerCase().includes(filter);
        if (!match || (0, import_session.checkCommand)(s, { type: "general", name: "DisplayMessage" })) {
          continue;
        }
        try {
          await this.api.sendMessage(s.Id, msg.text, msg.header, msg.timeoutMs);
          sent++;
        } catch (e) {
          errors.push(`${this.deviceName(id, s)}: ${e.message}`);
        }
      }
      if (!sent && !errors.length) {
        errors.push("no connected device accepts messages");
      }
    }
    if (errors.length) {
      this.log.warn(`sendTo message: ${errors.join("; ")}`);
    }
    if (obj.callback) {
      this.sendTo(obj.from, obj.command, { sent, errors }, obj.callback);
    }
  }
  // ---------------------------------------------------------------- unload
  onUnload(callback) {
    try {
      this.stopping = true;
      this.clearConnectTimer();
      this.stopKeepAlive();
      if (this.reconnectTimer) {
        this.clearTimeout(this.reconnectTimer);
      }
      if (this.serverInfoTimer) {
        this.clearInterval(this.serverInfoTimer);
      }
      if (this.progressTimer) {
        this.clearInterval(this.progressTimer);
      }
      if (this.socket) {
        this.sendSocket({ MessageType: "SessionsStop" });
        this.socket.close();
        this.socket = null;
      }
      void this.setState("info.connection", false, true);
    } finally {
      callback();
    }
  }
}
function clamp(v, min, max) {
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : min;
}
function itemLabel(i) {
  var _a, _b, _c, _d, _e;
  if (i.Type === "Episode" && i.SeriesName) {
    const se = `S${String((_a = i.ParentIndexNumber) != null ? _a : 0).padStart(2, "0")}E${String((_b = i.IndexNumber) != null ? _b : 0).padStart(2, "0")}`;
    return `${i.SeriesName} ${se} \u2013 ${(_c = i.Name) != null ? _c : ""}`;
  }
  return i.ProductionYear ? `${(_d = i.Name) != null ? _d : i.Id} (${i.ProductionYear})` : (_e = i.Name) != null ? _e : i.Id;
}
if (require.main !== module) {
  module.exports = (options) => new Jellyfin(options);
} else {
  (() => new Jellyfin())();
}
//# sourceMappingURL=main.js.map
