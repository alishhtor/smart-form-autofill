import { getSettings, saveSettings } from '../shared/storage.js';
import { setLang, getLang, t } from '../shared/i18n.js';

document.addEventListener('DOMContentLoaded', async () => {
  const settings = await getSettings();
  apply(settings.language || 'ar');

  document.getElementById('btn-welcome-lang').addEventListener('click', async () => {
    const next = getLang() === 'ar' ? 'en' : 'ar';
    await saveSettings({ language: next });
    apply(next);
  });

  document.getElementById('btn-open-settings').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });
});

function apply(lang) {
  setLang(lang);
  document.getElementById('btn-welcome-lang').textContent = t('langSwitch');
}
