/*
 * ioBroker.jellyfin – monitor and control Jellyfin clients
 * Copyright (c) 2026 Schimi <github@world-mg.de>, MIT License
 */
import * as utils from '@iobroker/adapter-core';
import { JellyfinApi, JellyfinHttpError, normalizeBaseUrl, SHUFFLE_TYPES } from './lib/api';
import { findPlaylist, mergePlaylists, playlistStates, type Playlist } from './lib/playlists';
import { displayName, groupSessions } from './lib/devices';
import { DEVICE_CHANNELS, DEVICE_STATES, REPEAT_MODES, SERVER_STATES, toCommon } from './lib/objects';
import { tr } from './lib/names';
import { isBlank, parseGeneralCommand, parseMessage, parseNumber, type MessagePayload } from './lib/commands';
import {
    checkCommand,
    reportSummary,
    reportsAudio,
    sessionUserId,
    sessionValues,
    TICKS_PER_SECOND,
    type CommandKind,
} from './lib/session';
import { elapsedAt, progressValues, updateProgress, type Progress } from './lib/progress';
import { applyPauseHold, holdAfterCommand, resolvePlayPause, type PauseHold } from './lib/pausehold';
import { playSteps } from './lib/queue';
import type { ItemInfo, PlaystateCommand, RepeatMode, SessionInfo, SocketMessage, SystemInfo } from './lib/types';

/** DeviceId prefix of all ioBroker connections (`ioBroker-jellyfin.0`, …); filtered out of the device list. */
const OWN_DEVICE_PREFIX = 'ioBroker-';
/** Minimum supported Jellyfin major version. */
const MIN_SERVER_MAJOR = 12;
/** First and maximum reconnect delay. */
const RECONNECT_MIN_MS = 5_000;
const RECONNECT_MAX_MS = 60_000;
/** Server info (update available, restart pending) is refreshed in this interval. */
const SERVER_INFO_INTERVAL_MS = 10 * 60_000;
/** The WebSocket counts as dead after this time without any message (longer for long intervals). */
const MIN_SILENCE_MS = 90_000;
/** Deleted objects are handled this long after the last deletion. */
const DELETED_DELAY_MS = 5_000;
/** Interval in which the elapsed time of playing devices is counted on. */
const PROGRESS_INTERVAL_MS = 1_000;

/** Playstate buttons: state id below the device → Jellyfin command. */
const PLAYSTATE_BUTTONS: Record<string, PlaystateCommand> = {
    'command.play': 'Unpause',
    'command.pause': 'Pause',
    'command.playPause': 'PlayPause',
    'command.stop': 'Stop',
    'command.next': 'NextTrack',
    'command.previous': 'PreviousTrack',
    'command.forward': 'FastForward',
    'command.rewind': 'Rewind',
};

/** Item types searched per play command (undefined = all types of SEARCH_TYPES). */
const PLAY_TYPES: Record<string, string | undefined> = {
    'command.playPlaylist': 'Playlist',
    'command.playAlbum': 'MusicAlbum',
    'command.playArtist': 'MusicArtist',
    'command.playShuffled': SHUFFLE_TYPES,
};

/** General command buttons: state id below the device → GeneralCommandType. */
const GENERAL_BUTTONS: Record<string, string> = {
    'command.volumeUp': 'VolumeUp',
    'command.volumeDown': 'VolumeDown',
    'command.toggleMute': 'ToggleMute',
};

class Jellyfin extends utils.Adapter {
    private api: JellyfinApi | null = null;
    private socket: WebSocket | null = null;
    private keepAliveTimer: ioBroker.Interval | undefined;
    private reconnectTimer: ioBroker.Timeout | undefined;
    private connectTimer: ioBroker.Timeout | undefined;
    /** Time of the last WebSocket message (monotonic clock, a corrected system time must not matter) */
    private lastMessageAt = 0;
    private requestTimeoutMs = 10_000;
    private serverInfoTimer: ioBroker.Interval | undefined;
    private reconnectDelay = RECONNECT_MIN_MS;
    private stopping = false;
    private connectedOnce = false;
    private lastConnectError = '';
    private sessionIntervalMs = 5_000;
    private coverHeight = 300;
    private onlyRemote = false;
    /** Id of the Jellyfin server (from /System/Info) */
    private serverId = '';

    /** Current session per device object id. */
    private sessions = new Map<string, SessionInfo>();
    /** Devices whose objects exist (from the database or created in this run). */
    private knownDevices = new Set<string>();
    /** Devices whose objects were created/updated in this run, value = device name written. */
    private preparedDevices = new Map<string, string>();
    /** Devices whose channel and state objects were updated in this run. */
    private updatedDevices = new Set<string>();
    /** Ids (relative) of deleted objects that are not handled yet. */
    private deletedObjects = new Set<string>();
    private deletedTimer: ioBroker.Timeout | undefined;
    /** Devices currently marked as not connected (avoids rewriting the offline values every push). */
    private offlineDevices = new Set<string>();
    /** Last written value per state id (relative), we are the only writer of ack values. */
    private valueCache = new Map<string, ioBroker.StateValue>();
    /** Commanded values that wait for the next session report, key = state id (relative). */
    private unconfirmed = new Map<string, ioBroker.StateValue>();
    /** Values of the read/write states at adapter start, key = state id (relative). */
    private storedValues = new Map<string, ioBroker.StateValue>();
    /** Sessions waiting for processing (only the latest push is kept). */
    private pendingSessions: SessionInfo[] | null = null;
    /** The connection was lost, all devices have to be marked as not connected. */
    private pendingOffline = false;
    /** Playback position per playing device (counted on between the server reports). */
    private progress = new Map<string, Progress>();
    /** Pauses shown by the adapter for DLNA devices, see pausehold.ts */
    private pauseHolds = new Map<string, PauseHold>();
    private progressTimer: ioBroker.Interval | undefined;
    /** Last logged report summary per device (debug log only when it changes). */
    private lastReport = new Map<string, string>();
    /** Playlists of all users (refreshed with the server info). */
    private playlists: Playlist[] = [];
    /** Value list of `command.playPlaylist` as written last (JSON), '' = not yet loaded. */
    private playlistStatesJson = '';
    private processing = false;

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'jellyfin' });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('objectChange', this.onObjectChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /** Own device id; our WebSocket connection shows up as a session with this id and is filtered out. */
    private get ownDeviceId(): string {
        return `ioBroker-${this.namespace}`;
    }

    private async onReady(): Promise<void> {
        await this.setState('info.connection', false, true);

        const baseUrl = normalizeBaseUrl(this.config.url);
        if (!baseUrl) {
            this.log.error('Please enter the address of your Jellyfin server in the instance settings.');
            return;
        }
        const apiKey = (this.config.apiKey ?? '').trim();
        if (!apiKey) {
            this.log.error('Please enter an API key in the instance settings (Jellyfin dashboard → API keys).');
            return;
        }
        this.sessionIntervalMs = clamp(Number(this.config.updateInterval) || 5, 2, 60) * 1000;
        this.coverHeight = clamp(Number(this.config.coverHeight ?? 300), 0, 2000);
        this.onlyRemote = this.config.onlyRemoteControllable === true;

        this.requestTimeoutMs = clamp(Number(this.config.requestTimeout) || 10, 2, 60) * 1000;
        this.api = new JellyfinApi({
            baseUrl,
            apiKey,
            deviceId: this.ownDeviceId,
            version: this.version ?? '0.0.0',
            timeoutMs: this.requestTimeoutMs,
        });

        await this.createServerObjects();
        for (const dev of await this.getDevicesAsync()) {
            const id = dev._id.slice(this.namespace.length + 1);
            this.knownDevices.add(id);
            // Devices that are offline right now still get the current object definitions
            // (otherwise e.g. an old `media.repeat` would keep its string type until the device returns).
            await this.updateDeviceObjects(id);
            await this.confirmMissedCommands(id);
        }

        for (const pattern of [
            '*.command.*',
            '*.media.seek',
            '*.media.volume',
            '*.media.mute',
            '*.media.repeat',
            '*.media.shuffle',
        ]) {
            this.subscribeStates(pattern);
        }
        this.subscribeStates('server.refreshLibrary');
        this.subscribeObjects('*');

        this.serverInfoTimer = this.setInterval(() => {
            void this.refreshServerInfo(false);
            void this.refreshPlaylists();
        }, SERVER_INFO_INTERVAL_MS);
        await this.connect();
    }

    // ---------------------------------------------------------------- connection

    /** Checks the server via REST, loads the sessions once and opens the WebSocket. */
    private async connect(): Promise<void> {
        this.reconnectTimer = undefined;
        if (this.stopping || !this.api) {
            return;
        }
        if (!(await this.refreshServerInfo(true))) {
            // At adapter start the states still show what was playing before the restart
            this.markAllOffline();
            this.scheduleReconnect();
            return;
        }
        try {
            this.queueSessions(await this.api.getSessions());
        } catch (e) {
            this.log.debug(`Initial session list failed: ${(e as Error).message}`);
        }
        this.openSocket();
        void this.refreshPlaylists();
    }

    /** Loads the playlists of all users, writes `server.playlists` and the selection list of `command.playPlaylist`. */
    private async refreshPlaylists(): Promise<void> {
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
            this.playlists = mergePlaylists(
                lists,
                users.map(u => u.Id),
            );
        } catch (e) {
            this.log.debug(`Loading the playlists failed: ${(e as Error).message}`);
            return;
        }
        await this.writeValue('server.playlists', JSON.stringify(this.playlists.map(({ userId: _u, ...p }) => p)));
        const json = JSON.stringify(playlistStates(this.playlists));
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
    private async applyPlaylistStates(id: string): Promise<void> {
        if (!this.playlistStatesJson) {
            return;
        }
        const stateId = `${id}.command.playPlaylist`;
        try {
            // The state may have been deleted by the user, extendObject would create an incomplete object
            if (!(await this.getObjectAsync(stateId))) {
                return;
            }
            // ExtendObject merges common.states – clear first, otherwise deleted playlists would stay
            await this.extendObject(stateId, { common: { states: null } });
            await this.extendObject(stateId, {
                common: { states: JSON.parse(this.playlistStatesJson) as Record<string, string> },
            });
        } catch (e) {
            this.log.debug(`Updating the playlist selection of ${id} failed: ${(e as Error).message}`);
        }
    }

    /**
     * Reads /System/Info and writes the server states.
     *
     * @param logErrors - log connection errors (only the first occurrence of each error)
     * @returns true if the server answered
     */
    private async refreshServerInfo(logErrors: boolean): Promise<boolean> {
        if (!this.api) {
            return false;
        }
        let info: SystemInfo;
        try {
            info = await this.api.getSystemInfo();
        } catch (e) {
            if (logErrors) {
                this.logConnectError(e);
            }
            return false;
        }
        this.serverId = info.Id ?? this.serverId;
        await this.writeValue('server.name', info.ServerName ?? '');
        await this.writeValue('server.version', info.Version ?? '');
        await this.writeValue('server.updateAvailable', info.HasUpdateAvailable === true);
        await this.writeValue('server.restartPending', info.HasPendingRestart === true);
        const major = parseInt(info.Version ?? '', 10);
        if (logErrors && !Number.isNaN(major) && major < MIN_SERVER_MAJOR) {
            this.log.warn(
                `Jellyfin ${info.Version} is not supported. Please update the server to version ${MIN_SERVER_MAJOR} or newer.`,
            );
        }
        return true;
    }

    /**
     * Logs a connection error once (repeated identical errors only on debug level).
     *
     * @param e - error
     */
    private logConnectError(e: unknown): void {
        let text: string;
        if (e instanceof JellyfinHttpError && (e.status === 401 || e.status === 403)) {
            text = 'The Jellyfin server rejected the API key. Please check the key in the instance settings.';
        } else if (e instanceof JellyfinHttpError && e.status === 404) {
            text =
                'Jellyfin was not found at this address. Please check the server address (incl. port and base path).';
        } else {
            text = `Cannot reach the Jellyfin server: ${(e as Error).message}`;
        }
        if (text !== this.lastConnectError) {
            this.lastConnectError = text;
            this.log.error(text);
        } else {
            this.log.debug(text);
        }
    }

    /** Opens the WebSocket. Reconnects are scheduled from the close handler only. */
    private openSocket(): void {
        if (!this.api || this.stopping) {
            return;
        }
        let ws: WebSocket;
        try {
            ws = new WebSocket(this.api.socketUrl);
        } catch (e) {
            this.logConnectError(e);
            this.scheduleReconnect();
            return;
        }
        this.socket = ws;
        // WebSocket has no connect timeout of its own – without this a hanging connect
        // would wait for the operating system's TCP timeout before the reconnect logic starts.
        this.clearConnectTimer();
        this.connectTimer = this.setTimeout(() => {
            this.connectTimer = undefined;
            if (ws.readyState === WebSocket.CONNECTING) {
                this.log.debug('WebSocket connect timeout');
                ws.close();
            }
        }, this.requestTimeoutMs);
        ws.onopen = () => {
            this.clearConnectTimer();
            this.lastMessageAt = performance.now();
            this.reconnectDelay = RECONNECT_MIN_MS;
            this.lastConnectError = '';
            // "initial delay, interval" in ms – the server then pushes the session list in this interval
            ws.send(JSON.stringify({ MessageType: 'SessionsStart', Data: `0,${this.sessionIntervalMs}` }));
            void this.setState('info.connection', true, true);
            if (!this.connectedOnce) {
                this.log.info(`Connected to Jellyfin at ${this.api?.baseUrl}`);
                this.connectedOnce = true;
            } else {
                this.log.info('Connection to Jellyfin restored');
            }
        };
        ws.onmessage = ev => {
            // a connection that was given up as dead may still deliver old session lists
            if (this.socket === ws) {
                this.onSocketMessage(ev.data);
            }
        };
        ws.onerror = () => {
            // WHATWG WebSocket: an error is always followed by a close event
            this.log.debug('WebSocket error');
        };
        ws.onclose = ev => {
            if (this.socket === ws) {
                this.onDisconnected(`code ${ev.code}`);
            }
        };
    }

    /**
     * Handles the end of the WebSocket connection.
     *
     * @param reason - reason for the log
     */
    private onDisconnected(reason: string): void {
        this.socket = null;
        this.clearConnectTimer();
        this.stopKeepAlive();
        void this.setState('info.connection', false, true);
        if (this.stopping) {
            return;
        }
        this.log.info(`Connection to Jellyfin closed (${reason}), reconnecting …`);
        this.markAllOffline();
        this.scheduleReconnect();
    }

    /** Stops the connect timeout of the WebSocket. */
    private clearConnectTimer(): void {
        if (this.connectTimer) {
            this.clearTimeout(this.connectTimer);
            this.connectTimer = undefined;
        }
    }

    private scheduleReconnect(): void {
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
    private onSocketMessage(raw: unknown): void {
        this.lastMessageAt = performance.now();
        let msg: SocketMessage;
        try {
            msg = JSON.parse(String(raw)) as SocketMessage;
        } catch {
            this.log.debug('Ignoring invalid WebSocket message');
            return;
        }
        switch (msg?.MessageType) {
            case 'ForceKeepAlive':
                this.startKeepAlive(Number(msg.Data) || 60);
                break;
            case 'KeepAlive':
                break;
            case 'Sessions':
                if (Array.isArray(msg.Data)) {
                    this.queueSessions(msg.Data as SessionInfo[]);
                }
                break;
            case 'RestartRequired':
                void this.refreshServerInfo(false);
                break;
            case 'ServerRestarting':
            case 'ServerShuttingDown':
                this.log.info(`Jellyfin server: ${msg.MessageType}`);
                break;
            default:
                this.log.silly(`Unhandled WebSocket message ${msg?.MessageType}`);
        }
    }

    // If the server or the network disappears without closing the connection, the WebSocket stays open until the
    // operating system gives up after many minutes. Jellyfin answers every KeepAlive and pushes the session list all
    // the time, so a long silence means that the connection is dead.
    /**
     * The server asks for a KeepAlive within `seconds`; we answer at half the interval.
     *
     * @param seconds - timeout announced by the server
     */
    private startKeepAlive(seconds: number): void {
        this.stopKeepAlive();
        this.sendSocket({ MessageType: 'KeepAlive' });
        const intervalMs = Math.max(5, seconds / 2) * 1000;
        const maxSilenceMs = Math.max(MIN_SILENCE_MS, 3 * intervalMs, 3 * this.sessionIntervalMs);
        this.keepAliveTimer = this.setInterval(() => {
            const ws = this.socket;
            if (ws && performance.now() - this.lastMessageAt > maxSilenceMs) {
                this.onDisconnected('no answer from the server');
                // its close event can come minutes later and is ignored then
                ws.close();
                return;
            }
            this.sendSocket({ MessageType: 'KeepAlive' });
        }, intervalMs);
    }

    private stopKeepAlive(): void {
        if (this.keepAliveTimer) {
            this.clearInterval(this.keepAliveTimer);
            this.keepAliveTimer = undefined;
        }
    }

    /**
     * Sends a message if the socket is open.
     *
     * @param msg - message
     */
    private sendSocket(msg: SocketMessage): void {
        if (this.socket?.readyState === WebSocket.OPEN) {
            this.socket.send(JSON.stringify(msg));
        }
    }

    // ---------------------------------------------------------------- sessions

    /**
     * Queues a session list; while one list is processed only the newest one is kept.
     *
     * @param list - sessions from REST or WebSocket
     */
    private queueSessions(list: SessionInfo[]): void {
        this.pendingSessions = list;
        if (!this.processing) {
            void this.processSessions();
        }
    }

    private async processSessions(): Promise<void> {
        this.processing = true;
        try {
            while ((this.pendingOffline || this.pendingSessions) && !this.stopping) {
                if (this.pendingOffline) {
                    this.pendingOffline = false;
                    for (const id of this.knownDevices) {
                        await this.markOffline(id);
                    }
                    await this.writeValue('server.activeDevices', 0);
                    await this.writeValue('server.playingDevices', 0);
                    continue;
                }
                const list = this.pendingSessions!;
                this.pendingSessions = null;
                await this.handleSessions(list);
            }
        } catch (e) {
            this.log.warn(`Processing sessions failed: ${(e as Error).message}`);
        } finally {
            this.processing = false;
        }
    }

    /**
     * Writes all sessions to their device objects and marks missing devices as not connected.
     *
     * @param list - sessions
     */
    private async handleSessions(list: SessionInfo[]): Promise<void> {
        const own = list.filter(
            // Sessions of ioBroker itself (this and other jellyfin instances, test scripts) are no devices.
            // Jellyfin 12 registers our own WebSocket connection with DeviceId = server id ("Jellyfin Server",
            // client = name of the API key) – it is filtered out as well.
            s =>
                !!s?.DeviceId &&
                !!s.Id &&
                !s.DeviceId.startsWith(OWN_DEVICE_PREFIX) &&
                !(this.serverId !== '' && s.DeviceId === this.serverId),
        );
        const current = new Map<string, SessionInfo>();
        for (const dev of groupSessions(own, Date.now()).values()) {
            if (this.onlyRemote && !dev.members.some(m => m.SupportsRemoteControl) && !this.knownDevices.has(dev.id)) {
                continue;
            }
            current.set(dev.id, dev.view);
        }

        const opts = { baseUrl: this.api?.baseUrl ?? '', coverHeight: this.coverHeight };
        const now = Date.now();
        let playing = 0;
        // Set before the states are written – a device whose states are visible must also accept commands.
        this.sessions = current;
        for (const [id, s] of current) {
            await this.prepareDevice(id, s);
            this.offlineDevices.delete(id);
            if (this.log.level === 'debug' || this.log.level === 'silly') {
                const summary = reportSummary(s);
                if (this.lastReport.get(id) !== summary) {
                    this.lastReport.set(id, summary);
                    this.log.debug(`${this.deviceName(id, s)}: Jellyfin reports ${summary}`);
                }
            }
            let view = s;
            const hold = this.pauseHolds.get(id);
            if (hold) {
                const held = applyPauseHold(s, hold);
                if (held) {
                    view = held;
                } else {
                    this.pauseHolds.delete(id);
                }
            }
            if (view.NowPlayingItem) {
                playing++;
            }
            const values = sessionValues(view, opts);
            const progress = updateProgress(this.progress.get(id), view, now);
            if (progress) {
                this.progress.set(id, progress);
                Object.assign(values, progressValues(progress, now));
            } else {
                this.progress.delete(id);
            }
            for (const [key, val] of Object.entries(values)) {
                await this.writeValue(`${id}.${key}`, val);
            }
            await this.confirmCommands(id);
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
        await this.writeValue('server.activeDevices', current.size);
        await this.writeValue('server.playingDevices', playing);
    }

    /**
     * Creates or updates the objects of a device once per adapter run (and when its name changes).
     *
     * @param id - device object id
     * @param s - session
     */
    private async prepareDevice(id: string, s: SessionInfo): Promise<void> {
        const name = [displayName(s), s.Client].filter(Boolean).join(' – ') || s.DeviceId;
        if (this.preparedDevices.get(id) === name && this.updatedDevices.has(id)) {
            return;
        }
        await this.extendObject(id, {
            type: 'device',
            common: { name, statusStates: { onlineId: `${this.namespace}.${id}.info.reachable` } },
            native: { deviceId: s.DeviceId },
        });
        await this.updateDeviceObjects(id);
        if (!this.knownDevices.has(id)) {
            this.log.info(`New Jellyfin device: ${name}`);
        }
        this.knownDevices.add(id);
        this.preparedDevices.set(id, name);
    }

    /**
     * Creates or updates the channels and states of a device (once per adapter run and after objects were deleted).
     *
     * @param id - device object id
     */
    private async updateDeviceObjects(id: string): Promise<void> {
        if (this.updatedDevices.has(id)) {
            return;
        }
        this.updatedDevices.add(id);
        for (const [ch, chName] of Object.entries(DEVICE_CHANNELS)) {
            await this.extendObject(`${id}.${ch}`, { type: 'channel', common: { name: tr(chName) }, native: {} });
        }
        for (const def of DEVICE_STATES) {
            const stateId = `${id}.${def.id}`;
            const common = toCommon(def);
            const existing = await this.getObjectAsync(stateId);
            if (
                existing?.type === 'state' &&
                common.states &&
                JSON.stringify(existing.common.states) !== JSON.stringify(common.states)
            ) {
                // ExtendObject merges common.states, so outdated keys would stay. Clearing the
                // property first makes the next extendObject write the new states as a whole
                // (no full object rewrite, so common.custom, e.g. history settings, stays untouched).
                await this.extendObject(stateId, {
                    common: { states: null },
                });
            }
            await this.extendObject(stateId, { type: 'state', common, native: {} });
        }
        await this.applyPlaylistStates(id);
        // `media.repeat` was a string with the Jellyfin names up to 0.1.3
        const repeat = await this.getStateAsync(`${id}.media.repeat`);
        if (repeat && typeof repeat.val === 'string') {
            const idx = REPEAT_MODES.findIndex(m => m === repeat.val);
            await this.setState(`${id}.media.repeat`, idx >= 0 ? idx : null, true);
        }
    }

    /**
     * Marks a device as not connected (once).
     *
     * @param id - device object id
     */
    private async markOffline(id: string): Promise<void> {
        await this.confirmCommands(id);
        if (this.offlineDevices.has(id)) {
            return;
        }
        this.offlineDevices.add(id);
        this.lastReport.delete(id);
        this.log.debug(`${this.deviceName(id, undefined)}: no longer reported by Jellyfin`);
        await this.writeValue(`${id}.info.reachable`, false);
        await this.writeValue(`${id}.info.unreachable`, true);
        await this.writeValue(`${id}.info.remoteControl`, false);
        await this.writeValue(`${id}.media.state`, 'stop');
    }

    /** Starts the progress timer while a device is playing and stops it otherwise. */
    private updateProgressTimer(): void {
        const running = [...this.progress.values()].some(p => p.running);
        if (running && !this.progressTimer) {
            this.progressTimer = this.setInterval(() => void this.tickProgress(), PROGRESS_INTERVAL_MS);
        } else if (!running && this.progressTimer) {
            this.clearInterval(this.progressTimer);
            this.progressTimer = undefined;
        }
    }

    // Jellyfin reports the position only every few seconds (some clients much less often), so a
    // player widget would jump. Between the reports the adapter counts on locally; writeValue skips unchanged values.
    /** Writes the counted-on elapsed time of all playing devices. */
    private async tickProgress(): Promise<void> {
        const now = Date.now();
        try {
            for (const [id, p] of this.progress) {
                if (!p.running) {
                    continue;
                }
                for (const [key, val] of Object.entries(progressValues(p, now))) {
                    await this.writeValue(`${id}.${key}`, val);
                }
            }
        } catch (e) {
            this.log.debug(`Updating the elapsed time failed: ${(e as Error).message}`);
        }
    }

    /** Marks all devices as not connected (connection to the server lost). */
    private markAllOffline(): void {
        this.sessions.clear();
        this.progress.clear();
        this.updateProgressTimer();
        // Done by processSessions: a list that is still being written would show its devices as connected again
        this.pendingSessions = null;
        this.pendingOffline = true;
        if (!this.processing) {
            void this.processSessions();
        }
    }

    // Jellyfin pushes the full session list every few seconds even without changes; the cache avoids
    // a database read (setStateChanged) for every unchanged state.
    /**
     * Writes an acknowledged value if it differs from the last written one.
     *
     * @param id - state id relative to the namespace
     * @param val - value
     */
    private async writeValue(id: string, val: ioBroker.StateValue): Promise<void> {
        if (this.valueCache.has(id) && this.valueCache.get(id) === val) {
            return;
        }
        this.valueCache.set(id, val);
        this.unconfirmed.delete(id);
        await this.setState(id, val, true);
    }

    // Handled a few seconds after the last deletion: admin deletes a device object by object, and when the whole
    // instance is deleted, objects created again in between would be left behind.
    /**
     * Notes objects of devices that were deleted by the user.
     *
     * @param fullId - object id
     * @param obj - new object, null = deleted
     */
    private onObjectChange(fullId: string, obj: ioBroker.Object | null | undefined): void {
        if (obj || this.stopping || !fullId.startsWith(`${this.namespace}.`)) {
            return;
        }
        const id = fullId.slice(this.namespace.length + 1);
        const device = id.split('.')[0];
        if (!this.knownDevices.has(device) && !this.updatedDevices.has(device)) {
            return;
        }
        this.deletedObjects.add(id);
        if (this.deletedTimer) {
            this.clearTimeout(this.deletedTimer);
        }
        this.deletedTimer = this.setTimeout(() => this.forgetDeletedObjects(), DELETED_DELAY_MS);
    }

    /**
     * Forgets deleted objects, so that they are created again with the next report of a connected device
     * (otherwise its values would be written to states without objects).
     */
    private forgetDeletedObjects(): void {
        this.deletedTimer = undefined;
        for (const id of this.deletedObjects) {
            this.knownDevices.delete(id);
            this.preparedDevices.delete(id);
            this.updatedDevices.delete(id.split('.')[0]);
            for (const key of this.valueCache.keys()) {
                if (key === id || key.startsWith(`${id}.`)) {
                    this.valueCache.delete(key);
                }
            }
        }
        this.deletedObjects.clear();
    }

    /** Creates the `server` channel. */
    private async createServerObjects(): Promise<void> {
        // Js-controller keeps the names of existing instanceObjects on upgrade,
        // so instances installed before 0.1.2 would keep the English-only names.
        await this.extendObject('info', { common: { name: tr('Information') } });
        await this.extendObject('info.connection', { common: { name: tr('Connected to Jellyfin') } });
        await this.extendObject('server', { type: 'channel', common: { name: tr('Jellyfin server') }, native: {} });
        for (const def of SERVER_STATES) {
            await this.extendObject(def.id, { type: 'state', common: toCommon(def), native: {} });
        }
    }

    /** Reloads the sessions via REST (e.g. after a command hit a session that no longer exists). */
    private async reloadSessions(): Promise<void> {
        try {
            if (this.api) {
                this.queueSessions(await this.api.getSessions());
            }
        } catch (e) {
            this.log.debug(`Reloading sessions failed: ${(e as Error).message}`);
        }
    }

    // ---------------------------------------------------------------- commands

    private async onStateChange(fullId: string, state: ioBroker.State | null | undefined): Promise<void> {
        const api = this.api;
        if (!state || state.ack || !api) {
            return;
        }
        const id = fullId.slice(this.namespace.length + 1);
        if (id === 'server.refreshLibrary') {
            await this.run(id, 'library scan', () => api.refreshLibrary(), state.val);
            return;
        }
        const dot = id.indexOf('.');
        if (dot < 0) {
            return;
        }
        const device = id.slice(0, dot);
        const key = id.slice(dot + 1);
        const s = this.sessions.get(device);

        if (key in PLAYSTATE_BUTTONS) {
            const button = PLAYSTATE_BUTTONS[key];
            const cmd = button === 'PlayPause' ? resolvePlayPause(s, this.pauseHolds.get(device)) : button;
            if (this.allowed(device, s, cmd, { type: 'playstate' })) {
                if (await this.run(id, cmd, () => api.playstate(s.Id, cmd), true)) {
                    await this.updatePauseHold(device, s, cmd);
                }
            }
            return;
        }
        if (key in GENERAL_BUTTONS) {
            const cmd = GENERAL_BUTTONS[key];
            if (this.allowed(device, s, cmd, { type: 'general', name: cmd })) {
                await this.run(id, cmd, () => api.generalCommand(s.Id, cmd), true);
            }
            return;
        }

        switch (key) {
            case 'media.seek': {
                const pct = parseNumber(state.val);
                const ticks = s?.NowPlayingItem?.RunTimeTicks;
                let ok = false;
                if (!Number.isFinite(pct)) {
                    this.log.warn(`Invalid position "${String(state.val)}", allowed: 0 to 100 (percent)`);
                } else if (!ticks) {
                    this.log.warn(
                        `${this.deviceName(device, s)}: cannot jump, nothing with a known duration is playing`,
                    );
                } else if (this.allowed(device, s, 'Seek', { type: 'playstate' })) {
                    const target = (clamp(pct, 0, 100) / 100) * ticks;
                    // value comes back with the next session report
                    ok = await this.run(id, 'Seek', () => api.playstate(s.Id, 'Seek', target), undefined);
                }
                await this.afterValueCommand(id, ok, clamp(pct, 0, 100));
                return;
            }
            case 'media.volume': {
                const num = parseNumber(state.val);
                const vol = Math.round(clamp(num, 0, 100));
                let ok = false;
                if (!Number.isFinite(num)) {
                    this.log.warn(`Invalid volume "${String(state.val)}", allowed: 0 to 100 (percent)`);
                } else if (this.allowed(device, s, 'SetVolume', { type: 'general', name: 'SetVolume' })) {
                    ok = await this.runAudio(id, s, 'SetVolume', vol, () =>
                        api.generalCommand(s.Id, 'SetVolume', { Volume: String(vol) }),
                    );
                }
                if (!ok) {
                    await this.afterValueCommand(id, false);
                }
                return;
            }
            case 'media.mute': {
                const mute = state.val === true || state.val === 'true' || state.val === 1;
                const cmd = mute ? 'Mute' : 'Unmute';
                let ok = false;
                if (this.allowed(device, s, cmd, { type: 'general', name: cmd })) {
                    ok = await this.runAudio(id, s, cmd, mute, () => api.generalCommand(s.Id, cmd));
                }
                if (!ok) {
                    await this.afterValueCommand(id, false);
                }
                return;
            }
            case 'media.repeat': {
                // 0/1/2 (role media.mode.repeat); the Jellyfin names are accepted as well
                const raw = state.val;
                const mode: RepeatMode | undefined =
                    typeof raw === 'number' ? REPEAT_MODES[raw] : REPEAT_MODES.find(m => m === String(raw));
                let ok = false;
                if (!mode) {
                    this.log.warn(`Invalid repeat mode "${String(raw)}", allowed: 0 (off), 1 (all), 2 (one)`);
                } else if (this.allowed(device, s, 'SetRepeatMode', { type: 'general', name: 'SetRepeatMode' })) {
                    ok = await this.run(id, 'SetRepeatMode', () => api.setRepeatMode(s.Id, mode), undefined);
                }
                await this.afterValueCommand(id, ok, mode ? REPEAT_MODES.indexOf(mode) : null);
                return;
            }
            case 'media.shuffle': {
                const on = state.val === true || state.val === 'true' || state.val === 1;
                let ok = false;
                if (this.allowed(device, s, 'SetShuffleQueue', { type: 'general', name: 'SetShuffleQueue' })) {
                    ok = await this.run(
                        id,
                        'SetShuffleQueue',
                        () => api.generalCommand(s.Id, 'SetShuffleQueue', { ShuffleMode: on ? 'Shuffle' : 'Sorted' }),
                        undefined,
                    );
                }
                await this.afterValueCommand(id, ok, on);
                return;
            }
            case 'command.playTitle':
            case 'command.playPlaylist':
            case 'command.playAlbum':
            case 'command.playArtist':
            case 'command.playShuffled': {
                const term = typeof state.val === 'string' ? state.val.trim() : '';
                const shuffle = key === 'command.playShuffled';
                const command = shuffle ? 'PlayShuffle' : 'PlayNow';
                if (!term) {
                    if (!isBlank(state.val)) {
                        this.log.warn(
                            `${this.deviceName(device, s)}: cannot play ${String(state.val)}, please write the name or id as text`,
                        );
                    }
                } else if (this.allowed(device, s, command, { type: 'playstate' })) {
                    await this.run(
                        id,
                        command,
                        async () => {
                            const userId = sessionUserId(s);
                            const item = await this.resolveItem(key, term, userId);
                            if (!item) {
                                throw new Error(`nothing found for "${term}"`);
                            }
                            const steps = playSteps(await this.entriesOf(item, userId), shuffle);
                            if (steps.length === 0) {
                                throw new Error(`"${itemLabel(item)}" has no entries`);
                            }
                            this.log.info(
                                `${this.deviceName(device, s)}: playing "${itemLabel(item)}"${shuffle ? ' in random order' : ''}`,
                            );
                            this.pauseHolds.delete(device);
                            for (const step of steps) {
                                await api.play(s.Id, step.ids, step.command);
                            }
                        },
                        undefined,
                    );
                }
                // Every text command is acknowledged, also a rejected one – otherwise it would stay open for good
                await this.setState(id, state.val, true);
                return;
            }
            case 'command.message': {
                const msg = parseMessage(state.val);
                if (!msg) {
                    if (!isBlank(state.val)) {
                        this.log.warn(`${this.deviceName(device, s)}: message not sent – it contains no text`);
                    }
                } else if (this.allowed(device, s, 'DisplayMessage', { type: 'general', name: 'DisplayMessage' })) {
                    await this.run(
                        id,
                        'DisplayMessage',
                        () => api.sendMessage(s.Id, msg.text, msg.header, msg.timeoutMs),
                        undefined,
                    );
                }
                await this.setState(id, state.val, true);
                return;
            }
            case 'command.generalCommand': {
                const cmd = parseGeneralCommand(state.val);
                if (!cmd) {
                    this.log.warn(`${this.deviceName(device, s)}: invalid command "${String(state.val)}"`);
                } else if (this.allowed(device, s, cmd.name, { type: 'general', name: cmd.name })) {
                    await this.run(id, cmd.name, () => api.generalCommand(s.Id, cmd.name, cmd.args), undefined);
                }
                await this.setState(id, state.val, true);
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
    private allowed(device: string, s: SessionInfo | undefined, label: string, kind: CommandKind): s is SessionInfo {
        const reason = checkCommand(s, kind);
        if (reason) {
            this.log.warn(`${this.deviceName(device, s)}: ${label} not sent – ${reason}`);
            return false;
        }
        return true;
    }

    /**
     * Sends a command; on success the state is acknowledged with `ackValue` (undefined = done by the caller).
     *
     * @param id - state id relative to the namespace
     * @param label - command name for the log
     * @param fn - request
     * @param ackValue - value to acknowledge
     */
    private async run(
        id: string,
        label: string,
        fn: () => Promise<void>,
        ackValue: ioBroker.StateValue | undefined,
    ): Promise<boolean> {
        try {
            await fn();
        } catch (e) {
            if (e instanceof JellyfinHttpError && e.status === 404) {
                this.log.warn(`${label}: the device is no longer connected to the server`);
                await this.reloadSessions();
            } else if (e instanceof JellyfinHttpError && e.status === 400) {
                this.log.warn(`${label}: rejected by the server (unknown command or invalid value)`);
            } else {
                this.log.warn(`${label} failed: ${(e as Error).message}`);
            }
            return false;
        }
        this.log.debug(`${label} sent (${id})`);
        if (ackValue !== undefined) {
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
    private async runAudio(
        id: string,
        s: SessionInfo,
        label: string,
        value: ioBroker.StateValue,
        fn: () => Promise<void>,
    ): Promise<boolean> {
        const reported = reportsAudio(s);
        if (!(await this.run(id, label, fn, reported ? undefined : value))) {
            return false;
        }
        if (reported) {
            await this.afterValueCommand(id, true, value);
        } else {
            this.valueCache.set(id, value);
            this.unconfirmed.delete(id);
        }
        return true;
    }

    /**
     * After a command on a value state: on success the next session report writes the real value (cache cleared),
     * otherwise the state jumps back to the last acknowledged value instead of keeping the rejected one (ack=false).
     *
     * @param id - state id relative to the namespace
     * @param ok - command was sent successfully
     * @param value - commanded value (only used if the command was sent)
     */
    private async afterValueCommand(id: string, ok: boolean, value: ioBroker.StateValue = null): Promise<void> {
        if (ok) {
            this.valueCache.delete(id);
            this.unconfirmed.set(id, value);
            // the device was disconnected while the command was sent, no report will follow
            if (!this.sessions.has(id.split('.')[0])) {
                await this.writeValue(id, value);
            }
            return;
        }
        // stored value: nothing was reported or sent since the adapter start (app closed, TV app without volume)
        const last = this.valueCache.has(id)
            ? this.valueCache.get(id)
            : (this.unconfirmed.get(id) ?? this.storedValues.get(id));
        await this.setState(id, last === undefined ? null : last, true);
    }

    /**
     * Acknowledges the sent commands of a device that its report did not confirm: the app does not report this value
     * (any more) or is gone. The server accepted the command, so the commanded value is kept.
     *
     * @param device - device object id
     */
    private async confirmCommands(device: string): Promise<void> {
        for (const [id, value] of this.unconfirmed) {
            if (id.startsWith(`${device}.`)) {
                await this.writeValue(id, value);
            }
        }
    }

    /**
     * Acknowledges values that were written while the adapter was not running. They are not sent afterwards (a message
     * from last night is outdated), but must not stay open as unanswered commands.
     * The stored values are kept for commands that are rejected before anything was reported.
     *
     * @param device - device object id
     */
    private async confirmMissedCommands(device: string): Promise<void> {
        const states = await this.getStatesAsync(`${device}.*`);
        for (const def of DEVICE_STATES) {
            const id = `${device}.${def.id}`;
            const state = states[`${this.namespace}.${id}`];
            if (def.read && def.write && state) {
                this.storedValues.set(id, state.val);
                if (!state.ack) {
                    await this.setState(id, state.val, true);
                }
            }
        }
    }

    /**
     * Finds the item for a play command: item id, a known playlist or a search on the server.
     *
     * @param key - command state (relative to the device)
     * @param term - name or id written to the state
     * @param userId - user of the session (library permissions of this user apply)
     */
    private async resolveItem(key: string, term: string, userId?: string): Promise<ItemInfo | undefined> {
        if (/^[0-9a-f]{32}$/i.test(term)) {
            return { Id: term, Name: term };
        }
        if (key === 'command.playPlaylist' || key === 'command.playShuffled') {
            const playlist = findPlaylist(this.playlists, term);
            if (playlist) {
                return { Id: playlist.id, Name: playlist.name, Type: 'Playlist' };
            }
        }
        return this.api?.findItem(term, userId, PLAY_TYPES[key]);
    }

    /**
     * Entries of a play command in playing order (see JellyfinApi.entryIds).
     *
     * @param item - item found for the command
     * @param userId - user of the session (undefined for DLNA devices)
     */
    private async entriesOf(item: ItemInfo, userId: string | undefined): Promise<string[]> {
        const api = this.api;
        if (!api) {
            return [];
        }
        // a playlist can only be read as a user who can see it - the session of a DLNA device has no user
        const owner = item.Type === 'Playlist' ? this.playlists.find(p => p.id === item.Id)?.userId : undefined;
        try {
            return await api.entryIds(item, owner ?? userId);
        } catch (e) {
            if (e instanceof JellyfinHttpError && [400, 403, 404].includes(e.status)) {
                // Fall back to the server's own expansion (order may be by name) instead of not playing
                this.log.debug(
                    `Reading the entries of "${itemLabel(item)}" failed (${e.status}), the server expands it`,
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
    private async updatePauseHold(device: string, s: SessionInfo, cmd: PlaystateCommand): Promise<void> {
        const prev = this.pauseHolds.get(device);
        const p = this.progress.get(device);
        const ticks = Math.round((p ? elapsedAt(p, Date.now()) : 0) * TICKS_PER_SECOND);
        const next = holdAfterCommand(cmd, s, prev, ticks);
        if (next === prev) {
            return;
        }
        if (next) {
            this.pauseHolds.set(device, next);
        } else {
            this.pauseHolds.delete(device);
        }
        // show the change at once instead of waiting for the next report
        await this.reloadSessions();
    }

    /**
     * Readable device name for log messages.
     *
     * @param device - device object id
     * @param s - session
     */
    private deviceName(device: string, s: SessionInfo | undefined): string {
        return s?.DeviceName || this.preparedDevices.get(device) || device;
    }

    // ---------------------------------------------------------------- sendTo

    /**
     * `sendTo('jellyfin.0', 'message', { text, header?, timeoutMs?, device? })`
     * – shows a message on one device (object id or name) or on all devices that support messages.
     *
     * @param obj - message
     */
    private async onMessage(obj: ioBroker.Message): Promise<void> {
        if (!obj?.command) {
            return;
        }
        if (obj.command !== 'message') {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, { error: `Unknown command ${obj.command}` }, obj.callback);
            }
            return;
        }
        const payload = (typeof obj.message === 'string' ? { text: obj.message } : obj.message) as Partial<
            MessagePayload & { device: string }
        >;
        const msg = parseMessage(payload);
        let sent = 0;
        const errors: string[] = [];
        if (!msg || !this.api) {
            errors.push(!msg ? 'text is missing' : 'adapter is not connected');
        } else {
            const filter = typeof payload?.device === 'string' ? payload.device.trim().toLowerCase() : '';
            for (const [id, s] of this.sessions) {
                const match =
                    !filter ||
                    id.toLowerCase() === filter ||
                    (s.DeviceName ?? '').toLowerCase().includes(filter) ||
                    (this.preparedDevices.get(id) ?? '').toLowerCase().includes(filter);
                if (!match || checkCommand(s, { type: 'general', name: 'DisplayMessage' })) {
                    continue;
                }
                try {
                    await this.api.sendMessage(s.Id, msg.text, msg.header, msg.timeoutMs);
                    sent++;
                } catch (e) {
                    errors.push(`${this.deviceName(id, s)}: ${(e as Error).message}`);
                }
            }
            if (!sent && !errors.length) {
                errors.push('no connected device accepts messages');
            }
        }
        if (errors.length) {
            this.log.warn(`sendTo message: ${errors.join('; ')}`);
        }
        if (obj.callback) {
            this.sendTo(obj.from, obj.command, { sent, errors }, obj.callback);
        }
    }

    // ---------------------------------------------------------------- unload

    private onUnload(callback: () => void): void {
        try {
            this.stopping = true;
            this.clearConnectTimer();
            this.stopKeepAlive();
            if (this.reconnectTimer) {
                this.clearTimeout(this.reconnectTimer);
            }
            if (this.deletedTimer) {
                this.clearTimeout(this.deletedTimer);
            }
            if (this.serverInfoTimer) {
                this.clearInterval(this.serverInfoTimer);
            }
            if (this.progressTimer) {
                this.clearInterval(this.progressTimer);
            }
            if (this.socket) {
                this.sendSocket({ MessageType: 'SessionsStop' });
                this.socket.close();
                this.socket = null;
            }
            void this.setState('info.connection', false, true);
        } finally {
            callback();
        }
    }
}

/**
 * Limits a number to a range.
 *
 * @param v - value
 * @param min - minimum
 * @param max - maximum
 */
function clamp(v: number, min: number, max: number): number {
    return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : min;
}

/**
 * Readable name of a search result for the log, e.g. `Series S01E02 – Title` or `Title (2004)`.
 *
 * @param i - item
 */
function itemLabel(i: ItemInfo): string {
    if (i.Type === 'Episode' && i.SeriesName) {
        const se = `S${String(i.ParentIndexNumber ?? 0).padStart(2, '0')}E${String(i.IndexNumber ?? 0).padStart(2, '0')}`;
        return `${i.SeriesName} ${se} – ${i.Name ?? ''}`;
    }
    return i.ProductionYear ? `${i.Name ?? i.Id} (${i.ProductionYear})` : (i.Name ?? i.Id);
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Jellyfin(options);
} else {
    // otherwise start the instance directly
    (() => new Jellyfin())();
}
