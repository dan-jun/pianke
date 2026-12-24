const { contextBridge, ipcRenderer } = require('electron');

if (process.isMainFrame) {
  let onToggle;
  window.addEventListener('click', event => {
    if (!event.isTrusted || event.target !== document.getElementById('toggle') || !onToggle) return;

    // The page can ask for a grant only while handling this trusted button click.
    let available = true;
    try {
      onToggle(() => {
        if (!available) return false;
        available = false;
        return ipcRenderer.invoke('capture-microphone-arm');
      });
    } finally {
      available = false;
    }
  }, true);

  contextBridge.exposeInMainWorld('piankeCapture', {
    onToggle: callback => { onToggle = callback; },
    clearMicrophone: () => ipcRenderer.invoke('capture-microphone-clear'),
    save: (bytes, seconds) => ipcRenderer.invoke('capture-save', bytes, seconds),
    close: () => ipcRenderer.invoke('capture-close')
  });
}
