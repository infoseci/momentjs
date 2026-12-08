'use strict';

var assert = require('assert'),
    fs = require('fs'),
    os = require('os'),
    path = require('path'),
    vm = require('vm'),
    applyPatch = require('../../scripts/patch-karma-sauce-launcher'),
    packageRoot = path.dirname(
        require.resolve('karma-sauce-launcher/package.json')
    ),
    helperPath = path.join(packageRoot, 'dist', 'utils.js'),
    launcherPath = path.join(packageRoot, 'dist', 'launcher', 'launcher.js');

function FakeClock() {
    this.timers = new Map();
    this.nextId = 0;
    this.now = 0;
}

FakeClock.prototype.setTimeout = function (callback, delay) {
    var id = ++this.nextId;
    this.timers.set(id, { callback: callback, at: this.now + delay });
    return id;
};

FakeClock.prototype.clearTimeout = function (id) {
    this.timers.delete(id);
};

FakeClock.prototype.runNext = function () {
    var nextId, nextTimer;
    this.timers.forEach(function (timer, id) {
        if (!nextTimer || timer.at < nextTimer.at) {
            nextId = id;
            nextTimer = timer;
        }
    });
    assert.ok(nextTimer, 'Expected a pending fake timer');
    this.timers.delete(nextId);
    this.now = nextTimer.at;
    nextTimer.callback();
};

function loadModule(filename, clock, mocks) {
    var module = { exports: {} };
    vm.runInNewContext(
        fs.readFileSync(filename, 'utf8'),
        {
            module: module,
            exports: module.exports,
            require: function (name) {
                assert.ok(
                    mocks && Object.prototype.hasOwnProperty.call(mocks, name),
                    'Unexpected dependency: ' + name
                );
                return mocks[name];
            },
            setTimeout: clock.setTimeout.bind(clock),
            clearTimeout: clock.clearTimeout.bind(clock),
            process: { nextTick: process.nextTick.bind(process) },
        },
        { filename: filename }
    );
    return module.exports;
}

async function settle(promise, clock, timerLimit) {
    var outcome,
        timersRun = 0;
    promise.then(
        function (value) {
            outcome = { value: value };
        },
        function (error) {
            outcome = { error: error };
        }
    );
    while (!outcome) {
        // Flush promise continuations and nextTick without advancing real time.
        await new Promise(function (resolve) {
            setImmediate(resolve);
        });
        if (outcome) {
            break;
        }
        assert.ok(
            clock.timers.size,
            'Operation stalled without a pending timer'
        );
        assert.ok(
            timersRun < timerLimit,
            'Operation exceeded its ' + timerLimit + ' fake timer limit'
        );
        clock.runNext();
        timersRun++;
    }
    return outcome;
}

async function rejectsAfterRetries(filename, maxRetries) {
    var clock = new FakeClock(),
        failure = new Error('Log asset unavailable'),
        attempts = 0,
        waitUntil = loadModule(filename, clock).waitUntil,
        outcome = await settle(
            waitUntil({
                condition: function () {
                    attempts++;
                    return Promise.reject(failure);
                },
                maxRetries: maxRetries,
                interval: 10,
            }),
            clock,
            maxRetries
        );
    assert.strictEqual(outcome.error, failure);
    assert.strictEqual(attempts, maxRetries + 1);
    assert.strictEqual(
        clock.timers.size,
        0,
        'Retries must leave no pending timers'
    );
}

async function testRetriesStop() {
    await rejectsAfterRetries(helperPath, 0);
    await rejectsAfterRetries(helperPath, 2);
}

async function testTransientFailure() {
    var clock = new FakeClock(),
        attempts = 0,
        expected = { log: 'available' },
        waitUntil = loadModule(helperPath, clock).waitUntil,
        outcome = await settle(
            waitUntil({
                condition: function () {
                    attempts++;
                    return attempts < 3
                        ? Promise.reject(new Error('Not ready'))
                        : Promise.resolve(expected);
                },
                maxRetries: 3,
                interval: 10,
            }),
            clock,
            3
        );
    assert.strictEqual(outcome.error, undefined);
    assert.strictEqual(outcome.value, expected);
    assert.strictEqual(attempts, 3);
    assert.strictEqual(clock.timers.size, 0);
}

async function testLauncherShutdown() {
    var clock = new FakeClock(),
        events = {},
        errors = [],
        downloads = 0,
        uploads = 0,
        deletions = 0,
        doneCalls = 0,
        launcherDoneCalls = 0,
        openedPages = 0,
        driver = {
            sessionId: 'test-session',
            url: async function () {
                openedPages++;
            },
            deleteSession: async function () {
                deletions++;
            },
        },
        launcher = {
            id: 'test-browser',
            on: function (event, handler) {
                events[event] = handler;
            },
            _done: function (error) {
                assert.strictEqual(error, undefined);
                launcherDoneCalls++;
            },
        },
        log = {
            info: function () {},
            debug: function () {},
            error: function (message) {
                errors.push(message);
            },
        },
        noop = function () {},
        SaucelabsLauncher = loadModule(launcherPath, clock, {
            webdriverio: {
                remote: async function () {
                    return driver;
                },
            },
            saucelabs: {
                default: function () {
                    this.downloadJobAsset = async function (sessionId, asset) {
                        assert.strictEqual(sessionId, driver.sessionId);
                        assert.strictEqual(asset, 'log.json');
                        downloads++;
                        throw new Error('Log asset unavailable');
                    };
                    this.uploadJobAssets = async function () {
                        uploads++;
                    };
                },
            },
            '../process-config': {
                processConfig: function () {
                    return {
                        startConnect: false,
                        seleniumCapabilities: {},
                        browserName: 'Test browser',
                    };
                },
            },
            '../utils': loadModule(helperPath, clock),
        }).SaucelabsLauncher,
        outcome;

    SaucelabsLauncher.call(
        launcher,
        {},
        {},
        {},
        new Map(),
        {
            create: function () {
                return log;
            },
        },
        noop,
        noop,
        noop
    );
    await events.start('http://karma.invalid/');
    assert.strictEqual(openedPages, 1, 'The mocked browser must have started');
    assert.strictEqual(clock.timers.size, 1, 'Expected the browser heartbeat');
    outcome = await settle(
        events.kill(function () {
            doneCalls++;
        }),
        clock,
        25
    );
    assert.strictEqual(outcome.error, undefined);
    assert.strictEqual(deletions, 1);
    assert.strictEqual(downloads, 26);
    assert.strictEqual(uploads, 0);
    assert.strictEqual(doneCalls, 1);
    assert.strictEqual(launcherDoneCalls, 1);
    assert.strictEqual(errors.length, 1);
    assert.ok(errors[0].indexOf('Log asset unavailable') !== -1);
    assert.strictEqual(clock.timers.size, 0, 'Shutdown must clear all timers');
}

function removeDirectory(directory) {
    fs.readdirSync(directory).forEach(function (name) {
        var entry = path.join(directory, name);
        if (fs.lstatSync(entry).isDirectory()) {
            removeDirectory(entry);
        } else {
            fs.unlinkSync(entry);
        }
    });
    fs.rmdirSync(directory);
}

async function withFixture(callback) {
    var root = fs.mkdtempSync(path.join(os.tmpdir(), 'moment-sauce-patch-'));
    try {
        await callback(root);
    } finally {
        removeDirectory(root);
    }
}

function writeFixture(root, version, source) {
    var modules = path.join(root, 'node_modules'),
        dependency = path.join(modules, 'karma-sauce-launcher'),
        dist = path.join(dependency, 'dist'),
        filename = path.join(dist, 'utils.js');
    [modules, dependency, dist].forEach(function (directory) {
        fs.mkdirSync(directory);
    });
    fs.writeFileSync(
        path.join(dependency, 'package.json'),
        JSON.stringify({ name: 'karma-sauce-launcher', version: version })
    );
    fs.writeFileSync(filename, source);
    return filename;
}

async function testInstaller() {
    var originalSource = fs
        .readFileSync(helperPath, 'utf8')
        .replace('retries: retries + 1', 'retries: retries++');
    await withFixture(async function (root) {
        var filename = writeFixture(root, '4.3.6', originalSource),
            patchedSource;
        assert.strictEqual(applyPatch(root), true);
        await rejectsAfterRetries(filename, 2);
        patchedSource = fs.readFileSync(filename, 'utf8');
        assert.strictEqual(applyPatch(root), false);
        assert.strictEqual(fs.readFileSync(filename, 'utf8'), patchedSource);
    });
    await withFixture(async function (root) {
        assert.strictEqual(applyPatch(root), false);
        assert.deepStrictEqual(fs.readdirSync(root), []);
    });
    await withFixture(async function (root) {
        var filename = writeFixture(root, '4.3.5', originalSource);
        assert.throws(function () {
            applyPatch(root);
        }, /version/);
        assert.strictEqual(fs.readFileSync(filename, 'utf8'), originalSource);
    });
    await withFixture(async function (root) {
        var unexpectedSource = originalSource.replace(
                'retries: retries++',
                'retries: retries + 2'
            ),
            filename = writeFixture(root, '4.3.6', unexpectedSource);
        assert.throws(function () {
            applyPatch(root);
        }, /Unexpected/);
        assert.strictEqual(fs.readFileSync(filename, 'utf8'), unexpectedSource);
    });
}

async function main() {
    var i,
        tests = [
            ['retry exhaustion leaves no timers', testRetriesStop],
            [
                'transient failures return the eventual result',
                testTransientFailure,
            ],
            [
                'failed log downloads allow launcher shutdown',
                testLauncherShutdown,
            ],
            [
                'installer applies once and rejects unexpected packages',
                testInstaller,
            ],
        ];
    for (i = 0; i < tests.length; i++) {
        await tests[i][1]();
        console.log('ok - ' + tests[i][0]);
    }
}

main().catch(function (error) {
    console.error(error.stack || error);
    process.exitCode = 1;
});
