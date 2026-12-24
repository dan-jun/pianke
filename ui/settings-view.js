(function () {
  'use strict';
  const ui = (window.PiankeUI = window.PiankeUI || {});

  ui.renderTranscribePanel = function renderTranscribePanel(state, $) {
    if (!state) return null;
    const normalized = {
      transcribeProvider: state.transcribeProvider === 'cloud' ? 'cloud' : 'local',
      transcribeSize: state.transcribeSize || 'small',
      whisperModelDir: state.whisperModelDir || ''
    };
    const providerSelect = $('transcribe-provider');
    if (providerSelect) providerSelect.value = normalized.transcribeProvider;
    const select = $('transcribe-size');
    if (select) select.value = normalized.transcribeSize === 'tiny' ? 'base' : normalized.transcribeSize;
    const label = $('transcribe-model-dir');
    if (label) {
      label.textContent = normalized.whisperModelDir
        ? '模型目录：' + normalized.whisperModelDir
        : '模型目录：默认（~/.cache/huggingface/hub）';
    }
    return normalized;
  };

  ui.renderDeliveryPanel = function renderDeliveryPanel(status, $) {
    if (!status) return;
    if ($('delivery-notion-page')) $('delivery-notion-page').value = status.notionParentId || '';
    if ($('delivery-obsidian-vault')) $('delivery-obsidian-vault').value = status.obsidianVault || '';
    if ($('delivery-webhook-url')) $('delivery-webhook-url').value = status.webhookUrl || '';
    const label = $('delivery-status');
    if (label) {
      const parts = [];
      if (status.notionConfigured && status.notionParentId) parts.push('Notion 已就绪');
      if (status.obsidianVault) parts.push('Obsidian：' + status.obsidianVault);
      if (status.webhookUrl) parts.push('Webhook 已配置');
      label.textContent = parts.length ? parts.join(' · ') : '尚未配置第三方投递目标';
    }
  };

  ui.saveDeliveryFromUI = async function saveDeliveryFromUI({ backend, $, toast, errorText }) {
    try {
      const status = await backend.saveDeliverySettings({
        notionToken: $('delivery-notion-token')?.value || '',
        notionParentId: $('delivery-notion-page')?.value || '',
        obsidianVault: $('delivery-obsidian-vault')?.value || '',
        webhookUrl: $('delivery-webhook-url')?.value || '',
        webhookSecret: $('delivery-webhook-secret')?.value || ''
      });
      if ($('delivery-notion-token')) $('delivery-notion-token').value = '';
      if ($('delivery-webhook-secret')) $('delivery-webhook-secret').value = '';
      ui.renderDeliveryPanel(status, $);
      toast('第三方投递设置已保存');
    } catch (error) {
      toast(errorText(error, '无法保存投递设置。'), true);
    }
  };
})();
