import { describe, it } from 'mocha';
import { expect } from 'chai';
import { MAX_IDS_PER_REQUEST } from './api';
import { playSteps, shuffled } from './queue';

const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `id${i}`);

describe('queue', () => {
    it('sends a short list in one request and keeps the order', () => {
        expect(playSteps(['c', 'a', 'b'], false)).to.deep.equal([{ command: 'PlayNow', ids: ['c', 'a', 'b'] }]);
    });

    it('lets the server shuffle a short list', () => {
        expect(playSteps(['a', 'b'], true)).to.deep.equal([{ command: 'PlayShuffle', ids: ['a', 'b'] }]);
    });

    it('returns nothing for an empty list', () => {
        expect(playSteps([], false)).to.deep.equal([]);
    });

    it('splits a long list into PlayNow and PlayLast', () => {
        const steps = playSteps(ids(MAX_IDS_PER_REQUEST * 2 + 1), false);
        expect(steps.map(s => s.command)).to.deep.equal(['PlayNow', 'PlayLast', 'PlayLast']);
        expect(steps.flatMap(s => s.ids)).to.deep.equal(ids(MAX_IDS_PER_REQUEST * 2 + 1));
    });

    it('shuffles a long list itself, keeping every entry once', () => {
        const all = ids(MAX_IDS_PER_REQUEST + 5);
        const steps = playSteps(all, true, () => 0);
        expect(steps[0].command).to.equal('PlayNow');
        const sent = steps.flatMap(s => s.ids);
        expect(sent).to.not.deep.equal(all);
        expect([...sent].sort()).to.deep.equal([...all].sort());
    });

    it('shuffled does not change the input', () => {
        const list = ['a', 'b', 'c'];
        shuffled(list, () => 0);
        expect(list).to.deep.equal(['a', 'b', 'c']);
    });
});
