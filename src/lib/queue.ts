import { MAX_IDS_PER_REQUEST, type PlayCommand } from './api';

/** One request of a play command. */
export interface PlayStep {
    /** play command of this request */
    command: PlayCommand;
    /** item ids of this request */
    ids: string[];
}

/**
 * Shuffles a copy of a list (Fisher-Yates).
 *
 * @param list - entries
 * @param random - random source in [0, 1), replaceable for tests
 */
export function shuffled<T>(list: readonly T[], random: () => number = Math.random): T[] {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}

// @KI_HINWEIS: the item ids are part of the URL and the server rejects request lines over 8 KB (414, tested with
//     Jellyfin 12.4: 200 ids ok, 250 ids rejected). Long lists are sent as `PlayNow` for the first part and `PlayLast`
//     for the rest. A short list is shuffled by the server (`PlayShuffle`, the client gets a mixed list and reports
//     PlaybackOrder "Default"); a long list is shuffled here because the server would only shuffle within each part.
/**
 * Splits a play command into requests.
 *
 * @param ids - entry ids in playing order
 * @param shuffle - play in random order
 * @param random - random source, replaceable for tests
 * @returns requests in sending order (empty if there is nothing to play)
 */
export function playSteps(ids: readonly string[], shuffle: boolean, random: () => number = Math.random): PlayStep[] {
    if (ids.length === 0) {
        return [];
    }
    if (ids.length <= MAX_IDS_PER_REQUEST) {
        return [{ command: shuffle ? 'PlayShuffle' : 'PlayNow', ids: [...ids] }];
    }
    const list = shuffle ? shuffled(ids, random) : [...ids];
    const steps: PlayStep[] = [];
    for (let i = 0; i < list.length; i += MAX_IDS_PER_REQUEST) {
        steps.push({ command: i === 0 ? 'PlayNow' : 'PlayLast', ids: list.slice(i, i + MAX_IDS_PER_REQUEST) });
    }
    return steps;
}
