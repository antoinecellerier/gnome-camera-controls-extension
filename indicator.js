// SPDX-License-Identifier: GPL-3.0-or-later

import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

import {setControl, readControlValue, intTolerance} from './v4l2.js';

const DEBOUNCE_MS = 100;
const VERIFY_DELAY_MS = 300;

// State shared by the three kinds of control item. Writes the control, then
// reads it back after a short delay: a value the device did not keep (the
// sensor subdev refuses most writes while streaming) is flagged as pending,
// and the extension applies it once the camera goes idle.
class ControlState {
    constructor(control, devPath, autoManaged, {min, max, tolerance = 0}) {
        this.control = control;
        this.autoManaged = autoManaged;
        this.pending = false;
        this.onPendingChanged = null;
        this._devPath = devPath;
        this._range = {min, max};
        this._tolerance = tolerance;
        this._serial = 0;
        this._verifyTimeout = 0;
    }

    label(base = this.control.name) {
        if (this.autoManaged) return `${base} 🔒`;
        if (this.pending) return `${base} ⌛`;
        return base;
    }

    intended(value) {
        return {
            name: this.control.name,
            value,
            ...this._range,
            pending: this.pending,
            autoManaged: this.autoManaged,
        };
    }

    needsReset(value) {
        const def = this.control.default;
        return !this.autoManaged && Number.isFinite(def) && value !== def;
    }

    // Invalidates any write or read-back still in flight.
    supersede() {
        this._serial++;
        this._setPending(false);
    }

    async write(value) {
        if (this.autoManaged) return;
        this.supersede();
        const serial = this._serial;
        try {
            await setControl(this._devPath, this.control.name, value, this._range);
        } catch (e) {
            logError(e, `setControl ${this._devPath} ${this.control.name}`);
            return;
        }
        if (serial !== this._serial) return;
        if (this._verifyTimeout) GLib.source_remove(this._verifyTimeout);
        this._verifyTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, VERIFY_DELAY_MS, () => {
            this._verifyTimeout = 0;
            this._verify(value, serial);
            return GLib.SOURCE_REMOVE;
        });
    }

    async _verify(expected, serial) {
        let actual;
        try {
            actual = await readControlValue(this._devPath, this.control.name);
        } catch (e) {
            logError(e, `readControlValue ${this.control.name}`);
            return;
        }
        if (serial !== this._serial) return;
        this._setPending(Math.abs(actual - expected) > this._tolerance);
    }

    _setPending(pending) {
        if (this.pending === pending) return;
        this.pending = pending;
        this.onPendingChanged?.();
    }

    destroy() {
        this._serial++;
        this.onPendingChanged = null;
        if (this._verifyTimeout) {
            GLib.source_remove(this._verifyTimeout);
            this._verifyTimeout = 0;
        }
    }
}

const CameraControlSliderItem = GObject.registerClass(
    class CameraControlSliderItem extends PopupMenu.PopupBaseMenuItem {
        _init(control, devPath, autoManaged, onChanged) {
            super._init({activate: false, can_focus: false, reactive: true});
            this._onChanged = onChanged;
            this._debounceTimeout = 0;
            this._state = new ControlState(control, devPath, autoManaged, {
                min: control.min,
                max: control.max,
                tolerance: intTolerance(control.min, control.max),
            });
            this._state.onPendingChanged = () => this._renderLabel();

            this._nameLabel = new St.Label({
                y_align: Clutter.ActorAlign.CENTER,
                x_expand: false,
                style_class: 'ccx-name',
            });

            this._slider = new Slider(this._fractionFor(control.current));
            this._slider.x_expand = true;
            this._slider.y_align = Clutter.ActorAlign.CENTER;
            this._slider.add_style_class_name('ccx-slider');
            this._slider.connect('notify::value', () => this._onSliderChanged());

            this._valueLabel = new St.Label({
                text: String(control.current),
                y_align: Clutter.ActorAlign.CENTER,
                x_expand: false,
                style_class: 'ccx-value',
            });

            const row = new St.BoxLayout({
                x_expand: true,
                style_class: 'ccx-row',
            });
            row.add_child(this._nameLabel);
            row.add_child(this._slider);
            row.add_child(this._valueLabel);
            this.add_child(row);

            this._renderLabel();
            if (autoManaged) {
                this._nameLabel.add_style_class_name('ccx-locked-text');
                this._valueLabel.add_style_class_name('ccx-locked-text');
                this._slider.add_style_class_name('ccx-locked-slider');
            }
        }

        _renderLabel() {
            this._nameLabel.text = this._state.label();
        }

        _fractionFor(value) {
            const {min, max} = this._state.control;
            if (max <= min) return 0;
            return Math.max(0, Math.min(1, (value - min) / (max - min)));
        }

        _currentValue() {
            const {min, max} = this._state.control;
            return Math.max(min, Math.min(max, Math.round(min + this._slider.value * (max - min))));
        }

        _onSliderChanged() {
            this._valueLabel.text = String(this._currentValue());
            this._onChanged();
            if (this._state.autoManaged) return;

            this._state.supersede();
            if (this._debounceTimeout) GLib.source_remove(this._debounceTimeout);
            this._debounceTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DEBOUNCE_MS, () => {
                this._debounceTimeout = 0;
                this._state.write(this._currentValue());
                return GLib.SOURCE_REMOVE;
            });
        }

        getIntendedValue() {
            return this._state.intended(this._currentValue());
        }

        needsReset() {
            return this._state.needsReset(this._currentValue());
        }

        resetToDefault() {
            if (this.needsReset())
                this._slider.value = this._fractionFor(this._state.control.default);
        }

        destroy() {
            if (this._debounceTimeout) {
                GLib.source_remove(this._debounceTimeout);
                this._debounceTimeout = 0;
            }
            this._state.destroy();
            super.destroy();
        }
    }
);

const CameraControlBoolItem = GObject.registerClass(
    class CameraControlBoolItem extends PopupMenu.PopupSwitchMenuItem {
        _init(control, devPath, autoManaged, onChanged) {
            super._init(control.name, control.current === 1);
            this._onChanged = onChanged;
            this._value = control.current === 1 ? 1 : 0;
            this._state = new ControlState(control, devPath, autoManaged, {min: 0, max: 1});
            this._state.onPendingChanged = () => this._renderLabel();
            if (autoManaged)
                this.label.add_style_class_name('ccx-locked-text');
            this._renderLabel();
            this.connect('toggled', (_item, state) => this._onUserToggled(state));
        }

        _renderLabel() {
            this.label.text = this._state.label();
        }

        // Not named _onToggled: PopupSwitchMenuItem has a private method of
        // that name, which emits 'toggled'.
        _onUserToggled(state) {
            const value = state ? 1 : 0;
            if (value === this._value) return;
            this._value = value;
            this._onChanged();
            this._state.write(this._value);
        }

        getIntendedValue() {
            return this._state.intended(this._value);
        }

        needsReset() {
            return this._state.needsReset(this._value);
        }

        resetToDefault() {
            if (!this.needsReset()) return;
            const state = this._state.control.default === 1;
            // Whether setToggleState() emits 'toggled' depends on the shell
            // version; the handler ignores a value it has already seen.
            this.setToggleState(state);
            this._onUserToggled(state);
        }

        destroy() {
            this._state.destroy();
            super.destroy();
        }
    }
);

const CameraControlMenuItem = GObject.registerClass(
    class CameraControlMenuItem extends PopupMenu.PopupSubMenuMenuItem {
        _init(control, devPath, autoManaged, onChanged) {
            super._init('', false);
            this._onChanged = onChanged;
            this._value = control.current;
            this._itemWidgets = new Map();

            const values = control.items.map(i => i.value);
            this._state = new ControlState(control, devPath, autoManaged, {
                min: Math.min(...values),
                max: Math.max(...values),
            });
            this._state.onPendingChanged = () => this._renderLabel();

            if (autoManaged)
                this.label.add_style_class_name('ccx-locked-text');

            for (const item of control.items) {
                const widget = new PopupMenu.PopupMenuItem('');
                widget.connect('activate', () => this._onSelect(item.value));
                this.menu.addMenuItem(widget);
                this._itemWidgets.set(item, widget);
            }

            this._updateSelectionMarks();
            this._renderLabel();
        }

        _renderLabel() {
            const {name, items} = this._state.control;
            const current = items.find(i => i.value === this._value)?.label ?? String(this._value);
            this.label.text = this._state.label(`${name}: ${current}`);
        }

        _updateSelectionMarks() {
            for (const [item, widget] of this._itemWidgets) {
                const marker = item.value === this._value ? '● ' : '  ';
                widget.label.text = marker + item.label;
            }
        }

        _onSelect(value) {
            this._value = value;
            this._updateSelectionMarks();
            this._renderLabel();
            this._onChanged();
            this._state.write(value);
        }

        getIntendedValue() {
            return this._state.intended(this._value);
        }

        needsReset() {
            return this._state.needsReset(this._value);
        }

        resetToDefault() {
            if (this.needsReset())
                this._onSelect(this._state.control.default);
        }

        destroy() {
            this._state.destroy();
            super.destroy();
        }
    }
);

function makeControlItem(control, devPath, autoManaged, onChanged) {
    switch (control.type) {
        case 'bool':
            return new CameraControlBoolItem(control, devPath, autoManaged, onChanged);
        case 'menu':
        case 'intmenu':
            return new CameraControlMenuItem(control, devPath, autoManaged, onChanged);
        default:
            return new CameraControlSliderItem(control, devPath, autoManaged, onChanged);
    }
}

export const CameraControlsIndicator = GObject.registerClass(
    class CameraControlsIndicator extends PanelMenu.Button {
        _init() {
            super._init(0.5, 'Camera Controls');
            this._icon = new St.Icon({
                icon_name: 'camera-photo-symbolic',
                style_class: 'system-status-icon',
            });
            this.add_child(this._icon);
            this.visible = false;
            this._controlItems = [];
            this._devPath = null;
            this._resetItem = null;
            this._resetSeparator = null;
        }

        _clearMenu() {
            this.menu.removeAll();
            this._controlItems = [];
            this._devPath = null;
            this._resetItem = null;
            this._resetSeparator = null;
        }

        showError(failures, onRetry) {
            this._clearMenu();
            this._icon.icon_name = 'dialog-warning-symbolic';

            const header = new PopupMenu.PopupMenuItem('Camera Controls — setup required', {reactive: false});
            header.label.add_style_class_name('ccx-title');
            this.menu.addMenuItem(header);
            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

            for (const f of failures) {
                const label = new PopupMenu.PopupMenuItem(
                    f.blocking ? f.label : `${f.label} (optional)`,
                    {reactive: false}
                );
                this.menu.addMenuItem(label);

                const explain = new PopupMenu.PopupMenuItem(f.explanation, {reactive: false});
                explain.label.add_style_class_name('ccx-explain');
                explain.label.add_style_class_name('dim-label');
                this.menu.addMenuItem(explain);

                const fix = new PopupMenu.PopupMenuItem(f.fixCommand, {reactive: false});
                fix.label.add_style_class_name('ccx-fix');
                this.menu.addMenuItem(fix);

                this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            }

            const retry = new PopupMenu.PopupMenuItem('Retry');
            retry.connect('activate', () => {
                this.menu.close();
                if (onRetry) onRetry();
            });
            this.menu.addMenuItem(retry);

            this.visible = true;
        }

        showControl({description, devPath, controls, autoManaged}) {
            this._clearMenu();
            this._icon.icon_name = 'camera-photo-symbolic';
            this._devPath = devPath;

            const header = new PopupMenu.PopupMenuItem(description, {reactive: false});
            header.label.add_style_class_name('ccx-title');
            this.menu.addMenuItem(header);

            const pathItem = new PopupMenu.PopupMenuItem(devPath, {reactive: false});
            pathItem.label.add_style_class_name('ccx-hint');
            pathItem.label.add_style_class_name('dim-label');
            this.menu.addMenuItem(pathItem);

            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

            const onChanged = () => this._updateResetVisibility();
            let sawQueued = false, sawLocked = false;
            for (const control of controls) {
                const isLocked = autoManaged.has(control.name);
                const item = makeControlItem(control, devPath, isLocked, onChanged);
                this._controlItems.push(item);
                this.menu.addMenuItem(item);
                if (isLocked) sawLocked = true;
                else sawQueued = true;
            }

            this._resetSeparator = new PopupMenu.PopupSeparatorMenuItem();
            this.menu.addMenuItem(this._resetSeparator);
            this._resetItem = new PopupMenu.PopupMenuItem('Reset to defaults');
            this._resetItem.connect('activate', () => this._resetAll());
            this.menu.addMenuItem(this._resetItem);
            this._updateResetVisibility();

            const legendParts = [];
            if (sawQueued) legendParts.push('⌛ = queued for next camera open');
            if (sawLocked) legendParts.push('🔒 = auto-managed by libcamera');
            if (legendParts.length) {
                const footer = new PopupMenu.PopupMenuItem(legendParts.join(' · '), {reactive: false});
                footer.label.add_style_class_name('ccx-hint');
                footer.label.add_style_class_name('dim-label');
                this.menu.addMenuItem(footer);
            }

            this.visible = true;
        }

        getIntendedValues() {
            return {
                devPath: this._devPath,
                controls: this._controlItems.map(it => it.getIntendedValue()),
            };
        }

        _updateResetVisibility() {
            if (!this._resetItem) return;
            const anyChanged = this._controlItems.some(it => it.needsReset());
            this._resetItem.visible = anyChanged;
            this._resetSeparator.visible = anyChanged;
        }

        _resetAll() {
            for (const item of this._controlItems)
                item.resetToDefault();
            this._updateResetVisibility();
        }

        hideAll() {
            this.visible = false;
            this._clearMenu();
        }
    }
);
