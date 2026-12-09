/* OKUN Intelligence – kleine Helfer der Oberfläche. Alle Abläufe funktionieren auch ohne dieses Skript
 * (Formulare und Links); es ergänzt Rückfragen, das Einlesen von Dateien und das Nachladen von Ständen. */
(() => {
  'use strict';

  // Rückfrage vor folgenreichen Aktionen.
  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-bestaetigen]') : null;
    if (target && !window.confirm(target.getAttribute('data-bestaetigen') || 'Wirklich ausführen?')) event.preventDefault();
  });

  // Doppeltes Absenden verhindern: Nach dem ersten Absenden sind die Knöpfe des Formulars gesperrt.
  document.addEventListener('submit', (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || form.method.toLowerCase() !== 'post') return;
    if (form.dataset.gesendet === '1') {
      event.preventDefault();
      return;
    }
    form.dataset.gesendet = '1';
    window.setTimeout(() => {
      for (const button of form.querySelectorAll('button')) button.disabled = true;
    }, 0);
  });
  // Nach „Zurück“ im Browser sind die Formulare wieder benutzbar.
  window.addEventListener('pageshow', () => {
    for (const form of document.querySelectorAll('form[data-gesendet]')) {
      delete form.dataset.gesendet;
      for (const button of form.querySelectorAll('button')) button.disabled = false;
    }
  });

  // Datei auswählen statt Inhalt einfügen: Der Inhalt landet im zugehörigen Textfeld.
  for (const input of document.querySelectorAll('input[type="file"][data-ziel]')) {
    input.addEventListener('change', () => {
      const file = input.files && input.files[0];
      const field = document.getElementById(input.getAttribute('data-ziel') || '');
      if (!file || !(field instanceof HTMLTextAreaElement)) return;
      if (file.size > 5 * 1024 * 1024) {
        window.alert('Die Datei ist größer als 5 MB. Bitte in kleinere Dateien aufteilen.');
        input.value = '';
        return;
      }
      file.text().then((text) => {
        field.value = text;
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
    });
  }

  // Stand eines laufenden Vorgangs nachladen, ohne Eingaben zu stören.
  const live = document.querySelector('[data-aktualisieren][id]');
  if (live) {
    const seconds = Math.max(2, Number(live.getAttribute('data-aktualisieren')) || 5);
    let stopped = false;
    const refresh = async () => {
      if (stopped || document.hidden) return;
      const current = document.getElementById(live.id);
      if (!current) return;
      // Während jemand in einem Feld des Bereichs tippt, bleibt der Bereich unverändert.
      if (current.contains(document.activeElement) && document.activeElement !== document.body) return;
      try {
        const response = await fetch(window.location.href, { credentials: 'same-origin', headers: { 'x-okun-hintergrund': '1' }, cache: 'no-store' });
        if (response.redirected || !response.ok) {
          stopped = true;
          return;
        }
        const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
        const next = doc.getElementById(live.id);
        const now = document.getElementById(live.id);
        if (!next || !now) return;
        if (next.innerHTML !== now.innerHTML) now.replaceWith(document.importNode(next, true));
        if (!next.hasAttribute('data-aktualisieren')) stopped = true;
      } catch {
        /* Netzfehler: beim nächsten Takt erneut */
      }
    };
    window.setInterval(refresh, seconds * 1000);
  }
})();
