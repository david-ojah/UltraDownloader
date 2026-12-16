const statusPill = document.getElementById('statusPill');
const statusText = document.getElementById('statusText');
const appVersionText = document.getElementById('appVersionText');
const refreshBtn = document.getElementById('refreshBtn');
const addForm = document.getElementById('addForm');
const urlInput = document.getElementById('urlInput');
const sendBtn = document.getElementById('sendBtn');
const feedback = document.getElementById('feedback');

function showFeedback(msg, isError) {
  feedback.textContent = msg;
  feedback.className = 'feedback ' + (isError ? 'err' : 'ok');
  feedback.hidden = false;
}

async function checkStatus() {
  statusPill.className = 'status-pill';
  statusText.textContent = 'Checking…';
  try {
    const res = await browser.runtime.sendMessage({ type: 'ud:status' });
    if (res && res.connected) {
      statusPill.className = 'status-pill connected';
      statusText.textContent = 'Connected';
      appVersionText.textContent = res.version ? `App v${res.version}` : 'Bridge ready';
      sendBtn.disabled = false;
    } else {
      statusPill.className = 'status-pill offline';
      statusText.textContent = 'Offline';
      appVersionText.textContent = 'App not running';
      sendBtn.disabled = false;
    }
  } catch {
    statusPill.className = 'status-pill offline';
    statusText.textContent = 'Offline';
    appVersionText.textContent = 'Bridge unavailable';
  }
}

refreshBtn.addEventListener('click', checkStatus);

addForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = urlInput.value.trim();
  if (!url) {
    showFeedback('Paste an HTTP(S) URL or magnet link first.', true);
    urlInput.focus();
    return;
  }
  sendBtn.disabled = true;
  sendBtn.textContent = 'Sending…';
  feedback.hidden = true;
  try {
    const res = await browser.runtime.sendMessage({ type: 'ud:add', url });
    if (res && res.ok) {
      urlInput.value = '';
      showFeedback('Added to Ultra Downloader queue.', false);
    } else if (res && res.reason === 'not-running') {
      showFeedback('Ultra Downloader is not running. Start the desktop app first.', true);
    } else {
      showFeedback('Ultra Downloader could not accept this link.', true);
    }
  } catch {
    showFeedback('Could not reach the background extension service.', true);
  } finally {
    sendBtn.disabled = false;
    sendBtn.textContent = 'Add to Ultra Downloader';
  }
});

checkStatus();
