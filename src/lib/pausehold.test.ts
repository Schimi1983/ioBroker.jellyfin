import { describe, it } from 'mocha';
import assert from 'node:assert/strict';
import { applyPauseHold, holdAfterCommand, resolvePlayPause, type PauseHold } from './pausehold';
import type { SessionInfo } from './types';

const dlna = (paused = false): SessionInfo =>
    ({
        Id: 's1',
        Client: 'DLNA',
        NowPlayingItem: { Id: 'song1', Name: 'Song' },
        PlayState: { IsPaused: paused, PositionTicks: 610_000_000 },
    }) as SessionInfo;
const paused: PauseHold = { itemId: 'song1', positionTicks: 1, state: 'pause' };

describe('pausehold', () => {
    it('holds the pause of a DLNA device after Pause', () => {
        assert.deepEqual(holdAfterCommand('Pause', dlna(), undefined, 600_000_000), {
            itemId: 'song1',
            positionTicks: 600_000_000,
            state: 'pause',
        });
    });

    it('ignores other clients', () => {
        const web = { ...dlna(), Client: 'Jellyfin Web' } as SessionInfo;
        assert.equal(holdAfterCommand('Pause', web, undefined, 0), undefined);
        assert.equal(resolvePlayPause(web, undefined), 'PlayPause');
    });

    it('turns PlayPause into Pause or Unpause for DLNA devices', () => {
        assert.equal(resolvePlayPause(dlna(), undefined), 'Pause');
        assert.equal(resolvePlayPause(dlna(), paused), 'Unpause');
        assert.equal(resolvePlayPause(dlna(true), undefined), 'Unpause');
    });

    it('shows stop after Stop, until another item plays', () => {
        const hold = holdAfterCommand('Stop', dlna(), undefined, 5);
        assert.equal(hold?.state, 'stop');
        const view = applyPauseHold(dlna(), hold);
        assert.equal(view?.NowPlayingItem, undefined);
    });

    it('ends the hold on play and track change, keeps it on seek', () => {
        for (const cmd of ['Unpause', 'NextTrack', 'PreviousTrack'] as const) {
            assert.equal(holdAfterCommand(cmd, dlna(), paused, 1), undefined);
        }
        assert.equal(holdAfterCommand('Seek', dlna(), paused, 1), paused);
    });

    it('shows the session paused at the held position', () => {
        const view = applyPauseHold(dlna(), { itemId: 'song1', positionTicks: 5, state: 'pause' });
        assert.partialDeepStrictEqual(view?.PlayState, { IsPaused: true, PositionTicks: 5 });
    });

    it('drops the hold when another item plays or nothing plays', () => {
        const hold: PauseHold = { itemId: 'other', positionTicks: 5, state: 'pause' };
        assert.equal(applyPauseHold(dlna(), hold), undefined);
        assert.equal(applyPauseHold({ Id: 's1', Client: 'DLNA' } as SessionInfo, hold), undefined);
    });
});
