import { describe, it } from 'mocha';
import assert from 'node:assert/strict';
import { MAX_IDS_PER_REQUEST } from './api';
import { playSteps, shuffled } from './queue';

const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `id${i}`);

describe('queue', () => {
    it('sends a short list in one request and keeps the order', () => {
        assert.deepEqual(playSteps(['c', 'a', 'b'], false), [{ command: 'PlayNow', ids: ['c', 'a', 'b'] }]);
    });

    it('lets the server shuffle a short list', () => {
        assert.deepEqual(playSteps(['a', 'b'], true), [{ command: 'PlayShuffle', ids: ['a', 'b'] }]);
    });

    it('returns nothing for an empty list', () => {
        assert.deepEqual(playSteps([], false), []);
    });

    it('splits a long list into PlayNow and PlayLast', () => {
        const steps = playSteps(ids(MAX_IDS_PER_REQUEST * 2 + 1), false);
        assert.deepEqual(
            steps.map(s => s.command),
            ['PlayNow', 'PlayLast', 'PlayLast'],
        );
        assert.deepEqual(
            steps.flatMap(s => s.ids),
            ids(MAX_IDS_PER_REQUEST * 2 + 1),
        );
    });

    it('shuffles a long list itself, keeping every entry once', () => {
        const all = ids(MAX_IDS_PER_REQUEST + 5);
        const steps = playSteps(all, true, () => 0);
        assert.equal(steps[0].command, 'PlayNow');
        const sent = steps.flatMap(s => s.ids);
        assert.notDeepEqual(sent, all);
        assert.deepEqual([...sent].sort(), [...all].sort());
    });

    it('shuffled does not change the input', () => {
        const list = ['a', 'b', 'c'];
        shuffled(list, () => 0);
        assert.deepEqual(list, ['a', 'b', 'c']);
    });
});
