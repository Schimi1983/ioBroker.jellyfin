const path = require('path');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { tests } = require('@iobroker/testing');
const { MockJellyfin, API_KEY, TICKS } = require('./lib/mockJellyfin');

/** Object id the adapter uses for the iPad of the mock (app + player merged). */
const IPAD = crypto.createHash('sha1').update('Jellyfin iPadOS|test-ipad|user1').digest('hex').slice(0, 16);
const NS = 'jellyfin.0';

// Generous timeouts – the Windows runners of GitHub Actions are much slower than a local PC.
/** Polls until fn returns a truthy value (or throws after timeout). */
async function waitFor(fn, timeout = 30000, what = 'condition') {
    const end = Date.now() + timeout;
    for (;;) {
        const res = await fn();
        if (res) {
            return res;
        }
        if (Date.now() > end) {
            throw new Error(`Timeout waiting for ${what}`);
        }
        await new Promise(r => setTimeout(r, 250));
    }
}

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('Against a mocked Jellyfin 12 server', getHarness => {
            let harness;
            let mock;

            before(async function () {
                this.timeout(120000);
                mock = new MockJellyfin();
                const port = await mock.start();
                harness = getHarness();
                await harness.changeAdapterConfig('jellyfin', {
                    native: { url: `http://127.0.0.1:${port}`, apiKey: API_KEY, updateInterval: 2 },
                });
                await harness.startAdapterAndWait();
            });

            after(async () => {
                await mock?.stop();
            });

            const state = id => harness.states.getStateAsync(`${NS}.${id}`);

            it('connects and reads the server info', async function () {
                this.timeout(60000);
                await waitFor(async () => (await state('info.connection'))?.val === true, 30000, 'info.connection');
                assert.equal((await state('server.version'))?.val, '12.4.0');
                assert.equal((await state('server.updateAvailable'))?.val, true);
                assert.ok(mock.find('WS', 'SessionsStart').length > 0);
            });

            it('merges app and player of the iPad into one device and ignores its own session', async function () {
                this.timeout(60000);
                // playingDevices is written last – then all states of the device are there
                await waitFor(async () => (await state('server.playingDevices'))?.val === 1, 30000, 'playingDevices');
                assert.equal((await state(`${IPAD}.media.title`))?.val, 'Test Movie');
                assert.equal((await state(`${IPAD}.info.remoteControl`))?.val, true);
                assert.equal((await state(`${IPAD}.media.state`))?.val, 'play');
                assert.equal((await state(`${IPAD}.media.elapsed`))?.val, 600);
                assert.ok((await state(`${IPAD}.media.cover`))?.val.includes('/Items/item-movie/Images/Primary'));
                assert.equal((await state('server.activeDevices'))?.val, 1);
                assert.ok(!await harness.objects.getObjectAsync(`${NS}.ioBroker-jellyfin.0`));
                const obj = await harness.objects.getObjectAsync(`${NS}.${IPAD}.media.state`);
                assert.equal(obj.common.role, 'media.state');
            });

            it('sends playback commands to the controllable session', async function () {
                this.timeout(60000);
                await harness.states.setStateAsync(`${NS}.${IPAD}.command.pause`, { val: true, ack: false });
                await waitFor(() => mock.find('POST', '/Sessions/sess-ipad-app/Playing/Pause').length, 30000, 'Pause');
                await waitFor(async () => (await state(`${IPAD}.command.pause`))?.ack === true, 30000, 'ack');
            });

            it('jumps to a position using the duration of the playing session', async function () {
                this.timeout(60000);
                await harness.states.setStateAsync(`${NS}.${IPAD}.media.seek`, { val: 50, ack: false });
                const req = await waitFor(() => mock.find('POST', '/Sessions/sess-ipad-app/Playing/Seek')[0], 30000, 'Seek');
                assert.equal(Number(req.query.seekPositionTicks), 3000 * TICKS);
            });

            it('rejects an unsupported command and resets the value', async function () {
                this.timeout(60000);
                await harness.states.setStateAsync(`${NS}.${IPAD}.media.repeat`, { val: 2, ack: false });
                await waitFor(async () => (await state(`${IPAD}.media.repeat`))?.ack === true, 30000, 'reset');
                assert.notEqual((await state(`${IPAD}.media.repeat`))?.val, 2);
                assert.equal(mock.find('POST', '/Sessions/sess-ipad-app/Command').length, 0);
            });

            it('starts playback by title', async function () {
                this.timeout(60000);
                await harness.states.setStateAsync(`${NS}.${IPAD}.command.playTitle`, { val: 'Test Family', ack: false });
                const req = await waitFor(() => mock.find('POST', '/Sessions/sess-ipad-app/Playing')[0], 30000, 'PlayNow');
                assert.equal(req.query.playCommand, 'PlayNow');
                assert.equal(req.query.itemIds, 'series-1');
            });

            it('plays the songs of an album in album order', async function () {
                this.timeout(60000);
                await harness.states.setStateAsync(`${NS}.${IPAD}.command.playAlbum`, { val: 'Greatest Hits', ack: false });
                const req = await waitFor(
                    () => mock.find('POST', '/Sessions/sess-ipad-app/Playing').find(r => r.query.itemIds !== 'series-1'),
                    30000,
                    'PlayNow album',
                );
                assert.equal(req.query.playCommand, 'PlayNow');
                assert.equal(req.query.itemIds, 'track-1,track-2');
            });

            it('shows a message', async function () {
                this.timeout(60000);
                await harness.states.setStateAsync(`${NS}.${IPAD}.command.message`, {
                    val: '{"text":"Doorbell","timeoutMs":5000}',
                    ack: false,
                });
                const req = await waitFor(() => mock.find('POST', '/Sessions/sess-ipad-app/Message')[0], 30000, 'Message');
                assert.partialDeepStrictEqual(req.body, { Text: 'Doorbell', TimeoutMs: 5000 });
            });

            it('marks the device as not connected when its sessions disappear', async function () {
                this.timeout(60000);
                mock.sessions = [];
                mock.pushSessions();
                await waitFor(async () => (await state(`${IPAD}.info.reachable`))?.val === false, 30000, 'offline');
                assert.equal((await state(`${IPAD}.info.unreachable`))?.val, true);
                assert.equal((await state(`${IPAD}.media.state`))?.val, 'stop');
            });
        });
    },
});
