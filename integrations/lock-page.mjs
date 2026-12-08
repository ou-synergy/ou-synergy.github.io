// Password lock for one built page.
//
// After `astro build`, this encrypts the page's HTML with AES-GCM, using a key
// made from the password with PBKDF2. The published file holds only the
// encrypted page, the page header, and a password box. The browser decrypts
// the page when the right password is entered and keeps the key in
// localStorage, so a reader enters it once per device.
//
// The password comes from an environment variable at build time. In GitHub
// Actions it is a repository secret (see .github/workflows/deploy.yml). A
// build in CI without the password fails, so the page is never published
// unlocked by mistake. A local build without it leaves the page open, and
// `npm run dev` never locks anything.
//
// The encrypted page is public, so anyone can try passwords against it
// offline. Use a long password, such as four or five random words.

import { readFile, writeFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';

const ITERATIONS = 600_000;

/**
 * @param {{ page: string, passwordVar: string, salt: string }} options
 *   page: the page's path without slashes, e.g. "deadlines".
 *   passwordVar: the environment variable that holds the password.
 *   salt: a fixed string unique to this site and page. Changing it signs
 *   every reader out.
 * @returns {import('astro').AstroIntegration}
 */
export default function lockPage({ page, passwordVar, salt }) {
  return {
    name: 'lock-page',
    hooks: {
      'astro:build:done': async ({ dir, logger }) => {
        const password = process.env[passwordVar];
        if (!password) {
          if (process.env.CI) {
            throw new Error(
              `${passwordVar} is not set, so /${page}/ would be published without its password. ` +
                'Add it as a repository secret (Settings > Secrets and variables > Actions).',
            );
          }
          logger.warn(`${passwordVar} is not set, so /${page}/ is left unlocked in this local build.`);
          return;
        }

        const file = new URL(`${page}/index.html`, dir);
        const html = await readFile(file, 'utf8');
        await writeFile(file, lockedShell(html, await encrypt(html, password, salt)));
        logger.info(`Locked /${page}/ with the password in ${passwordVar}.`);
      },
    },
  };
}

async function encrypt(text, password, salt) {
  const { subtle } = webcrypto;
  const encoder = new TextEncoder();
  const base = await subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, [
    'deriveKey',
  ]);
  const key = await subtle.deriveKey(
    { name: 'PBKDF2', salt: encoder.encode(salt), iterations: ITERATIONS, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const data = await subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(text));
  const b64 = (bytes) => Buffer.from(bytes).toString('base64');
  return { salt, iterations: ITERATIONS, iv: b64(iv), data: b64(new Uint8Array(data)) };
}

// The page as published: the same head, header, and footer, with the main
// content swapped for the page's opening section and a password box. The
// page's own module scripts are left out, because the full page loads them
// after it is decrypted, and a module only runs once per window.
function lockedShell(html, payload) {
  const main = html.match(/<main\b[^>]*>([\s\S]*)<\/main>/);
  if (!main) throw new Error('lock-page: the built page has no <main> element.');
  const intro = main[1].match(/<section\b[^>]*>[\s\S]*?<\/section>/)?.[0] ?? '';

  return html
    .replace(main[1], () => intro + FORM)
    .replace(/<script\b[^>]*type="module"[^>]*>[\s\S]*?<\/script>/g, '')
    .replace('</head>', () => '<meta name="robots" content="noindex">\n</head>')
    .replace('</body>', () => `<script>${unlockScript(payload)}</script>\n</body>`);
}

const FORM = `
<section style="max-width: 860px">
  <form data-unlock hidden>
    <label for="page-password" class="label">This page is for lab members. Enter the lab password to open it.</label>
    <div style="display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px">
      <input id="page-password" type="password" autocomplete="current-password" required
        style="min-width: 16rem; border: 0.5px solid var(--color-hairline); border-radius: 999px; padding: 7px 16px; background: transparent; color: var(--color-text-primary); font: inherit; font-size: 15px">
      <button type="submit"
        style="border-radius: 999px; padding: 7px 18px; background: var(--color-text-primary); color: var(--color-page); font-size: 15px">Open</button>
    </div>
    <p data-unlock-error hidden style="margin-top: 12px; font-size: 15px; color: var(--color-text-secondary)">That password did not work.</p>
  </form>
  <noscript><p style="font-size: 15px; color: var(--color-text-secondary)">Turn on JavaScript to open this page.</p></noscript>
</section>
`;

// Runs in the browser as a classic script. Plain JavaScript, no imports.
function unlockScript(payload) {
  return `
(function () {
  var p = ${JSON.stringify(payload)};
  var STORE = 'page-key:' + location.pathname;
  var form = document.querySelector('[data-unlock]');
  var input = document.getElementById('page-password');
  var error = document.querySelector('[data-unlock-error]');
  var subtle = window.crypto && window.crypto.subtle;

  function bytes(b64) {
    return Uint8Array.from(atob(b64), function (c) { return c.charCodeAt(0); });
  }
  function toB64(buffer) {
    return btoa(String.fromCharCode.apply(null, new Uint8Array(buffer)));
  }

  // Replace this document with the decrypted page. Throws on a wrong key.
  function open(key) {
    return subtle.decrypt({ name: 'AES-GCM', iv: bytes(p.iv) }, key, bytes(p.data)).then(function (plain) {
      var html = new TextDecoder().decode(plain);
      return function () { document.open(); document.write(html); document.close(); };
    });
  }

  // The theme button still works while the page is locked.
  document.querySelectorAll('[data-theme-toggle]').forEach(function (button) {
    button.addEventListener('click', function () {
      var next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('theme', next); } catch (e) {}
    });
  });

  function showForm() {
    form.hidden = false;
    input.focus();
  }

  if (!subtle) {
    showForm();
    error.textContent = 'This browser cannot open the page. Try a current version of Chrome, Firefox, Safari, or Edge.';
    error.hidden = false;
    return;
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    error.hidden = true;
    var encoder = new TextEncoder();
    subtle.importKey('raw', encoder.encode(input.value), 'PBKDF2', false, ['deriveKey'])
      .then(function (base) {
        return subtle.deriveKey(
          { name: 'PBKDF2', salt: encoder.encode(p.salt), iterations: p.iterations, hash: 'SHA-256' },
          base, { name: 'AES-GCM', length: 256 }, true, ['decrypt']);
      })
      .then(function (key) {
        return open(key).then(function (show) {
          return subtle.exportKey('raw', key).then(function (raw) {
            try { localStorage.setItem(STORE, toB64(raw)); } catch (e) {}
            show();
          });
        });
      })
      .catch(function () {
        error.textContent = 'That password did not work.';
        error.hidden = false;
        input.select();
      });
  });

  // A reader who has opened the page before on this device has the key saved.
  var saved = null;
  try { saved = localStorage.getItem(STORE); } catch (e) {}
  if (!saved) { showForm(); return; }
  subtle.importKey('raw', bytes(saved), 'AES-GCM', false, ['decrypt'])
    .then(open)
    .then(function (show) { show(); })
    .catch(function () {
      try { localStorage.removeItem(STORE); } catch (e) {}
      showForm();
    });
})();
`;
}
