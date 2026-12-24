(function () {
  'use strict';
  const ui = (window.PiankeUI = window.PiankeUI || {});

  ui.renderCustomSummariesPanel = function renderCustomSummariesPanel({
    project,
    activeMap,
    chipsHost,
    outputHost,
    resultCard,
    element,
    onDelete
  }) {
    if (!chipsHost || !outputHost) return;
    const list = Array.isArray(project?.customSummaries) ? project.customSummaries : [];
    if (!list.length) {
      chipsHost.hidden = true;
      outputHost.hidden = true;
      chipsHost.replaceChildren();
      outputHost.replaceChildren();
      return;
    }
    const chosenId = activeMap.get(project.id) || project.activeCustomSummaryId || list[0].id;
    const current = list.find(item => item.id === chosenId) || list[0];
    activeMap.set(project.id, current.id);

    const buttons = list.map(item => {
      const wrap = element('span', 'custom-chip-wrap');
      const chip = element('button', 'doc-tab' + (item.id === current.id ? ' active' : ''), item.title || '自定义总结');
      chip.type = 'button';
      chip.addEventListener('click', () => {
        activeMap.set(project.id, item.id);
        renderCustomSummariesPanel({ project, activeMap, chipsHost, outputHost, resultCard, element, onDelete });
      });
      const del = element('button', 'icon-button', '×');
      del.type = 'button';
      del.title = '删除此版本';
      del.addEventListener('click', () => onDelete(project, item));
      wrap.append(chip, del);
      return wrap;
    });

    chipsHost.replaceChildren(...buttons);
    chipsHost.hidden = false;
    outputHost.replaceChildren(resultCard(project, current, current.title || '自定义总结'));
    outputHost.hidden = false;
  };
})();
