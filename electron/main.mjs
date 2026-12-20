/**
 * Sage for Windows: the same app, on the desktop, with nothing to host.
 *
 * The renderer is the normal SAGE page served by the normal Node server — the
 * main process picks a free loopback port, imports server.mjs, waits for it to
 * answer, then points a window at it. No remote origin, no CORS, and the
 * gateway key lives in the same localStorage the browser build uses.
 */
import { app, BrowserWindow, desktopCapturer, screen, session, shell } from 'electron';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const ABOUT_URL = 'https://sage.innotel.tech/about';
let serverPort = 0;

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitForServer(port, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return true;
    } catch {
      /* still starting */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

async function startServer() {
  serverPort = await freePort();
  // server.mjs reads PORT at import time; .env is absent in the packaged app, so
  // this stays a plain-HTTP loopback server with no certificate to find.
  process.env.PORT = String(serverPort);
  process.env.SAGE_DESKTOP = '1';
  await import(pathToFileURL(path.join(root, 'server.mjs')).href);
  const ready = await waitForServer(serverPort);
  if (!ready) throw new Error(`SAGE server did not answer on ${serverPort}`);
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 900,
    minWidth: 900,
    minHeight: 640,
    backgroundColor: '#080b12',
    title: 'Sage',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Chromium throttles timers in an occluded or minimised window. The frame
      // sampler is a timer, so without this the lecture stops being captured the
      // moment another application takes the screen.
      backgroundThrottling: false,
    },
  });

  // The About page is the landing tree, which the packaged build does not carry,
  // and a marketing page belongs in the reader's own browser rather than in a
  // second app window. Everything else on the loopback origin stays in-app.
  const aboutPattern = /^http:\/\/127\.0\.0\.1:\d+\/about(?:[\/?#].*)?$/;
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (aboutPattern.test(url)) {
      shell.openExternal(ABOUT_URL).catch(() => {});
      return { action: 'deny' };
    }
    if (url.startsWith(`http://127.0.0.1:${serverPort}`)) return { action: 'allow' };
    shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });

  // An About link that navigates in place (a middle click, a page that does not
  // ask for a new window) is the same request: it leaves for the browser too.
  win.webContents.on('will-navigate', (event, url) => {
    if (!aboutPattern.test(url)) return;
    event.preventDefault();
    shell.openExternal(ABOUT_URL).catch(() => {});
  });

  win.loadURL(`http://127.0.0.1:${serverPort}/`);
  return win;
}

app.whenReady().then(async () => {
  // Watch captures the screen. Chromium would otherwise show a picker that only
  // exists in a browser; on the desktop app, share a whole screen directly so
  // the lecture keeps being sampled after you switch to another window. The
  // sound that comes with it is the system output (WASAPI loopback on Windows),
  // so an audiobook, video or podcast playing in another app is read as well.
  session.defaultSession.setDisplayMediaRequestHandler(
    (request, callback) => {
      let answered = false;
      const reply = (streams) => {
        if (answered) return;
        answered = true;
        // The request can be cancelled while the sources are listed; Electron
        // throws if the callback is called after that.
        try {
          callback(streams);
        } catch {
          /* request already gone */
        }
      };
      desktopCapturer
        .getSources({ types: ['screen'] })
        .then((sources) => {
          if (!sources.length) return reply({});
          // Match the primary display by its id, so a multi-monitor desktop shares
          // the screen the app is on rather than whichever source comes first.
          let primaryId = '';
          try {
            primaryId = String(screen.getPrimaryDisplay().id);
          } catch {
            /* no display metadata */
          }
          const primary =
            sources.find((source) => String(source.display_id) === primaryId) ||
            sources.find((source) => source.id.startsWith('screen:')) ||
            sources[0];
          const streams = { video: primary };
          // Loopback carries what the other app is playing. Without it the share
          // had no sound, so Watch heard the picture and nothing else.
          if (request.audioRequested && process.platform === 'win32') streams.audio = 'loopback';
          reply(streams);
        })
        .catch(() => reply({}));
    },
    // The OS picker lets you choose a single window, and a window capture pauses
    // as soon as that window is not in front — which is exactly when a lecture
    // needs watching. Answering the request ourselves always shares the desktop.
    { useSystemPicker: false },
  );

  try {
    await startServer();
  } catch (error) {
    // A window with the error beats a silent exit with no explanation.
    const win = new BrowserWindow({ width: 720, height: 320, backgroundColor: '#080b12' });
    win.loadURL(
      'data:text/html;charset=utf-8,' +
        encodeURIComponent(
          `<body style="font:14px system-ui;background:#080b12;color:#e8eef8;padding:24px">
             <h2 style="margin:0 0 8px">Sage could not start</h2>
             <p style="color:#8b9ab3">${String(error && error.message ? error.message : error)}</p>
           </body>`,
        ),
    );
    return;
  }

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
