import { describe, it } from 'mocha';
import assert from 'node:assert/strict';
import { normalizeBaseUrl } from './api';
import { isBlank, parseGeneralCommand, parseMessage, parseNumber } from './commands';
import { deviceObjectId } from './ids';
import { checkCommand, coverUrl, reportSummary, sessionValues } from './session';
import type { SessionInfo } from './types';

const opts = { baseUrl: 'http://jf:8096', coverHeight: 300 };

/** Session as reported by the Android TV app (Fire TV / SHIELD) while playing. */
const tv: SessionInfo = {
    Id: 's1',
    DeviceId: '3ef30646b735e17e0c8697a704ec9c0401d647d4',
    DeviceName: 'SHIELD',
    Client: 'Jellyfin Android TV',
    ApplicationVersion: '0.19.10',
    SupportsRemoteControl: true,
    SupportsMediaControl: true,
    SupportedCommands: ['DisplayMessage', 'SetVolume', 'Mute', 'Unmute', 'ToggleMute', 'VolumeUp', 'VolumeDown'],
    NowPlayingItem: {
        Id: 'm1',
        Name: 'Movie',
        Type: 'Movie',
        RunTimeTicks: 6000 * 10_000_000,
        ImageTags: { Primary: 'tag1' },
    },
    PlayState: { PositionTicks: 600 * 10_000_000, IsPaused: false, IsMuted: false, RepeatMode: 'RepeatNone' },
};

describe('deviceObjectId', () => {
    it('keeps short app ids', () => {
        assert.equal(deviceObjectId('b0ce7344f928a75f'), 'b0ce7344f928a75f');
        assert.equal(deviceObjectId(tv.DeviceId), tv.DeviceId);
    });
    it('hashes long web ids to 16 hex chars, stable', () => {
        const web =
            'TW96aWxsYS81LjAgKFdpbmRvd3MgTlQgMTAuMDsgV2luNjQ7IHg2NDsgcnY6MTU5LjApIEdlY2tvLzIwMTAwMTAxIEZpcmVmb3gvMTU5LjB8MTc5MzM5MjA3Nzg5MA11';
        const id = deviceObjectId(web);
        assert.match(id, /^[0-9a-f]{16}$/);
        assert.equal(deviceObjectId(web), id);
    });
    it('hashes ids with forbidden characters', () => {
        assert.match(deviceObjectId('b0ce7344f928a75f5b9b155f-fefa-43d5-8b55-0123456789ab'), /^[0-9a-f]{16}$/);
        assert.match(deviceObjectId('a.b'), /^[0-9a-f]{16}$/);
    });

    it('hashes ids with uppercase letters, so ids never differ only in case', () => {
        assert.match(deviceObjectId('AbC123'), /^[0-9a-f]{16}$/);
        assert.notEqual(deviceObjectId('AbC123'), deviceObjectId('abc123'));
    });
});

describe('normalizeBaseUrl', () => {
    it('adds http and strips trailing slashes', () => {
        assert.equal(normalizeBaseUrl('192.168.1.14:8097/'), 'http://192.168.1.14:8097');
        assert.equal(normalizeBaseUrl(' https://host/jellyfin/ '), 'https://host/jellyfin');
    });
    it('rejects empty and invalid values', () => {
        assert.equal(normalizeBaseUrl(''), null);
        assert.equal(normalizeBaseUrl('ftp://host'), null);
    });
});

describe('sessionValues', () => {
    it('maps a playing session', () => {
        const v = sessionValues(tv, opts);
        assert.equal(v['media.state'], 'play');
        assert.equal(v['media.duration'], 6000);
        assert.equal(v['media.elapsed'], 600);
        assert.equal(v['media.seek'], 10);
        assert.equal(v['info.remoteControl'], true);
        assert.equal(v['info.reachable'], true);
        assert.equal(v['info.unreachable'], false);
        assert.equal(v['media.cover'], 'http://jf:8096/Items/m1/Images/Primary?maxHeight=300&tag=tag1');
    });
    it('does not report volume/mute for clients without VolumeLevel (Android TV)', () => {
        const v = sessionValues(tv, opts);
        assert.ok(!('media.volume' in v));
        assert.ok(!('media.mute' in v));
        assert.ok(!('media.repeat' in v));
    });
    it('reports volume/mute when VolumeLevel is present', () => {
        const v = sessionValues(
            {
                ...tv,
                PlayState: { ...tv.PlayState, VolumeLevel: 40, IsMuted: true },
                SupportedCommands: ['SetRepeatMode'],
            },
            opts,
        );
        assert.equal(v['media.volume'], 40);
        assert.equal(v['media.mute'], true);
        assert.equal(v['media.repeat'], 0);
    });
    it('clears media values when nothing plays', () => {
        const v = sessionValues({ ...tv, NowPlayingItem: null }, opts);
        assert.equal(v['media.state'], 'stop');
        assert.equal(v['media.title'], '');
        assert.equal(v['media.elapsed'], 0);
    });
    it('uses the series poster for episodes', () => {
        const ep: SessionInfo = {
            ...tv,
            NowPlayingItem: {
                Id: 'e1',
                Type: 'Episode',
                SeriesId: 'ser',
                SeriesPrimaryImageTag: 'st',
                ParentIndexNumber: 2,
                IndexNumber: 5,
            },
        };
        assert.equal(coverUrl(ep, { ...opts, coverHeight: 0 }), 'http://jf:8096/Items/ser/Images/Primary?tag=st');
        const v = sessionValues(ep, opts);
        assert.equal(v['media.season'], '2');
        assert.equal(v['media.episode'], '5');
    });
});

describe('checkCommand', () => {
    it('allows playstate only with SupportsMediaControl', () => {
        assert.equal(checkCommand(tv, { type: 'playstate' }), null);
        assert.equal(typeof checkCommand({ ...tv, SupportsMediaControl: false }, { type: 'playstate' }), 'string');
    });
    it('allows general commands only if listed', () => {
        assert.equal(checkCommand(tv, { type: 'general', name: 'SetVolume' }), null);
        assert.equal(typeof checkCommand(tv, { type: 'general', name: 'SetRepeatMode' }), 'string');
    });
    it('blocks everything without remote control or session', () => {
        assert.equal(typeof checkCommand({ ...tv, SupportsRemoteControl: false }, { type: 'playstate' }), 'string');
        assert.equal(typeof checkCommand(undefined, { type: 'general', name: 'Mute' }), 'string');
    });
});

describe('parseMessage / parseGeneralCommand', () => {
    it('parses plain text and JSON', () => {
        assert.deepEqual(parseMessage(' Hallo '), { text: 'Hallo' });
        assert.deepEqual(parseMessage('{"text":"Klingel","header":"Haustür","timeoutMs":5000}'), {
            text: 'Klingel',
            header: 'Haustür',
            timeoutMs: 5000,
        });
        assert.equal(parseMessage(''), null);
        assert.deepEqual(parseMessage({ Text: 'x' }), { text: 'x', header: undefined, timeoutMs: undefined });
    });
    it('parses general commands', () => {
        assert.deepEqual(parseGeneralCommand('GoHome'), { name: 'GoHome' });
        assert.deepEqual(parseGeneralCommand('{"Name":"SetVolume","Arguments":{"Volume":50}}'), {
            name: 'SetVolume',
            args: { Volume: '50' },
        });
        assert.equal(parseGeneralCommand('Go Home'), null);
        assert.equal(parseGeneralCommand('{"Name":1}'), null);
    });
});

describe('parseNumber / isBlank', () => {
    it('reads numbers and numeric text', () => {
        assert.equal(parseNumber(30), 30);
        assert.equal(parseNumber('30'), 30);
        assert.equal(parseNumber(0), 0);
        assert.equal(parseNumber('0'), 0);
    });
    it('does not turn empty or invalid values into 0', () => {
        for (const val of [null, undefined, '', '  ', 'abc', '30 %', NaN]) {
            assert.ok(Number.isNaN(parseNumber(val)), `parseNumber(${JSON.stringify(val)})`);
        }
    });
    it('knows values that only clear a field', () => {
        assert.ok(isBlank('') && isBlank('  ') && isBlank(null));
        assert.ok(!isBlank('x') && !isBlank(0) && !isBlank(false));
    });
});

describe('reportSummary', () => {
    it('summarises a playing session', () => {
        assert.equal(
            reportSummary(tv),
            'playing, "Movie", position 600 s, volume -, muted false, remote control true, client "Jellyfin Android TV"',
        );
    });

    it('shows pause, volume and mute', () => {
        const s: SessionInfo = {
            ...tv,
            PlayState: { ...tv.PlayState, IsPaused: true, VolumeLevel: 40, IsMuted: true },
        };
        const summary = reportSummary(s);
        assert.ok(summary.includes('paused'));
        assert.ok(summary.includes('volume 40'));
        assert.ok(summary.includes('muted true'));
    });

    it('says idle when nothing plays', () => {
        assert.match(reportSummary({ ...tv, NowPlayingItem: undefined }), /^idle, volume -/);
    });
});

describe('shuffle', () => {
    it('reports shuffle only for clients that can change it', () => {
        const web: SessionInfo = {
            ...tv,
            SupportedCommands: ['SetShuffleQueue'],
            PlayState: { ...tv.PlayState, PlaybackOrder: 'Shuffle' },
        };
        assert.equal(sessionValues(web, opts)['media.shuffle'], true);
        assert.equal(
            sessionValues({ ...web, PlayState: { ...web.PlayState, PlaybackOrder: 'Default' } }, opts)['media.shuffle'],
            false,
        );
        assert.ok(!('media.shuffle' in sessionValues({ ...web, SupportedCommands: [] }, opts)));
    });
});
