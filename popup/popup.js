(function () {
  'use strict';

  const DEBOUNCE_MS = 300;

  const els = {
    toggleEnabled: null,
    toggleCreate: null,
    toggleView: null,
    sliderThreshold: null,
    sliderMax: null,
    valThreshold: null,
    valMax: null
  };

  let saveTimer = null;

  function clampInt(value, min, max) {
    const n = parseInt(value, 10);
    if (Number.isNaN(n)) return min;
    return Math.max(min, Math.min(max, n));
  }

  function isBool(value) {
    return value === true || value === false;
  }

  function populateControls(settings) {
    if (!settings) return;

    if (isBool(settings.enabled)) {
      els.toggleEnabled.checked = settings.enabled;
    }
    if (isBool(settings.showOnCreate)) {
      els.toggleCreate.checked = settings.showOnCreate;
    }
    if (isBool(settings.showOnView)) {
      els.toggleView.checked = settings.showOnView;
    }

    if (typeof settings.similarityThreshold === 'number') {
      const display = clampInt(Math.round(settings.similarityThreshold * 100), 5, 50);
      els.sliderThreshold.value = display;
      els.valThreshold.textContent = display + '%';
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
      similarityThreshold: clampInt(els.sliderThreshold.value, 5, 50) / 100,
      maxResults: clampInt(els.sliderMax.value, 3, 10)
    };
  }

  function debouncedSave() {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
    }
    saveTimer = setTimeout(function () {
      saveTimer = null;
      var settings = collectSettings();
      chrome.runtime.sendMessage({ type: 'SAVE_SETTINGS', payload: settings });
    }, DEBOUNCE_MS);
  }

  function updateThresholdDisplay() {
    var v = clampInt(els.sliderThreshold.value, 5, 50);
    els.valThreshold.textContent = v + '%';
  }

  function updateMaxDisplay() {
    var v = clampInt(els.sliderMax.value, 3, 10);
    els.valMax.textContent = String(v);
  }

  function onCheckboxChange() {
    debouncedSave();
  }

  function onThresholdInput() {
    updateThresholdDisplay();
    debouncedSave();
  }

  function onMaxInput() {
    updateMaxDisplay();
    debouncedSave();
  }

  function init() {
    els.toggleEnabled = document.getElementById('toggle-enabled');
    els.toggleCreate = document.getElementById('toggle-create');
    els.toggleView = document.getElementById('toggle-view');
    els.sliderThreshold = document.getElementById('slider-threshold');
    els.sliderMax = document.getElementById('slider-max');
    els.valThreshold = document.getElementById('val-threshold');
    els.valMax = document.getElementById('val-max');

    // Load settings from background
    chrome.runtime.sendMessage({ type: 'GET_SETTINGS' }, function (response) {
      if (response && response.success && response.data) {
        populateControls(response.data);
      }
    });

    // Checkbox listeners
    els.toggleEnabled.addEventListener('change', onCheckboxChange);
    els.toggleCreate.addEventListener('change', onCheckboxChange);
    els.toggleView.addEventListener('change', onCheckboxChange);

    // Slider listeners
    els.sliderThreshold.addEventListener('input', onThresholdInput);
    els.sliderMax.addEventListener('input', onMaxInput);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
