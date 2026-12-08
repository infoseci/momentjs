'use strict';

var fs = require('fs'),
    path = require('path');

// karma-sauce-launcher 4.3.6 never exhausts failed log-download retries.
// Patch its published JavaScript until a fixed upstream release is available.
function applyPatch(projectRoot) {
    var packageRoot = path.join(
            projectRoot,
            'node_modules',
            'karma-sauce-launcher'
        ),
        manifestPath = path.join(packageRoot, 'package.json'),
        helperPath = path.join(packageRoot, 'dist', 'utils.js'),
        original =
            'return waitUntil({ condition, retries: retries++, maxRetries, interval });',
        corrected =
            'return waitUntil({ condition, retries: retries + 1, maxRetries, interval });',
        manifest,
        source;

    // Production installs do not include this development dependency.
    if (!fs.existsSync(manifestPath)) {
        return false;
    }

    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest.version !== '4.3.6') {
        throw new Error(
            'Recheck the karma-sauce-launcher retry patch for version ' +
                manifest.version
        );
    }

    source = fs.readFileSync(helperPath, 'utf8');
    if (
        source.indexOf(original) === -1 &&
        source.split(corrected).length === 2
    ) {
        return false;
    }
    if (
        source.split(original).length !== 2 ||
        source.indexOf(corrected) !== -1
    ) {
        throw new Error('Unexpected karma-sauce-launcher 4.3.6 retry helper');
    }

    fs.writeFileSync(helperPath, source.replace(original, corrected));
    return true;
}

module.exports = applyPatch;

if (require.main === module) {
    applyPatch(path.join(__dirname, '..'));
}
