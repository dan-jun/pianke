'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createCollection, renameCollection, addProject, removeProject, deleteCollection } = require('../collections.cjs');

test('create, rename, add, remove and delete round trip without changing input', () => {
  const original = [{ id: 'existing', name: '现有', projectIds: ['p0'], extra: 'kept' }];
  const snapshot = structuredClone(original);
  const created = createCollection(original, { id: 'c1', name: ' 学习 ' });
  const renamed = renameCollection(created, 'c1', '课程');
  const added = addProject(renamed, 'c1', 'p1');
  const removed = removeProject(added, 'c1', 'p1');
  const deleted = deleteCollection(removed, 'c1');
  assert.deepEqual(original, snapshot);
  assert.deepEqual(created[1], { id: 'c1', name: '学习', projectIds: [] });
  assert.deepEqual(renamed[1].projectIds, []);
  assert.deepEqual(added[1].projectIds, ['p1']);
  assert.deepEqual(removed[1].projectIds, []);
  assert.deepEqual(deleted, original);
  assert.notStrictEqual(deleted, original);
});

test('rejects invalid IDs, names, missing collections and members', () => {
  const list = [{ id: 'c', name: '合集', projectIds: ['p'] }];
  for (const id of ['', ' ', ' x ', 'x\n', null, 4]) {
    assert.throws(() => createCollection(list, { id, name: '新合集' }));
    assert.throws(() => addProject(list, 'c', id));
  }
  for (const name of ['', ' ', null, 'x\n']) assert.throws(() => createCollection(list, { id: 'new', name }));
  assert.throws(() => renameCollection(list, 'missing', '新名'), /不存在/);
  assert.throws(() => deleteCollection(list, 'missing'), /不存在/);
  assert.throws(() => removeProject(list, 'c', 'missing'), /不在/);
  assert.deepEqual(list, [{ id: 'c', name: '合集', projectIds: ['p'] }]);
});

test('bounds the collection name to the length the dialog allows', () => {
  const list = [];
  assert.equal(createCollection(list, { id: 'c', name: '名'.repeat(100) })[0].name.length, 100);
  assert.throws(() => createCollection(list, { id: 'c', name: '名'.repeat(101) }), /100/);
  const created = createCollection(list, { id: 'c', name: '合集' });
  assert.throws(() => renameCollection(created, 'c', '名'.repeat(101)), /100/);
  assert.deepEqual(created, [{ id: 'c', name: '合集', projectIds: [] }]);
});

test('rejects duplicates and invalid existing data without modifying it', () => {
  const list = [{ id: 'c', name: '合集', projectIds: ['p'] }, { id: 'd', name: '其他', projectIds: [] }];
  const snapshot = structuredClone(list);
  assert.throws(() => createCollection(list, { id: 'c', name: '新名' }), /重复/);
  assert.throws(() => createCollection(list, { id: 'new', name: ' 合集 ' }), /重复/);
  assert.throws(() => renameCollection(list, 'd', '合集'), /重复/);
  assert.throws(() => addProject(list, 'c', 'p'), /已在/);
  assert.throws(() => deleteCollection([{ id: 'c', name: '合集', projectIds: ['p', 'p'] }], 'c'), /重复/);
  assert.deepEqual(list, snapshot);
});
