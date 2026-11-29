import type { PlaystateCommand, SessionInfo } from './types';

/** Pause shown by the adapter because the device does not report it. */
export interface PauseHold {
    /** id of the item that was paused */
    itemId: string;
    /** position shown when pausing (ticks) */
    positionTicks: number;
}

// @KI_HINWEIS: the DLNA plugin of Jellyfin does not notice a pause on DLNA renderers (Sonos, Denon): the device pauses,
//     Jellyfin keeps reporting "playing" and counts the position on (seen in debug logs of a tester, 11/2026, also in
//     the Jellyfin apps). For DLNA clients the adapter therefore shows the pause itself after a successful pause
//     command until playback is resumed, stopped or another item plays. Limitation: the server answers 204 even if
//     the device ignored the command, and a pause/resume on the device itself is not seen.
/**
 * New pause hold after a playback command.
 *
 * @param cmd - command that was sent successfully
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
    if (s.Client !== 'DLNA' || !itemId) {
        return undefined;
    }
    switch (cmd) {
        case 'Pause':
            return hold ?? { itemId, positionTicks };
        case 'PlayPause':
            return hold || s.PlayState?.IsPaused === true ? undefined : { itemId, positionTicks };
        case 'Seek':
        case 'FastForward':
        case 'Rewind':
            return hold;
        default:
            return undefined;
    }
}

/**
 * Session as shown while a pause hold is active: paused at the held position.
 *
 * @param s - session as reported by the server
 * @param hold - hold of the device
 * @returns `undefined` if the hold no longer applies (other item or nothing playing), otherwise the session to show
 */
export function applyPauseHold(s: SessionInfo, hold: PauseHold): SessionInfo | undefined {
    if (s.NowPlayingItem?.Id !== hold.itemId) {
        return undefined;
    }
    return { ...s, PlayState: { ...s.PlayState, IsPaused: true, PositionTicks: hold.positionTicks } };
}
