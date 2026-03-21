(function () {
  'use strict';

  const DEBOUNCE_MS = 300;

  const els = {
    toggleEnabled: null,
    toggleCreate: null,
    toggleView: null,
    sliderMax: null,
    valMax: null
  };

  let saveTimer = null;

  function clampInt(value, min, max) {
    const n = parseInt(value, 10);
    if (Number.isNaN(n)) return min;
    return Math.max(min, Math.min(max, n));
  }

  function populateControls(settings) {
    if (!settings) return;

    if (typeof settings.enabled === 'boolean') {
      els.toggleEnabled.checked = settings.enabled;
    }
    if (typeof settings.showOnCreate === 'boolean') {
      els.toggleCreate.checked = settings.showOnCreate;
    }
    if (typeof settings.showOnView === 'boolean') {
      els.toggleView.checked = settings.showOnView;
    }
    if (typeof settings.maxResults === 'number') {
      const val = clampInt(settings.maxResults, 3, 10);
      els.sliderMax.value = val;
      els.valMax.textContent = String(val);
    }
  }

  function collectSettings() {
    return {
      enabled: els.toggleEnabled.checked,
      showOnCreate: els.toggleCreate.checked,
      showOnView: els.toggleView.checked,
      maxResults: clampInt(els.sliderMax.value, 3, 10)
    };
  }

  function debouncedSave() {
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      saveTimer = null;
      var settings = collectSettings();
      chrome.runtime.sendMessage({ type: 'SAVE_SETTINGS', payload: settings });
    }, DEBOUNCE_MS);
  }

  function init() {
    els.toggleEnabled = document.getElementById('toggle-enabled');
    els.toggleCreate = document.getElementById('toggle-create');
    els.toggleView = document.getElementById('toggle-view');
    els.sliderMax = document.getElementById('slider-max');
    els.valMax = document.getElementById('val-max');

    chrome.runtime.sendMessage({ type: 'GET_SETTINGS' }, function (response) {
      if (response && response.success && response.data) {
        populateControls(response.data);
      }
    });

    els.toggleEnabled.addEventListener('change', debouncedSave);
    els.toggleCreate.addEventListener('change', debouncedSave);
    els.toggleView.addEventListener('change', debouncedSave);

    els.sliderMax.addEventListener('input', function () {
      els.valMax.textContent = String(clampInt(els.sliderMax.value, 3, 10));
      debouncedSave();
    });
  }

  document.addEventListener('DOMContentLoaded', init);
})();
