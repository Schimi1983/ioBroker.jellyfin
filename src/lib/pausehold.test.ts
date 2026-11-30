import { describe, it } from 'mocha';
import { expect } from 'chai';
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
        expect(holdAfterCommand('Pause', dlna(), undefined, 600_000_000)).to.deep.equal({
            itemId: 'song1',
            positionTicks: 600_000_000,
            state: 'pause',
        });
    });

    it('ignores other clients', () => {
        const web = { ...dlna(), Client: 'Jellyfin Web' } as SessionInfo;
        expect(holdAfterCommand('Pause', web, undefined, 0)).to.equal(undefined);
        expect(resolvePlayPause(web, undefined)).to.equal('PlayPause');
    });

    it('turns PlayPause into Pause or Unpause for DLNA devices', () => {
        expect(resolvePlayPause(dlna(), undefined)).to.equal('Pause');
        expect(resolvePlayPause(dlna(), paused)).to.equal('Unpause');
        expect(resolvePlayPause(dlna(true), undefined)).to.equal('Unpause');
    });

    it('shows stop after Stop, until another item plays', () => {
        const hold = holdAfterCommand('Stop', dlna(), undefined, 5);
        expect(hold?.state).to.equal('stop');
        const view = applyPauseHold(dlna(), hold as PauseHold);
        expect(view?.NowPlayingItem).to.equal(undefined);
    });

    it('ends the hold on play and track change, keeps it on seek', () => {
        for (const cmd of ['Unpause', 'NextTrack', 'PreviousTrack'] as const) {
            expect(holdAfterCommand(cmd, dlna(), paused, 1)).to.equal(undefined);
        }
        expect(holdAfterCommand('Seek', dlna(), paused, 1)).to.equal(paused);
    });

    it('shows the session paused at the held position', () => {
        const view = applyPauseHold(dlna(), { itemId: 'song1', positionTicks: 5, state: 'pause' });
        expect(view?.PlayState).to.include({ IsPaused: true, PositionTicks: 5 });
    });

    it('drops the hold when another item plays or nothing plays', () => {
        const hold: PauseHold = { itemId: 'other', positionTicks: 5, state: 'pause' };
        expect(applyPauseHold(dlna(), hold)).to.equal(undefined);
        expect(applyPauseHold({ Id: 's1', Client: 'DLNA' } as SessionInfo, hold)).to.equal(undefined);
    });
});
