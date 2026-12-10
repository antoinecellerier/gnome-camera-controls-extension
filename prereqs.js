// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from 'gi://GLib';

import {spawn} from './process.js';

// The typelib is checked by running the helper with --check in a child gjs,
// so libwireplumber is never loaded into gnome-shell itself.
async function checkWpTypelib(helperPath) {
    try {
        await spawn(['gjs', '-m', helperPath, '--check']);
        return null;
    } catch {
        return {
            id: 'wp-typelib',
            label: 'WirePlumber GIR typelib missing',
            explanation: 'Needed for event-driven camera detection.',
            fixCommand: 'install gir1.2-wp-0.5 or equivalent',
            blocking: true,
        };
    }
}

function checkProgram({name, label, explanation, fixCommand, blocking = true}) {
    if (GLib.find_program_in_path(name)) return null;
    return {id: `bin-${name}`, label, explanation, fixCommand, blocking};
}

export async function probe(helperPath) {
    const failures = [];
    const push = f => { if (f) failures.push(f); };

    const gjsFailure = checkProgram({
        name: 'gjs',
        label: 'gjs not on PATH',
        explanation: 'Required to run the camera monitor helper as a subprocess.',
        fixCommand: 'install gjs',
    });
    push(gjsFailure);
    if (!gjsFailure)
        push(await checkWpTypelib(helperPath));
    push(checkProgram({
        name: 'v4l2-ctl',
        label: 'v4l2-ctl not on PATH',
        explanation: 'Needed to read and write camera controls.',
        fixCommand: 'install v4l-utils',
    }));
    push(checkProgram({
        name: 'udevadm',
        label: 'udevadm not on PATH',
        explanation: 'Needed to map the active libcamera node to its v4l2 control device.',
        fixCommand: 'install udev',
        blocking: false,
    }));

    return {
        ok: failures.every(f => !f.blocking),
        failures,
    };
}
