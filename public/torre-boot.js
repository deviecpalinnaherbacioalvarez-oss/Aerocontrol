// Arranque del radar (externo para cumplir CSP sin 'unsafe-inline').
import('/surface-radar.js').catch(error => {
  console.error('No se pudo cargar el radar:', error);
  const notice = document.getElementById('notice');
  if (notice) {
    notice.textContent = 'No se pudo cargar el radar. Recarga la página.';
    notice.classList.add('visible');
  }
});
