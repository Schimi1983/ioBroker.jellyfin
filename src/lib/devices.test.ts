import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { displayName, groupKey, groupSessions, isStale, STALE_SESSION_MS } from './devices';
import type { SessionInfo } from './types';

const now = Date.parse('2026-10-31T15:00:00Z');
const recent = new Date(now - 60_000).toISOString();
const old = new Date(now - STALE_SESSION_MS - 60_000).toISOString();

/** iPad: app session (remote) + player session (playing), unrelated DeviceIds. */
const ipadApp: SessionInfo = {
    Id: 'app',
    DeviceId: 'e4815207-9d78-4002-99bf-129b02e75b92',
    DeviceName: 'Szymon-iPad Pro',
    Client: 'Jellyfin iPadOS',
    UserId: 'u1',
    SupportsRemoteControl: true,
    SupportsMediaControl: true,
    SupportedCommands: ['DisplayMessage', 'Mute'],
    LastActivityDate: recent,
    NowPlayingItem: null,
};
const ipadPlayer: SessionInfo = {
    Id: 'player',
    DeviceId: 'c2f89261-f80a-475e-af19-aea4d15c7cd4',
    DeviceName: 'Szymon-iPad Pro',
    Client: 'Jellyfin iPadOS',
    UserId: 'u1',
    SupportsRemoteControl: false,
    LastActivityDate: recent,
    NowPlayingItem: { Id: 'm1', Name: 'Movie', RunTimeTicks: 1000 },
    PlayState: { PositionTicks: 500, IsPaused: false, VolumeLevel: 100 },
};

describe('device grouping', () => {
    it('normalizes URL-encoded names', () => {
        assert.equal(displayName({ ...ipadApp, DeviceName: 'Szymon-Pixel+10a' }), 'Szymon-Pixel 10a');
    });
    it('does not group web browsers', () => {
        assert.equal(groupKey({ ...ipadApp, Client: 'Jellyfin Web', DeviceName: 'Firefox' }), null);
    });
    it('merges app and player session into one device', () => {
        const devices = [...groupSessions([ipadApp, ipadPlayer], now).values()];
        assert.equal(devices.length, 1);
        const d = devices[0];
        assert.equal(d.members.length, 2);
        assert.equal(d.view.Id, 'app'); // commands go to the controllable session
        assert.equal(d.view.SupportsRemoteControl, true);
        assert.equal(d.view.NowPlayingItem?.Name, 'Movie'); // media from the player
        assert.equal(d.view.PlayState?.PositionTicks, 500);
        assert.match(d.id, /^[0-9a-f]{16}$/);
    });
    it('keeps the same object id whichever session exists', () => {
        const a = [...groupSessions([ipadApp], now).keys()][0];
        const b = [...groupSessions([ipadPlayer], now).keys()][0];
        assert.equal(a, b);
    });
    it('treats "+" and " " in the name as the same device', () => {
        const a = [...groupSessions([{ ...ipadApp, DeviceName: 'Szymon-Pixel+10a' }], now).keys()][0];
        const b = [...groupSessions([{ ...ipadApp, DeviceName: 'Szymon-Pixel 10a' }], now).keys()][0];
        assert.equal(a, b);
    });
    it('keeps two browsers apart', () => {
        const ff1 = { ...ipadApp, Client: 'Jellyfin Web', DeviceName: 'Firefox', DeviceId: 'a1' };
        const ff2 = { ...ff1, Id: 'x', DeviceId: 'a2' };
        assert.equal(groupSessions([ff1, ff2], now).size, 2);
    });
    it('drops old sessions that neither play nor accept commands', () => {
        const stale = { ...ipadPlayer, NowPlayingItem: null, LastActivityDate: old };
        assert.equal(isStale(stale, now), true);
        assert.equal(isStale({ ...stale, SupportsRemoteControl: true }, now), false);
        assert.equal(groupSessions([stale], now).size, 0);
    });
});
