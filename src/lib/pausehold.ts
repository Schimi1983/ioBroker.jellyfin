import type { PlaystateCommand, SessionInfo } from './types';

/** State shown by the adapter because a DLNA device does not report it. */
export interface PauseHold {
    /** id of the item that was paused or stopped */
    itemId: string;
    /** position shown when pausing (ticks) */
    positionTicks: number;
    /** shown state: paused, or stopped (nothing playing) */
    state: 'pause' | 'stop';
}

/**
 * True for sessions of DLNA renderers (Jellyfin DLNA plugin).
 *
 * @param s - session
 */
export function isDlna(s: SessionInfo | undefined): boolean {
    return s?.Client === 'DLNA';
}

// @KI_HINWEIS: the DLNA plugin of Jellyfin does not notice pause and stop on DLNA renderers (Sonos, Denon): the device
//     pauses or stops, Jellyfin keeps reporting "playing" and counts the position on (debug logs of a tester, 11/2026,
//     also visible in the Jellyfin apps). For DLNA clients the adapter therefore shows the state of its own successful
//     pause/stop command until playback is resumed or another item plays. Limitation: the server answers 204 even if
//     the device ignored the command, and a pause/resume on the device itself is not seen.
/**
 * New hold after a playback command.
 *
 * @param cmd - command that was sent successfully (PlayPause already resolved, see {@link resolvePlayPause})
 * @param s - session before the command
 * @param hold - current hold of the device
 * @param positionTicks - position shown right now (ticks)
 * @returns hold to keep, undefined = no hold
 */
export function holdAfterCommand(
    cmd: PlaystateCommand,
    s: SessionInfo,
    hold: PauseHold | undefined,
    positionTicks: number,
): PauseHold | undefined {
    const itemId = s.NowPlayingItem?.Id;
    if (!isDlna(s) || !itemId) {
        return undefined;
    }
    switch (cmd) {
        case 'Pause':
            return hold?.state === 'pause' ? hold : { itemId, positionTicks, state: 'pause' };
        case 'Stop':
            return { itemId, positionTicks: 0, state: 'stop' };
        case 'Seek':
        case 'FastForward':
        case 'Rewind':
            return hold;
        default:
            return undefined;
    }
}

// @KI_HINWEIS: Jellyfin translates PlayPause for DLNA devices with its own (wrong) idea of the state, so the device
//     often pauses again instead of resuming. For DLNA the adapter decides itself, from the state it shows.
/**
 * Command to send for the PlayPause button.
 *
 * @param s - session
 * @param hold - current hold of the device
 * @returns `Pause` or `Unpause` for DLNA devices, otherwise `PlayPause`
 */
export function resolvePlayPause(s: SessionInfo | undefined, hold: PauseHold | undefined): PlaystateCommand {
    if (!isDlna(s)) {
        return 'PlayPause';
    }
    return hold || s?.PlayState?.IsPaused === true ? 'Unpause' : 'Pause';
}

/**
 * Session as shown while a hold is active.
 *
 * @param s - session as reported by the server
 * @param hold - hold of the device
 * @returns `undefined` if the hold no longer applies (other item or nothing playing), otherwise the session to show
 */
export function applyPauseHold(s: SessionInfo, hold: PauseHold): SessionInfo | undefined {
    if (s.NowPlayingItem?.Id !== hold.itemId) {
        return undefined;
    }
    if (hold.state === 'stop') {
        return { ...s, NowPlayingItem: undefined, PlayState: { ...s.PlayState, IsPaused: false, PositionTicks: 0 } };
    }
    return { ...s, PlayState: { ...s.PlayState, IsPaused: true, PositionTicks: hold.positionTicks } };
}
