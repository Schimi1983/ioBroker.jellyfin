import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { TRANSLATED_NAMES, tr } from './names';
import { DEVICE_CHANNELS, DEVICE_STATES, SERVER_STATES } from './objects';

describe('object names', () => {
    it('has a translation for every state and channel name', () => {
        const names = [
            ...DEVICE_STATES.map(d => d.name),
            ...SERVER_STATES.map(d => d.name),
            ...Object.values(DEVICE_CHANNELS),
            'Jellyfin server',
        ];
        const missing = names.filter(n => !TRANSLATED_NAMES.has(n));
        assert.deepEqual(missing, []);
    });

    it('returns all 11 languages', () => {
        const name = tr('Title') as Record<string, string>;
        assert.equal(Object.keys(name).length, 11);
        assert.equal(name.de, 'Titel');
    });
});
