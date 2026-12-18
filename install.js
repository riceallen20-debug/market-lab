const installButton = document.getElementById('installApp');
const installStatus = document.getElementById('installStatus');
let installPrompt;
if (matchMedia('(display-mode: standalone)').matches) installButton.hidden = true;
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  installPrompt = event;
});
window.addEventListener('appinstalled', () => {
  installButton.hidden = true;
  installStatus.hidden = true;
});
installButton.addEventListener('click', async () => {
  if (installPrompt) {
    const prompt = installPrompt;
    installPrompt = null;
    try { await prompt.prompt(); return; } catch {}
  }
  installStatus.hidden = false;
  installStatus.textContent = 'In Chrome on Android, open the menu and choose Install app or Add to Home screen, then choose Install if prompted.';
});
