'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createCapturePermission } = require('../capture-permission.cjs');

const page = 'file:///example/capture.html';

function webContents(url = page) {
  return { isDestroyed: () => false, getURL: () => url, mainFrame: { url } };
}

function assertMedia(policy, contents, allowed, overrides = {}, permission = 'media') {
  const details = { isMainFrame: true, requestingUrl: page, ...overrides };
  assert.equal(policy.check(contents, permission, { mediaType: 'audio', ...details }), allowed);
  assert.equal(policy.request(contents, permission, { mediaTypes: ['audio'], ...details }), allowed);
}

test('the temporary grant allows only explicit microphone checks and requests', () => {
  const policy = createCapturePermission(page);
  const capture = webContents();
  assertMedia(policy, capture, false);
  assertMedia(policy, undefined, false);
  policy.arm(capture);
  assertMedia(policy, capture, true);
  assertMedia(policy, capture, false, {}, 'display-capture');
  for (const type of ['video', 'unknown', undefined]) {
    assert.equal(policy.check(capture, 'media', {
      isMainFrame: true, requestingUrl: page, mediaType: type
    }), false);
  }
  for (const types of [['video'], ['audio', 'video'], [], undefined]) {
    assert.equal(policy.request(capture, 'media', {
      isMainFrame: true, requestingUrl: page, mediaTypes: types
    }), false);
  }
});

test('a granted capture window still requires its exact local main frame', () => {
  const policy = createCapturePermission(page);
  const capture = webContents();
  policy.arm(capture);
  assertMedia(policy, webContents(), false);
  assertMedia(policy, capture, false, { isMainFrame: false });
  for (const url of [undefined, 'file:///', 'file:///other/capture.html', 'https://example.invalid/capture.html']) {
    assertMedia(policy, capture, false, { requestingUrl: url });
  }
  capture.getURL = () => 'https://example.invalid/capture.html';
  assertMedia(policy, capture, false);
});

test('IPC accepts only the current local main frame', () => {
  const policy = createCapturePermission(page);
  const capture = webContents();
  assert.equal(policy.isSender({ sender: capture, senderFrame: capture.mainFrame }, capture), true);
  assert.equal(policy.isSender({ sender: capture, senderFrame: { url: page } }, capture), false);
  assert.equal(policy.isSender({ sender: capture, senderFrame: null }, capture), false);
  assert.equal(policy.isSender({ sender: webContents(), senderFrame: capture.mainFrame }, capture), false);
  capture.mainFrame.url = 'file:///other/capture.html';
  assert.equal(policy.isSender({ sender: capture, senderFrame: capture.mainFrame }, capture), false);
});

test('expiration, cancellation and destruction revoke access, and reopening starts locked', () => {
  let now = 1000;
  const policy = createCapturePermission(page, () => now);
  const capture = webContents();
  policy.arm(capture);
  now += 5000;
  assertMedia(policy, capture, false);
  policy.arm(capture);
  policy.clear(webContents());
  assertMedia(policy, capture, true);
  policy.clear(capture);
  assertMedia(policy, capture, false);
  policy.arm(capture);
  capture.isDestroyed = () => true;
  assertMedia(policy, capture, false);
  const reopened = webContents();
  assertMedia(policy, reopened, false);
  policy.arm(reopened);
  policy.clear(capture);
  assertMedia(policy, reopened, true);
});
