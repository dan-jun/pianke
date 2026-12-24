(function () {
  'use strict';
  const ui = (window.PiankeUI = window.PiankeUI || {});

  ui.renderSubtitleTrackSelect = function renderSubtitleTrackSelect({ project, select }) {
    if (!select) return;
    const tracks = Object.values(project?.translations || {});
    if (!tracks.length) {
      select.hidden = true;
      select.replaceChildren();
      return;
    }
    const active = project.activeTranslationLang || '';
    const makeOpt = ui.createOption || ((value, label, selected) => {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = label;
      opt.selected = Boolean(selected);
      return opt;
    });
    const options = tracks.map(track =>
      makeOpt(track.lang, '译文：' + track.label + (track.source === 'custom' ? '（外挂）' : ''), track.lang === active)
    );
    const off = makeOpt('', '仅看原字幕', !active);
    select.replaceChildren(off, ...options);
    select.hidden = false;
  };
})();
