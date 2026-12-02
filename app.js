'use strict';

// Class order must match the training run (alphabetical folder names).
const CLASSES = ['Aom', 'Chornic', 'Earwax', 'Normal', 'OtitExterna', 'tympanoskleros'];
const LABELS = {
  Aom: 'Acute otitis media',
  Chornic: 'Chronic otitis media',
  Earwax: 'Earwax blocking the view',
  Normal: 'Normal eardrum',
  OtitExterna: 'Otitis externa (outer ear)',
  tympanoskleros: 'Tympanosclerosis (scarring)'
};
const NORMAL_THRESHOLD = 0.6; // "no signs" is only said when Normal wins with at least this confidence
const SIZE = 224;
const CROP = 0.7;             // training used the central 350 of 500 px
const DEFAULT_EMAIL_SUBJECT = 'Ear photo for review';
const DEFAULT_EMAIL_CONTENT =
  'Hello Doctor,\n\n' +
  'I took an otoscope photo of my ear using the Ear Check app, and it suggested having a doctor take a look. The photo is attached to this email.\n\n' +
  'Could you please review it and let me know if I should schedule an appointment?\n\n' +
  'Thank you.';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const SIMULATED_SEND_MS = 650;

const $ = (id) => document.getElementById(id);
const ring = $('ring'), view = $('view'), statusEl = $('status');
const btnCamera = $('btnCamera'), btnLibrary = $('btnLibrary');
const resultEl = $('result'), details = $('details'), bars = $('bars');
const btnOpenMail = $('btnOpenMail'), mailCard = $('mailCard'), mailForm = $('mailForm');
const btnCloseMail = $('btnCloseMail'), btnCancelMail = $('btnCancelMail');
const btnSendMail = $('btnSendMail'), btnSendAgain = $('btnSendAgain');
const mailThumb = $('mailThumb'), mailFileName = $('mailFileName'), mailFileSub = $('mailFileSub');
const mailFrom = $('mailFrom'), mailTo = $('mailTo'), mailSubject = $('mailSubject'), mailContent = $('mailContent');
const errFrom = $('errFrom'), errTo = $('errTo'), errSubject = $('errSubject'), errContent = $('errContent');
const mailSent = $('mailSent'), mailSentText = $('mailSentText');

let session = null;
let currentPhoto = null;
let sendTimer = null;

function setStatus(text, isError) {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', !!isError);
}

function verdict(probs) {
  let top = 0;
  for (let i = 1; i < probs.length; i++) if (probs[i] > probs[top]) top = i;
  const name = CLASSES[top], p = probs[top];

  if (name === 'Normal' && p >= NORMAL_THRESHOLD) {
    return { level: 'ok', title: 'No signs of an ear problem detected',
      text: 'This is not a diagnosis. If you have pain, discharge or hearing loss, see a doctor anyway.' };
  }
  if (name === 'Aom' || name === 'Chornic' || name === 'OtitExterna') {
    return { level: 'doctor', title: 'See a doctor',
      text: 'The photo looks like signs of an ear infection. Show the photo to a doctor.' };
  }
  if (name === 'Earwax') {
    return { level: 'retake', title: 'View blocked. Clean the ear and retake',
      text: 'Earwax is covering the eardrum, so it cannot be assessed. Retake the photo after the ear is cleaned.' };
  }
  if (name === 'tympanoskleros') {
    return { level: 'watch', title: 'Keep an eye on it',
      text: 'The photo shows scar-like changes on the eardrum. Mention it at your next doctor visit.' };
  }
  return { level: 'watch', title: 'Not sure. Retake the photo',
    text: 'The result is unclear. Retake the photo, and see a doctor if there is pain, discharge or hearing loss.' };
}

// Central square crop that matches how the training images were cut, then shrink in halving steps.
function toInputCanvas(img) {
  const w = img.naturalWidth, h = img.naturalHeight;
  const side = Math.min(w, h) * CROP;
  const sx = (w - side) / 2, sy = (h - side) / 2;
  let size = Math.round(side);
  let c = document.createElement('canvas');
  c.width = c.height = size;
  let g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, sx, sy, side, side, 0, 0, size, size);
  while (size >= SIZE * 2) {
    const n = Math.floor(size / 2);
    const c2 = document.createElement('canvas');
    c2.width = c2.height = n;
    const g2 = c2.getContext('2d');
    g2.imageSmoothingQuality = 'high';
    g2.drawImage(c, 0, 0, size, size, 0, 0, n, n);
    c = c2; size = n;
  }
  const out = document.createElement('canvas');
  out.width = out.height = SIZE;
  const go = out.getContext('2d');
  go.imageSmoothingQuality = 'high';
  go.drawImage(c, 0, 0, size, size, 0, 0, SIZE, SIZE);
  return out;
}

function toTensor(canvas) {
  const d = canvas.getContext('2d').getImageData(0, 0, SIZE, SIZE).data;
  const f = new Float32Array(SIZE * SIZE * 3);
  for (let i = 0, j = 0; i < d.length; i += 4) {
    f[j++] = d[i]; f[j++] = d[i + 1]; f[j++] = d[i + 2]; // raw 0-255 RGB, the model normalises inside
  }
  return new ort.Tensor('float32', f, [1, SIZE, SIZE, 3]);
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return 'Photo attached';
  if (bytes < 1024) return bytes + ' B · Attached';
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB · Attached';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB · Attached';
}

function setFieldError(input, errEl, message) {
  errEl.textContent = message || '';
  input.setAttribute('aria-invalid', message ? 'true' : 'false');
}

function clearMailErrors() {
  setFieldError(mailFrom, errFrom, '');
  setFieldError(mailTo, errTo, '');
  setFieldError(mailSubject, errSubject, '');
  setFieldError(mailContent, errContent, '');
}

function setMailBusy(busy) {
  btnSendMail.disabled = busy;
  btnSendMail.textContent = busy ? 'Sending…' : 'Send';
  btnSendMail.setAttribute('aria-busy', busy ? 'true' : 'false');
  mailFrom.disabled = mailTo.disabled = mailSubject.disabled = mailContent.disabled = busy;
}

function resetMailUI() {
  if (sendTimer) {
    clearTimeout(sendTimer);
    sendTimer = null;
  }
  setMailBusy(false);
  clearMailErrors();
  mailFrom.value = '';
  mailTo.value = '';
  mailSubject.value = DEFAULT_EMAIL_SUBJECT;
  mailContent.value = DEFAULT_EMAIL_CONTENT;
  mailForm.hidden = false;
  mailSent.hidden = true;
  mailCard.hidden = true;
  btnOpenMail.hidden = true;
}

function openMailForm() {
  if (sendTimer) {
    clearTimeout(sendTimer);
    sendTimer = null;
  }
  setMailBusy(false);
  clearMailErrors();
  if (!mailSubject.value.trim()) mailSubject.value = DEFAULT_EMAIL_SUBJECT;
  if (!mailContent.value.trim()) mailContent.value = DEFAULT_EMAIL_CONTENT;
  mailForm.hidden = false;
  mailSent.hidden = true;
  mailCard.hidden = false;
  btnOpenMail.hidden = true;
  mailCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  (mailFrom.value.trim() ? mailTo : mailFrom).focus();
}

function closeMailForm() {
  if (sendTimer) {
    clearTimeout(sendTimer);
    sendTimer = null;
  }
  setMailBusy(false);
  mailCard.hidden = true;
  if (resultEl.classList.contains('doctor') || resultEl.classList.contains('watch')) {
    btnOpenMail.hidden = false;
  }
}

function render(probs) {
  const v = verdict(probs);
  resultEl.className = 'result show ' + v.level;
  $('rTitle').textContent = v.title;
  $('rText').textContent = v.text;

  const shouldOfferEmail = v.level === 'doctor' || v.level === 'watch';
  if (shouldOfferEmail && currentPhoto) {
    mailThumb.src = currentPhoto.thumbUrl;
    mailFileName.textContent = currentPhoto.name;
    mailFileSub.textContent = formatBytes(currentPhoto.size);
    btnOpenMail.hidden = false;
  } else {
    btnOpenMail.hidden = true;
    mailCard.hidden = true;
  }

  const order = CLASSES.map((_, i) => i).sort((a, b) => probs[b] - probs[a]);
  bars.innerHTML = '';
  for (const i of order) {
    const pct = Math.round(probs[i] * 100);
    const row = document.createElement('div');
    row.className = 'row';
    const label = document.createElement('div');
    label.textContent = LABELS[CLASSES[i]];
    const track = document.createElement('div');
    track.className = 'track';
    const fill = document.createElement('div');
    fill.className = 'fill';
    fill.style.width = pct + '%';
    track.appendChild(fill);
    const num = document.createElement('div');
    num.className = 'pct';
    num.textContent = pct + '%';
    row.append(label, track, num);
    bars.appendChild(row);
  }
  details.hidden = false;
}

async function analyse(file) {
  if (!file || !session) return;
  currentPhoto = null;
  resetMailUI();
  resultEl.className = 'result';
  details.hidden = true;
  details.open = false;
  setStatus('Analysing…');
  ring.classList.add('busy');
  btnCamera.disabled = btnLibrary.disabled = true;

  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();

    const canvas = toInputCanvas(img);
    view.getContext('2d').drawImage(canvas, 0, 0);
    ring.classList.add('has-photo');
    currentPhoto = {
      name: file.name || 'ear-photo.jpg',
      size: file.size || 0,
      thumbUrl: canvas.toDataURL('image/jpeg', 0.85)
    };

    const feeds = {};
    feeds[session.inputNames[0]] = toTensor(canvas);
    const out = await session.run(feeds);
    const probs = Array.from(out[session.outputNames[0]].data);
    render(probs);
    setStatus('');
  } catch (e) {
    console.error(e);
    setStatus('Could not analyse this photo: ' + (e && e.message ? e.message : e), true);
  } finally {
    URL.revokeObjectURL(url);
    ring.classList.remove('busy');
    btnCamera.disabled = btnLibrary.disabled = false;
  }
}

async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('Service worker not registered', e));
  }
  try {
    ort.env.wasm.wasmPaths = new URL('./ort/', location.href).href; // absolute, otherwise it resolves relative to the ort script itself
    ort.env.wasm.numThreads = 1; // multi-threading needs cross-origin isolation, which static hosting lacks
    session = await ort.InferenceSession.create('./ear.onnx', { executionProviders: ['wasm'] });
    setStatus('Ready. Works offline.');
    btnCamera.disabled = btnLibrary.disabled = false;
  } catch (e) {
    console.error(e);
    setStatus('Could not load the model: ' + (e && e.message ? e.message : e), true);
  }
}

btnCamera.addEventListener('click', () => $('inCamera').click());
btnLibrary.addEventListener('click', () => $('inLibrary').click());
for (const id of ['inCamera', 'inLibrary']) {
  $(id).addEventListener('change', (ev) => {
    const f = ev.target.files && ev.target.files[0];
    ev.target.value = ''; // allow choosing the same file again
    analyse(f);
  });
}

btnOpenMail.addEventListener('click', openMailForm);
btnCloseMail.addEventListener('click', closeMailForm);
btnCancelMail.addEventListener('click', closeMailForm);
btnSendAgain.addEventListener('click', () => {
  clearMailErrors();
  mailSent.hidden = true;
  mailForm.hidden = false;
  mailTo.focus();
  mailTo.select();
});

for (const [input, errEl] of [
  [mailFrom, errFrom],
  [mailTo, errTo],
  [mailSubject, errSubject],
  [mailContent, errContent]
]) {
  input.addEventListener('input', () => {
    if (errEl.textContent) setFieldError(input, errEl, '');
  });
}

mailForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  if (sendTimer) return;

  const from = mailFrom.value.trim();
  const to = mailTo.value.trim();
  const subject = mailSubject.value.trim();
  const content = mailContent.value.trim();

  let firstInvalid = null;
  const check = (input, errEl, msg) => {
    setFieldError(input, errEl, msg);
    if (msg && !firstInvalid) firstInvalid = input;
  };

  check(mailFrom, errFrom, !from ? 'Enter your email address.' : (!EMAIL_RE.test(from) ? 'Enter a valid email address.' : ''));
  check(mailTo, errTo, !to ? "Enter the doctor's email address." : (!EMAIL_RE.test(to) ? 'Enter a valid email address.' : ''));
  check(mailSubject, errSubject, !subject ? 'Enter a subject.' : '');
  check(mailContent, errContent, !content ? 'Enter message content.' : '');

  if (firstInvalid) {
    firstInvalid.focus();
    return;
  }

  setMailBusy(true);
  sendTimer = setTimeout(() => {
    sendTimer = null;
    setMailBusy(false);
    mailForm.hidden = true;
    mailSentText.textContent =
      `Your ear photo (${currentPhoto ? currentPhoto.name : 'ear-photo.jpg'}) and message "${subject}" were sent to ${to} from ${from}.`;
    mailSent.hidden = false;
    mailCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, SIMULATED_SEND_MS);
});

resetMailUI();
init();
