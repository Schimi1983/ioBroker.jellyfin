import { describe, it } from 'mocha';
import { expect } from 'chai';
import { applyPauseHold, holdAfterCommand } from './pausehold';
import type { SessionInfo } from './types';

const dlna = (paused = false): SessionInfo =>
    ({
        Id: 's1',
        Client: 'DLNA',
        NowPlayingItem: { Id: 'song1', Name: 'Song' },
        PlayState: { IsPaused: paused, PositionTicks: 610_000_000 },
    }) as SessionInfo;

describe('pausehold', () => {
    it('holds the pause of a DLNA device after Pause', () => {
        expect(holdAfterCommand('Pause', dlna(), undefined, 600_000_000)).to.deep.equal({
            itemId: 'song1',
            positionTicks: 600_000_000,
        });
    });

    it('ignores other clients', () => {
        const web = { ...dlna(), Client: 'Jellyfin Web' } as SessionInfo;
        expect(holdAfterCommand('Pause', web, undefined, 0)).to.equal(undefined);
    });

    it('PlayPause toggles the hold', () => {
        const hold = holdAfterCommand('PlayPause', dlna(), undefined, 1);
        expect(hold?.itemId).to.equal('song1');
        expect(holdAfterCommand('PlayPause', dlna(), hold, 1)).to.equal(undefined);
    });

    it('ends the hold on play, stop and track change, keeps it on seek', () => {
        const hold = { itemId: 'song1', positionTicks: 1 };
        for (const cmd of ['Unpause', 'Stop', 'NextTrack', 'PreviousTrack'] as const) {
            expect(holdAfterCommand(cmd, dlna(), hold, 1)).to.equal(undefined);
        }
        expect(holdAfterCommand('Seek', dlna(), hold, 1)).to.equal(hold);
    });

    it('shows the session paused at the held position', () => {
        const view = applyPauseHold(dlna(), { itemId: 'song1', positionTicks: 5 });
        expect(view?.PlayState).to.include({ IsPaused: true, PositionTicks: 5 });
    });

    it('drops the hold when another item plays or nothing plays', () => {
        const hold = { itemId: 'other', positionTicks: 5 };
        expect(applyPauseHold(dlna(), hold)).to.equal(undefined);
        expect(applyPauseHold({ Id: 's1', Client: 'DLNA' } as SessionInfo, hold)).to.equal(undefined);
    });
});
