const $ = (id) => document.getElementById(id);
let current = null;
let pollTimer = null;
let sessionRetrieved = false;
const startButton = $('start');
function show(el, yes = true) { el.classList.toggle('hidden', !yes); }
function setStatus(value) { $('status').textContent = value.toUpperCase(); }
function setBusy(busy) { startButton.disabled = busy; startButton.innerHTML = busy ? 'Starting secure connection…' : 'Generate pairing code <span>↗</span>'; }
function authHeaders() { return { Authorization: `Bearer ${current.token}` }; }
async function api(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { ...(options.headers || {}), ...(current ? authHeaders() : {}) }, cache: 'no-store' });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Request failed.');
  return data;
}
function stopPolling() { if (pollTimer) clearInterval(pollTimer); pollTimer = null; }
function reset() { stopPolling(); current = null; sessionRetrieved = false; show($('result'), false); show($('sessionText'), false); show($('copySession'), false); show($('sessionBox'), false); show($('newPair'), false); show($('codeBox'), false); show($('qrBox'), false); setBusy(false); }
startButton.addEventListener('click', async () => {
  const phone = $('phone').value.trim();
  if (!phone) { $('phone').focus(); return; }
  setBusy(true); show($('result')); show($('codeBox'), false); show($('qrBox'), false); show($('sessionBox'), false); show($('newPair'), false);
  $('resultTitle').textContent = 'Preparing your connection'; $('resultText').textContent = 'Contacting WhatsApp securely. This can take a few seconds.'; setStatus('Starting');
  try {
    const response = await fetch('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone }) });
    const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Could not start pairing.');
    current = { id: data.id, token: data.token }; setBusy(false); pollTimer = setInterval(checkStatus, 2500); await checkStatus();
  } catch (err) { setBusy(false); $('resultTitle').textContent = 'Connection could not start'; $('resultText').textContent = err.message; setStatus('Error'); show($('newPair')); }
});
async function checkStatus() {
  if (!current) return;
  try {
    const data = await api(`/api/pair/${current.id}`); setStatus(data.status);
    if (data.status === 'starting') { $('resultTitle').textContent = 'Preparing your connection'; $('resultText').textContent = 'Contacting WhatsApp securely. This can take a few seconds.'; }
    if (data.status === 'waiting') { $('resultTitle').textContent = 'Enter your pairing code'; $('resultText').textContent = 'On your phone, open WhatsApp → Linked Devices → Link a device → Link with phone number instead.'; $('pairCode').textContent = data.code || '----'; show($('codeBox')); show($('qrBox'), false); }
    if (data.status === 'qr') { $('resultTitle').textContent = 'Scan to connect'; $('resultText').textContent = data.error || 'Open WhatsApp → Linked Devices → Link a device and scan this QR code.'; show($('qrBox'), !!data.qr); if (data.qr) $('qrImage').src = data.qr; show($('codeBox'), false); }
    if (data.status === 'connected') { $('resultTitle').textContent = 'WhatsApp linked'; $('resultText').textContent = 'Your connection is confirmed. Preparing your portable SAGE1 session…'; show($('codeBox'), false); show($('qrBox'), false); }
    if (data.status === 'ready') { stopPolling(); $('resultTitle').textContent = 'Connection complete'; $('resultText').textContent = 'Your secure session is ready to retrieve.'; show($('codeBox'), false); show($('qrBox'), false); show($('sessionBox')); }
    if (data.status === 'error') { stopPolling(); $('resultTitle').textContent = 'Pairing interrupted'; $('resultText').textContent = data.error || 'The connection could not be completed.'; show($('newPair')); }
    if (data.expiresInSeconds <= 0) { stopPolling(); $('resultText').textContent = 'This pairing request expired. Start a new connection.'; show($('newPair')); }
  } catch (err) { stopPolling(); $('resultTitle').textContent = 'Connection expired'; $('resultText').textContent = err.message; setStatus('Expired'); show($('newPair')); }
}
$('copyCode').addEventListener('click', async () => { try { await navigator.clipboard.writeText($('pairCode').textContent.replace(/-/g, '')); $('copyCode').textContent = 'Copied'; } catch { $('copyCode').textContent = 'Select code to copy'; } });
$('getSession').addEventListener('click', async () => {
  if (!current || sessionRetrieved) return;
  $('getSession').disabled = true; $('getSession').textContent = 'Preparing session…';
  try { const data = await api(`/api/pair/${current.id}/session`, { method: 'POST' }); sessionRetrieved = true; $('sessionText').value = data.session; show($('sessionText')); show($('copySession')); $('getSession').textContent = 'Session revealed'; $('getSession').classList.add('hidden'); }
  catch (err) { $('getSession').disabled = false; $('getSession').textContent = 'Reveal my session'; $('resultText').textContent = err.message; }
});
$('copySession').addEventListener('click', async () => { try { await navigator.clipboard.writeText($('sessionText').value); $('copySession').textContent = 'Copied — keep it private'; } catch { $('sessionText').focus(); $('sessionText').select(); $('copySession').textContent = 'Long-press the selected session to copy'; } });
$('newPair').addEventListener('click', reset);
