'use strict';

function createCapturePermission(pageUrl, now = Date.now) {
  let grant;

  function isPage(contents) {
    return Boolean(contents && !contents.isDestroyed() && contents.getURL() === pageUrl);
  }

  function matches(contents, permission, details) {
    return permission === 'media' && Boolean(grant) && grant.contents === contents && now() < grant.expires &&
      isPage(contents) && details?.isMainFrame === true && details.requestingUrl === pageUrl;
  }

  return {
    isSender(event, contents) {
      const frame = event.senderFrame;
      return isPage(contents) && event.sender === contents && frame === contents.mainFrame &&
        frame?.url === pageUrl;
    },
    arm(contents) {
      grant = { contents, expires: now() + 5000 };
    },
    clear(contents) {
      if (grant?.contents === contents) grant = undefined;
    },
    check(contents, permission, details) {
      return matches(contents, permission, details) && details.mediaType === 'audio';
    },
    request(contents, permission, details) {
      return matches(contents, permission, details) && Array.isArray(details.mediaTypes) &&
        details.mediaTypes.length === 1 && details.mediaTypes[0] === 'audio';
    }
  };
}

module.exports = { createCapturePermission };
