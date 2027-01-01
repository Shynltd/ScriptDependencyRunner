import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRequirements, localModules, parseImports, thirdParty } from '../src/imports.ts';

test('reads absolute imports only', () => {
  const source = `"""
import docstring
"""
import os, numpy as np  # import comment
from flask import (  # note
    Flask,
    request as r,
)
from . import local
from .a import b
from x.y import *
try:
    import ujson
except ImportError: pass
s = 'it # is'; text = "import nope"
importlib = 1
from a import \\
    b
`;
  assert.deepEqual(parseImports(source), ['os', 'numpy', 'flask.Flask', 'flask.request', 'x.y', 'ujson', 'a.b']);
});

test('drops the standard library and local modules', () => {
  const local = localModules(['app/main.py', 'app/utils/text.py', 'tool.py']);
  assert.deepEqual(thirdParty(['os.path', 'app.main', 'utils.x', 'tool', '__future__.annotations', 'yaml', 'distutils'], local), ['yaml']);
});

test('pins installed packages and separates guesses', () => {
  const dists = [
    { name: 'PyYAML', version: '6.0', files: ['yaml/__init__.py', '_yaml/__init__.py'] },
    { name: 'six', version: '1.16.0', files: ['six.py'] },
    { name: 'legacy', version: '1', files: ['legacy_mod/'] },
    { name: 'google-cloud-storage', version: '2.0', files: ['google/cloud/storage/__init__.py'] },
    { name: 'protobuf', version: '5.0', files: ['google/protobuf/__init__.py'] },
  ];
  const text = buildRequirements(['cv2', 'google.cloud.storage', 'google.cloud.bigquery.Client', 'legacy_mod', 'rich.print', 'six', 'yaml.safe_load'], dists);
  const [installed, guessed] = text.split('\n\n');
  assert.deepEqual(installed.split('\n'), ['google-cloud-storage==2.0', 'legacy==1', 'PyYAML==6.0', 'six==1.16.0']);
  assert.deepEqual(guessed.trim().split('\n').slice(1), ['google-cloud-bigquery', 'opencv-python', 'rich']);
  assert.equal(buildRequirements(['six'], dists), 'six==1.16.0\n');
});
