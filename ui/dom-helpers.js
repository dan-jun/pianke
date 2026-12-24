(function () {
  'use strict';
  const ui = (window.PiankeUI = window.PiankeUI || {});

  ui.shortPromptTitle = function shortPromptTitle(text, fallback = '自定义总结') {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    return clean ? clean.slice(0, 24) : fallback;
  };

  ui.createOption = function createOption(value, label, selected) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    option.selected = Boolean(selected);
    return option;
  };
})();
