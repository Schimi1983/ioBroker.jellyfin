import { describe, it } from 'mocha';
import assert from 'node:assert/strict';
import { findPlaylist, mergePlaylists, playlistStates } from './playlists';

describe('playlists', () => {
    const anna = [
        { Id: 'p2', Name: 'Party', ChildCount: 40 },
        { Id: 'p1', Name: 'abends' },
    ];
    const ben = [
        { Id: 'p2', Name: 'Party', ChildCount: 40 },
        { Id: 'p3', Name: 'Party' },
    ];

    it('merges the lists of all users without duplicates, sorted by name', () => {
        const list = mergePlaylists([anna, ben]);
        assert.deepEqual(
            list.map(p => p.id),
            ['p1', 'p2', 'p3'],
        );
        assert.deepEqual(list[1], { id: 'p2', name: 'Party', count: 40 });
    });

    it('remembers a user who can see each playlist', () => {
        const list = mergePlaylists([anna, ben], ['u-anna', 'u-ben']);
        assert.deepEqual(
            list.map(p => p.userId),
            ['u-anna', 'u-anna', 'u-ben'],
        );
    });

    it('offers each name once for selection', () => {
        assert.deepEqual(playlistStates(mergePlaylists([anna, ben])), { abends: 'abends', Party: 'Party' });
    });

    it('finds a playlist by id or by name, ignoring case', () => {
        const list = mergePlaylists([anna, ben]);
        assert.equal(findPlaylist(list, 'p3')?.id, 'p3');
        assert.equal(findPlaylist(list, ' ABENDS ')?.id, 'p1');
        assert.equal(findPlaylist(list, 'unknown'), undefined);
        assert.equal(findPlaylist(list, ''), undefined);
    });
});
