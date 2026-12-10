#!/usr/bin/gjs -m
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Standalone helper: runs all WirePlumber/PipeWire code in a child process so
// a native crash here cannot take down gnome-shell. Speaks JSON-lines on stdout.
//
// This file is never imported by extension.js or prefs.js; it is launched as a
// separate `gjs -m` subprocess by CameraMonitor (cameraMonitor.js). Importing
// it would load libpipewire/libwireplumber into gnome-shell and defeat the
// isolation.
//
// Events written to stdout, one JSON object per line, always with a `type`:
//   {"type":"ready"}                       // Wp.Core connected, initial enumeration done
//   {"type":"live", description, api_v4l2_path, device:{api, api_libcamera_path, bus_path}}
//   {"type":"idle"}
//   {"type":"fatal", reason}               // unrecoverable — process will exit shortly
//
// Reads nothing from stdin. On SIGTERM/SIGINT the main loop quits cleanly.
//
// With --check it exits right after its imports resolved: the prerequisite
// probe uses the exit status to tell whether the Wp typelib is installed.

import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Wp from 'gi://Wp?version=0.5';
import {exit, programArgs} from 'system';

if (programArgs.includes('--check'))
    exit(0);

// Wp.Core has its own connect() method (wp_core_connect), which shadows
// GObject.Object.connect() on instances. Signal connections on the core have
// to go through the GObject prototype explicitly.
const onSignal = (obj, signal, cb) =>
    GObject.Object.prototype.connect.call(obj, signal, cb);

const emit = obj => print(JSON.stringify(obj));

const loop = GLib.MainLoop.new(null, false);

// Report the reason, then quit shortly after so the line gets flushed.
const fatalExit = reason => {
    emit({type: 'fatal', reason});
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
        loop.quit();
        return GLib.SOURCE_REMOVE;
    });
};

Wp.init(Wp.InitFlags.ALL);

const core = Wp.Core.new(null, null, null);
const om = Wp.ObjectManager.new();

const nodeInterest = Wp.ObjectInterest.new_type(Wp.Node.$gtype);
nodeInterest.add_constraint(
    Wp.ConstraintType.PW_PROPERTY,
    'media.class',
    Wp.ConstraintVerb.EQUALS,
    GLib.Variant.new_string('Video/Source')
);
om.add_interest_full(nodeInterest);
om.add_interest_full(Wp.ObjectInterest.new_type(Wp.Device.$gtype));
om.request_object_features(Wp.Node.$gtype, Wp.OBJECT_FEATURES_ALL);
om.request_object_features(Wp.Device.$gtype, Wp.OBJECT_FEATURES_ALL);

const getProp = (obj, key) => obj.get_properties()?.get(key) ?? null;

const findDeviceByBoundId = id => {
    if (!Number.isFinite(id)) return null;
    const interest = Wp.ObjectInterest.new_type(Wp.Device.$gtype);
    interest.add_constraint(
        Wp.ConstraintType.G_PROPERTY,
        'bound-id',
        Wp.ConstraintVerb.EQUALS,
        GLib.Variant.new_uint32(id)
    );
    return om.lookup_full(interest);
};

const nodes = new Map();
let liveNode = null;

const snapshot = node => {
    const deviceIdStr = getProp(node, 'device.id');
    const device = deviceIdStr ? findDeviceByBoundId(parseInt(deviceIdStr, 10)) : null;
    return {
        description: getProp(node, 'node.description') ?? getProp(node, 'node.name') ?? 'Camera',
        api_v4l2_path: getProp(node, 'api.v4l2.path'),
        device: device ? {
            api: getProp(device, 'device.api'),
            api_libcamera_path: getProp(device, 'api.libcamera.path'),
            bus_path: getProp(device, 'device.bus-path'),
        } : null,
    };
};

const onStateChanged = (node, _old, newS) => {
    if (newS === Wp.NodeState.RUNNING) {
        if (liveNode !== node) {
            liveNode = node;
            emit({type: 'live', ...snapshot(node)});
        }
    } else if (liveNode === node) {
        liveNode = null;
        emit({type: 'idle'});
    }
};

om.connect('object-added', (_o, obj) => {
    if (!(obj instanceof Wp.Node)) return;
    const handler = obj.connect('state-changed', onStateChanged);
    nodes.set(obj, handler);
    if (obj.state === Wp.NodeState.RUNNING)
        onStateChanged(obj, Wp.NodeState.IDLE, Wp.NodeState.RUNNING);
});

om.connect('object-removed', (_o, obj) => {
    const h = nodes.get(obj);
    if (h === undefined) return;
    obj.disconnect(h);
    nodes.delete(obj);
    if (liveNode === obj) {
        liveNode = null;
        emit({type: 'idle'});
    }
});

let readyEmitted = false;
onSignal(core, 'connected', () => {
    if (!readyEmitted) {
        readyEmitted = true;
        emit({type: 'ready'});
    }
});

onSignal(core, 'disconnected', () => {
    // Also fires for our own disconnect at shutdown, after the loop stopped.
    if (loop.is_running())
        fatalExit('pipewire disconnected');
});

core.install_object_manager(om);
if (!core.connect())
    fatalExit('core.connect() returned false');

// Startup watchdog: if we never get 'connected' within 5s, fail loudly.
GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
    if (!readyEmitted) fatalExit('connect timeout');
    return GLib.SOURCE_REMOVE;
});

// Clean shutdown on parent's SIGTERM/SIGINT.
const SIGINT = 2;
const SIGTERM = 15;
for (const sig of [SIGINT, SIGTERM]) {
    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, sig, () => {
        loop.quit();
        return GLib.SOURCE_REMOVE;
    });
}

loop.run();

// Only disconnect once the main loop has stopped; disconnecting from inside a
// signal handler has crashed in libpipewire.
if (core.is_connected())
    core.disconnect();
