// Discord status settings window. Values and card rendering live in the main process.
'use strict';

const api = window.metisDiscord;
const byId = id => document.getElementById(id);
const STATUS = {
  off: 'Off. Nothing is sent to Discord.',
  connecting: 'Connecting to Discord…',
  connected: 'Connected. Your Discord status is live.',
  unavailable: 'Discord is not reachable. Metis retries every 30 seconds.',
  error: 'Discord rejected the status.',
};
// Faster than Discord's 20 s, so a change to the second line is visible here.
const PREVIEW_CYCLE_MS = 3000;

let state = 'chat';
let data = null;
let editingId = false;

function source(image, name) {
  const next = data.imageBase + name + '.png';
  if (image.getAttribute('src') !== next) image.setAttribute('src', next);
}

function tick() {
  if (!data) return;
  const { card, lines } = data;
  byId('state').textContent = lines.length ? lines[Math.floor(Date.now() / PREVIEW_CYCLE_MS) % lines.length] : '';
  const total = Math.max(0, Math.floor((Date.now() - card.startedAt) / 1000));
  const pad = value => String(value).padStart(2, '0');
  const hours = Math.floor(total / 3600);
  byId('elapsed').textContent = card.startedAt
    ? (hours ? hours + ':' : '') + pad(Math.floor(total / 60) % 60) + ':' + pad(total % 60) + ' elapsed' : '';
}

function note() {
  const { settings, example } = data;
  if (state === 'sleep' && !settings.sleepMode) return 'Sleep mode is off, so your last activity stays while you are away.';
  if (example.activity && example.stats) return 'Example values: nothing has been reported by Metis yet.';
  if (example.activity) return 'Example model: no chat has been reported yet.';
  if (example.stats) return 'Example numbers: no usage has been reported yet.';
  return '';
}

function render() {
  const { settings, card, status, problem } = data;
  byId('enabled').checked = settings.enabled;
  byId('status').textContent = status === 'error' && problem ? problem : STATUS[status];
  source(byId('large'), card.largeImage);
  byId('large').title = card.largeText;
  byId('small').hidden = !card.smallImage;
  if (card.smallImage) {
    source(byId('small'), card.smallImage);
    byId('small').alt = byId('small').title = card.smallText;
  }
  byId('details').textContent = card.details;
  byId('button').hidden = !card.button;
  byId('button').textContent = card.button?.label || '';
  byId('note').textContent = note();
  byId('note').hidden = !note();
  for (const button of document.querySelectorAll('[data-key]')) button.setAttribute('aria-pressed', String(settings[button.dataset.key]));
  for (const button of document.querySelectorAll('[data-icon]')) button.setAttribute('aria-pressed', String(settings.smallIcon === button.dataset.icon));
  for (const button of document.querySelectorAll('[data-state]')) button.setAttribute('aria-pressed', String(state === button.dataset.state));
  if (!editingId) byId('application-id').value = settings.applicationId;
  tick();
}

async function load(request) {
  try {
    data = await request();
    byId('error').hidden = true;
    render();
  } catch {
    byId('error').textContent = 'Could not read or save the Discord settings on this device.';
    byId('error').hidden = false;
  }
}

const refresh = () => load(() => api.preview(state));
const save = patch => load(() => api.set(patch, state));

byId('enabled').addEventListener('change', event => { void save({ enabled: event.target.checked }); });
for (const button of document.querySelectorAll('[data-key]')) {
  button.addEventListener('click', () => { if (data) void save({ [button.dataset.key]: !data.settings[button.dataset.key] }); });
}
for (const button of document.querySelectorAll('[data-icon]')) {
  button.addEventListener('click', () => { void save({ smallIcon: button.dataset.icon }); });
}
for (const button of document.querySelectorAll('[data-state]')) {
  button.addEventListener('click', () => { state = button.dataset.state; void refresh(); });
}
const applicationId = byId('application-id');
applicationId.addEventListener('input', () => {
  editingId = true;
  const invalid = Boolean(applicationId.value.trim()) && !/^\d{17,20}$/.test(applicationId.value.trim());
  applicationId.setAttribute('aria-invalid', String(invalid));
  byId('application-id-hint').textContent = invalid ? 'An Application ID has 17 to 20 digits.' : 'Leave empty to use the Metis application.';
});
applicationId.addEventListener('change', () => {
  if (applicationId.getAttribute('aria-invalid') === 'true') return;
  editingId = false;
  void save({ applicationId: applicationId.value.trim() });
});

void refresh();
setInterval(() => { void refresh(); }, 2000);
setInterval(tick, 500);
