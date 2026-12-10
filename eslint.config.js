// SPDX-License-Identifier: GPL-3.0-or-later
//
// ESLint flat config for the GJS sources: the modules that run inside
// gnome-shell, prefs.js, and the standalone WirePlumber helper. The style
// rules follow the conventions of GNOME Shell's own lint configuration.

import js from '@eslint/js';
import globals from 'globals';

const gjsGlobals = {
    ...globals.es2022,
    console: 'readonly',
    logError: 'readonly',
    TextDecoder: 'readonly',
    TextEncoder: 'readonly',
};

export default [
    {
        ignores: ['node_modules/**', 'schemas/gschemas.compiled', '*.zip'],
    },
    js.configs.recommended,
    {
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'module',
            globals: gjsGlobals,
        },
        rules: {
            'no-unused-vars': ['error', {
                argsIgnorePattern: '^_',
                varsIgnorePattern: '^_',
                caughtErrors: 'none',
            }],
            'no-empty': ['error', {allowEmptyCatch: true}],
            'no-undef': 'error',
            'eqeqeq': 'error',
            'no-var': 'error',
            'prefer-const': 'error',
            'indent': ['error', 4, {SwitchCase: 1}],
            'quotes': ['error', 'single', {avoidEscape: true}],
            'semi': ['error', 'always'],
            'comma-dangle': ['error', {
                arrays: 'always-multiline',
                objects: 'always-multiline',
                imports: 'always-multiline',
                functions: 'never',
            }],
            'arrow-parens': ['error', 'as-needed'],
            'object-curly-spacing': ['error', 'never'],
            'no-trailing-spaces': 'error',
            'eol-last': 'error',
        },
    },
    {
        files: ['camera-monitor-helper.js'],
        languageOptions: {
            globals: {print: 'readonly', printerr: 'readonly'},
        },
    },
];
