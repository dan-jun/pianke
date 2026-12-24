'use strict';

function idValue(value) {
  if (typeof value !== 'string' || !value || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('ID 无效。');
  }
  return value;
}

function nameValue(value) {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('合集名称无效。');
  }
  // The dialog stops at 100 characters; keep the stored value within the same bound.
  if (value.trim().length > 100) throw new Error('合集名称不能超过 100 个字符。');
  return value.trim();
}

function validate(list) {
  if (!Array.isArray(list)) throw new Error('合集列表无效。');
  const ids = new Set();
  const names = new Set();
  for (const collection of list) {
    if (!collection || typeof collection !== 'object' || Array.isArray(collection)) throw new Error('合集无效。');
    const id = idValue(collection.id);
    const name = nameValue(collection.name);
    if (ids.has(id) || names.has(name)) throw new Error('合集 ID 或名称重复。');
    if (!Array.isArray(collection.projectIds)) throw new Error('项目列表无效。');
    const projects = new Set();
    for (const projectId of collection.projectIds) {
      idValue(projectId);
      if (projects.has(projectId)) throw new Error('合集包含重复项目。');
      projects.add(projectId);
    }
    ids.add(id);
    names.add(name);
  }
}

function find(list, id) {
  validate(list);
  idValue(id);
  const index = list.findIndex(collection => collection.id === id);
  if (index === -1) throw new Error('合集不存在。');
  return index;
}

function createCollection(list, { id, name } = {}) {
  validate(list);
  idValue(id);
  name = nameValue(name);
  if (list.some(collection => collection.id === id || collection.name.trim() === name)) throw new Error('合集 ID 或名称重复。');
  return [...list, { id, name, projectIds: [] }];
}

function renameCollection(list, id, name) {
  const index = find(list, id);
  name = nameValue(name);
  if (list.some((collection, i) => i !== index && collection.name.trim() === name)) throw new Error('合集名称重复。');
  return list.map((collection, i) => i === index ? { ...collection, name } : collection);
}

function addProject(list, id, projectId) {
  const index = find(list, id);
  idValue(projectId);
  if (list[index].projectIds.includes(projectId)) throw new Error('项目已在合集中。');
  return list.map((collection, i) => i === index
    ? { ...collection, projectIds: [...collection.projectIds, projectId] } : collection);
}

function removeProject(list, id, projectId) {
  const index = find(list, id);
  idValue(projectId);
  if (!list[index].projectIds.includes(projectId)) throw new Error('项目不在合集中。');
  return list.map((collection, i) => i === index
    ? { ...collection, projectIds: collection.projectIds.filter(item => item !== projectId) } : collection);
}

function deleteCollection(list, id) {
  const index = find(list, id);
  return list.filter((_, i) => i !== index);
}

module.exports = { createCollection, renameCollection, addProject, removeProject, deleteCollection };
