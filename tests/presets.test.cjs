'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { SEED_PRESETS } = require('../presets.cjs');

test('every seed preset is a complete, uniquely named preset', () => {
  assert.ok(SEED_PRESETS.length >= 13, 'Expected the imported library, got ' + SEED_PRESETS.length);
  const ids = new Set();
  const names = new Set();
  for (const preset of SEED_PRESETS) {
    assert.equal(typeof preset.id, 'string');
    assert.ok(preset.id.length > 3, 'id too short: ' + preset.id);
    assert.equal(typeof preset.name, 'string');
    assert.ok(preset.name.trim().length > 0 && preset.name.length <= 60, 'bad name: ' + preset.name);
    assert.equal(typeof preset.text, 'string');
    assert.ok(preset.text.trim().length >= 50, preset.name + ' has too little text');
    assert.ok(preset.text.length <= 4000, preset.name + ' exceeds the save limit');
    assert.equal(ids.has(preset.id), false, 'duplicate id ' + preset.id);
    assert.equal(names.has(preset.name), false, 'duplicate name ' + preset.name);
    ids.add(preset.id);
    names.add(preset.name);
  }
});

test('the imported NumPy preset still carries its hard rules', () => {
  const numpy = SEED_PRESETS.find(preset => preset.name.includes('NumPy'));
  assert.ok(numpy, 'NumPy preset missing');
  assert.match(numpy.text, /### 1\. 知识点名称|二级小标题/);
  assert.match(numpy.text, /axis/);
});
