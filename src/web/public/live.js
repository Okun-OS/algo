/* Live-Ansicht des Browserfensters eines Auftrags: zeichnet die übertragenen Bilder und leitet – nur für
 * die steuernde Person – Maus, Tastatur und eingefügten Text an genau diesen Tab weiter. */
(() => {
  'use strict';
  const root = document.querySelector('[data-live]');
  if (!root || root.dataset.liveBereit === '1') return;
  root.dataset.liveBereit = '1';

  const canvas = root.querySelector('canvas');
  const draw = canvas.getContext('2d');
  const status = root.querySelector('[data-live-status]');
  const urlText = root.querySelector('[data-live-url]');
  const sink = root.querySelector('[data-live-eingabe]');
  const dialog = root.querySelector('[data-live-dialog]');
  const wantsControl = root.dataset.steuert === '1';
  const mac = /Mac|iPhone|iPad/.test(navigator.platform || '');

  let socket = null;
  let mayControl = false;
  let ended = false;
  let attempts = 0;
  let reloadPlanned = false;

  // Die Seite lädt neu, wenn sich die Steuerung geändert hat – höchstens dreimal je Minute.
  const reload = (delay) => {
    if (reloadPlanned) return;
    reloadPlanned = true;
    const key = `okun-live:${root.dataset.live}`;
    let recent = [];
    try {
      recent = JSON.parse(window.sessionStorage.getItem(key) || '[]').filter((t) => Date.now() - t < 60000);
      if (recent.length >= 3) return;
      window.sessionStorage.setItem(key, JSON.stringify([...recent, Date.now()]));
    } catch {
      /* ohne Sitzungsspeicher: einmal neu laden */
    }
    window.setTimeout(() => window.location.reload(), delay);
  };

  const setState = (state, text) => {
    root.dataset.zustand = state;
    status.textContent = text;
  };

  const send = (message) => {
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };

  const paint = async (blob) => {
    try {
      const bitmap = await createImageBitmap(blob);
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
      }
      draw.drawImage(bitmap, 0, 0);
      bitmap.close();
      root.dataset.bild = String((Number(root.dataset.bild) || 0) + 1);
    } catch {
      /* unvollständiges Bild: das nächste folgt */
    }
  };

  const onState = (message) => {
    mayControl = message.darf === true;
    urlText.textContent = message.url || '–';
    if (mayControl) setState('steuert', 'Du steuerst dieses Fenster');
    else if (message.steuerung === 'user') setState('ansicht', 'Eine andere Person steuert dieses Fenster');
    else setState('ansicht', 'Der Agent steuert dieses Fenster');
    // Hat sich die Steuerung geändert (Rückgabe, neuer Übergabepunkt), zeigt die Seite neue Schaltflächen.
    if (root.dataset.wechsel === '1' && mayControl !== wantsControl) reload(1200);
  };

  const connect = () => {
    if (ended) return;
    const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
    socket = new WebSocket(`${scheme}://${window.location.host}/live/${encodeURIComponent(root.dataset.live)}`);
    socket.binaryType = 'blob';
    socket.addEventListener('open', () => {
      attempts = 0;
      setState('verbunden', 'Verbunden – das Bild wird geladen …');
    });
    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') {
        void paint(event.data);
        return;
      }
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.t === 'zustand') onState(message);
      else if (message.t === 'ende') {
        ended = true;
        setState('ende', message.grund || 'Die Ansicht wurde beendet.');
        reload(2500);
      } else if (message.t === 'gesperrt') setState('ansicht', 'Eingaben sind gesperrt – du steuerst dieses Fenster gerade nicht');
      else if (message.t === 'meldung') window.alert(String(message.text || ''));
      else if (message.t === 'dialog') openDialog(message);
      else if (message.t === 'dialog_zu' && dialog.open) dialog.close('extern');
    });
    socket.addEventListener('close', () => {
      mayControl = false;
      if (ended) return;
      attempts += 1;
      setState('getrennt', 'Verbindung getrennt – neuer Versuch …');
      window.setTimeout(connect, Math.min(5000, 500 * attempts));
    });
  };

  // Rückfragen der Seite (Hinweis, Bestätigung, Eingabe) beantwortet die steuernde Person hier.
  const openDialog = (message) => {
    const input = dialog.querySelector('[data-live-dialog-eingabe]');
    dialog.querySelector('[data-live-dialog-text]').textContent = String(message.text || '');
    input.hidden = message.art !== 'prompt';
    input.value = String(message.vorgabe || '');
    dialog.querySelector('[data-live-dialog-nein]').hidden = message.art === 'alert';
    if (!dialog.open) dialog.showModal();
  };
  dialog.addEventListener('close', () => {
    if (dialog.returnValue === 'extern') return;
    send({ t: 'dialog', annehmen: dialog.returnValue === 'ja', text: dialog.querySelector('[data-live-dialog-eingabe]').value });
    dialog.returnValue = '';
  });

  if (wantsControl && sink) {
    const mods = (event) => {
      let m = (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
      // AltGr (z. B. für @ und €) meldet sich als Strg+Alt: Das Zeichen zählt, nicht der Tastaturbefehl.
      if (event.getModifierState && event.getModifierState('AltGraph')) m &= ~3;
      // Auf dem Mac entspricht Cmd im entfernten Fenster der Strg-Taste.
      if (mac && m & 4 && !(m & 2)) m = (m & ~4) | 2;
      return m;
    };
    const point = (event) => {
      const rect = canvas.getBoundingClientRect();
      return { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
    };
    const BUTTON = ['links', 'mitte', 'rechts'];
    let lastMove = 0;
    let touch = null;

    sink.addEventListener('pointerdown', (event) => {
      sink.focus({ preventScroll: true });
      if (!mayControl) return;
      if (event.pointerType === 'touch') {
        touch = { x: event.clientX, y: event.clientY, moved: false, start: point(event) };
        return;
      }
      sink.setPointerCapture(event.pointerId);
      send({ t: 'maus', art: 'unten', ...point(event), taste: BUTTON[event.button] || 'links', tasten: event.buttons, klicks: Math.min(3, event.detail || 1), mods: mods(event) });
      event.preventDefault();
    });
    sink.addEventListener('pointerup', (event) => {
      if (!mayControl) return;
      if (event.pointerType === 'touch') {
        // Antippen ist ein Klick; Wischen hat bereits gerollt.
        if (touch && !touch.moved) {
          send({ t: 'maus', art: 'unten', ...touch.start, taste: 'links', tasten: 1, klicks: 1, mods: 0 });
          send({ t: 'maus', art: 'oben', ...touch.start, taste: 'links', tasten: 0, klicks: 1, mods: 0 });
        }
        touch = null;
        return;
      }
      send({ t: 'maus', art: 'oben', ...point(event), taste: BUTTON[event.button] || 'links', tasten: event.buttons, klicks: Math.min(3, event.detail || 1), mods: mods(event) });
      event.preventDefault();
    });
    sink.addEventListener('pointermove', (event) => {
      if (!mayControl) return;
      if (event.pointerType === 'touch') {
        if (!touch) return;
        const dx = touch.x - event.clientX;
        const dy = touch.y - event.clientY;
        if (Math.abs(dx) + Math.abs(dy) < 6 && !touch.moved) return;
        touch.moved = true;
        const scale = canvas.width / canvas.getBoundingClientRect().width;
        send({ t: 'rad', ...point(event), dx: dx * scale, dy: dy * scale, mods: 0 });
        touch.x = event.clientX;
        touch.y = event.clientY;
        return;
      }
      const now = performance.now();
      if (now - lastMove < 33) return;
      lastMove = now;
      send({ t: 'maus', art: 'bewegt', ...point(event), taste: event.buttons & 1 ? 'links' : 'keine', tasten: event.buttons, mods: mods(event) });
    });
    sink.addEventListener('pointercancel', () => {
      touch = null;
    });
    sink.addEventListener(
      'wheel',
      (event) => {
        if (!mayControl) return;
        event.preventDefault();
        const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1;
        send({ t: 'rad', ...point(event), dx: event.deltaX * unit, dy: event.deltaY * unit, mods: mods(event) });
      },
      { passive: false },
    );
    sink.addEventListener('contextmenu', (event) => event.preventDefault());

    const key = (art) => (event) => {
      if (!mayControl || event.isComposing) return;
      const m = mods(event);
      const command = m & 2 || m & 4;
      // Einfügen läuft über das Einfüge-Ereignis; Kopieren und Ausschneiden bleiben beim eigenen Browser.
      if (command && ['v', 'c', 'x'].includes(event.key.toLowerCase())) return;
      // Die Funktionstasten des eigenen Browsers bleiben frei (Neu laden, Vollbild, Entwicklerwerkzeuge, Fokus verlassen).
      if (['F5', 'F6', 'F11', 'F12'].includes(event.key)) return;
      if (event.key === 'Dead' || event.key === 'Process' || event.key === 'Unidentified') return;
      event.preventDefault();
      send({ t: 'taste', art, key: event.key, code: event.code, kc: event.keyCode, mods: m, wiederholt: event.repeat, ort: event.location });
    };
    sink.addEventListener('keydown', key('unten'));
    sink.addEventListener('keyup', key('oben'));
    sink.addEventListener('paste', (event) => {
      event.preventDefault();
      if (!mayControl) return;
      const text = event.clipboardData ? event.clipboardData.getData('text/plain') : '';
      if (text) send({ t: 'text', text });
    });
    // Eingabemethoden und Bildschirmtastaturen liefern Text über das Eingabefeld.
    const flush = () => {
      if (sink.value) {
        if (mayControl) send({ t: 'text', text: sink.value });
        sink.value = '';
      }
    };
    sink.addEventListener('compositionend', flush);
    sink.addEventListener('input', (event) => {
      if (!event.isComposing) flush();
    });
    sink.addEventListener('copy', (event) => event.preventDefault());
    sink.addEventListener('cut', (event) => event.preventDefault());

    for (const button of root.querySelectorAll('[data-live-nav]')) {
      button.addEventListener('click', () => send({ t: 'nav', aktion: button.getAttribute('data-live-nav') }));
    }
    const address = root.querySelector('[data-live-adresse]');
    if (address) {
      address.addEventListener('submit', (event) => {
        event.preventDefault();
        const input = address.querySelector('input');
        if (input.value.trim()) send({ t: 'nav', aktion: 'adresse', url: input.value.trim() });
        input.value = '';
      });
    }
  }

  connect();
})();
