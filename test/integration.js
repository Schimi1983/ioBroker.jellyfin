const path = require('path');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { tests } = require('@iobroker/testing');
const { MockJellyfin, API_KEY, TICKS } = require('./lib/mockJellyfin');
const { DEVICE_CHANNELS, DEVICE_STATES } = require('../build/lib/objects');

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

            it('acknowledges text commands that cannot be carried out', async function () {
                this.timeout(60000);
                for (const [id, val] of [
                    ['command.playTitle', 'Does not exist'],
                    ['command.message', ''],
                    ['command.generalCommand', 'Go Home'],
                    ['command.generalCommand', 'GoHome'],
                ]) {
                    await harness.states.setStateAsync(`${NS}.${IPAD}.${id}`, { val, ack: false });
                    await waitFor(async () => (await state(`${IPAD}.${id}`))?.ack === true, 30000, `ack of ${id}`);
                    assert.equal((await state(`${IPAD}.${id}`))?.val, val);
                }
            });

            it('rejects an invalid volume instead of setting it to 0', async function () {
                this.timeout(60000);
                for (const val of ['abc', '', null]) {
                    await harness.states.setStateAsync(`${NS}.${IPAD}.media.volume`, { val, ack: false });
                    await waitFor(async () => (await state(`${IPAD}.media.volume`))?.ack === true, 30000, 'reset');
                    assert.equal((await state(`${IPAD}.media.volume`))?.val, 100);
                }
                assert.equal(mock.find('POST', '/Sessions/sess-ipad-app/Command').length, 0);
            });

            it('answers unknown sendTo commands', async function () {
                this.timeout(60000);
                const answer = await new Promise(resolve => harness.sendTo(NS, 'doesNotExist', {}, resolve));
                assert.match(answer.error, /doesNotExist/);
            });

            it('creates deleted objects of a connected device again', async function () {
                this.timeout(60000);
                const children = [...Object.keys(DEVICE_CHANNELS), ...DEVICE_STATES.map(def => def.id)];
                const ids = [`${NS}.${IPAD}`, ...children.map(id => `${NS}.${IPAD}.${id}`)];
                for (const id of ids) {
                    await harness.objects.delObjectAsync(id);
                }
                // stands for the value that is lost with the object
                await harness.states.setStateAsync(`${NS}.${IPAD}.media.volume`, { val: 0, ack: true });
                await waitFor(
                    async () => {
                        mock.pushSessions();
                        for (const id of ids) {
                            if (!(await harness.objects.getObjectAsync(id))?.type) {
                                return false;
                            }
                        }
                        return (await state(`${IPAD}.media.volume`))?.val === 100;
                    },
                    30000,
                    'objects and values after the deletion',
                );
            });

            it('acknowledges a sent volume although the app disappears before it reports it', async function () {
                this.timeout(60000);
                await harness.states.setStateAsync(`${NS}.${IPAD}.media.volume`, { val: 30, ack: false });
                await waitFor(() => mock.find('POST', '/Sessions/sess-ipad-app/Command').length, 30000, 'SetVolume');
                mock.sessions = [];
                mock.pushSessions();
                await waitFor(async () => (await state(`${IPAD}.media.volume`))?.ack === true, 30000, 'ack');
                assert.equal((await state(`${IPAD}.media.volume`))?.val, 30);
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

        suite('Server not reachable at adapter start', getHarness => {
            let harness;

            before(async function () {
                this.timeout(120000);
                // the port of a server that was just stopped - nobody listens there
                const mock = new MockJellyfin();
                const port = await mock.start();
                await mock.stop();
                harness = getHarness();
                await harness.changeAdapterConfig('jellyfin', {
                    native: { url: `http://127.0.0.1:${port}`, apiKey: API_KEY, updateInterval: 2 },
                });
                // values as left behind by the last run
                await harness.objects.setObjectAsync(`${NS}.${IPAD}`, {
                    type: 'device',
                    common: { name: 'Test-iPad' },
                    native: {},
                });
                for (const [id, val, ack] of [
                    [`${IPAD}.info.reachable`, true, true],
                    [`${IPAD}.media.state`, 'play', true],
                    [`${IPAD}.media.volume`, 40, true],
                    [`${IPAD}.command.playTitle`, 'Test Family', false],
                    ['server.activeDevices', 1, true],
                    ['server.playingDevices', 1, true],
                ]) {
                    await harness.states.setStateAsync(`${NS}.${id}`, { val, ack });
                }
                await harness.startAdapterAndWait();
            });

            const state = id => harness.states.getStateAsync(`${NS}.${id}`);

            it('shows the devices as not connected', async function () {
                this.timeout(60000);
                await waitFor(async () => (await state('server.playingDevices'))?.val === 0, 30000, 'playingDevices');
                assert.equal((await state('server.activeDevices'))?.val, 0);
                assert.equal((await state(`${IPAD}.info.reachable`))?.val, false);
                assert.equal((await state(`${IPAD}.media.state`))?.val, 'stop');
                assert.equal((await state('info.connection'))?.val, false);
            });

            it('acknowledges a command that was written while the adapter was stopped', async function () {
                this.timeout(60000);
                await waitFor(async () => (await state(`${IPAD}.command.playTitle`))?.ack === true, 30000, 'ack');
                assert.equal((await state(`${IPAD}.command.playTitle`))?.val, 'Test Family');
            });

            it('returns to the value from before the start if a command is rejected', async function () {
                this.timeout(60000);
                await harness.states.setStateAsync(`${NS}.${IPAD}.media.volume`, { val: 30, ack: false });
                await waitFor(async () => (await state(`${IPAD}.media.volume`))?.ack === true, 30000, 'reset');
                assert.equal((await state(`${IPAD}.media.volume`))?.val, 40);
            });
        });
    },
});
