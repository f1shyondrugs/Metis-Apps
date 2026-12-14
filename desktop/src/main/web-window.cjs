const { app, BrowserWindow, WebContentsView, Menu, shell, dialog, net } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const ROOT = path.join(__dirname, '../..');
const { normalizeServer, sameOrigin, externalUrl } = require(path.join(ROOT, 'policy.cjs'));
const APP_ID = process.env.METIS_DESKTOP_TEST_DATA ? 'ai.metis.desktop.test' : 'ai.metis.desktop';
const { registerWebPermissions } = require('./web-permissions.cjs');
const { verifyMetisServer } = require('./server-verification.cjs');

const shellPath = path.join(ROOT, 'ui', 'index.html');
const shellUrl = pathToFileURL(shellPath).href;

async function createDesktopWindow({ recentServers, registerHandlers, onChanged = () => {}, onFocus = () => {}, onClosed = () => {}, onNewWindow = () => {}, onOpenUrl, navigationUrl, onDevices = () => {}, onDeviceState = () => ({}), onDeviceLogs = () => [], onAssistant = () => {}, onShortcutsChange = () => {}, onShortcutCapture = () => {}, onCaptureHidden, onAutostart, onCheckUpdates, onDesktopPermissions, onPresence = () => {}, onPresenceFocus = () => {}, onDiscordSettings = () => null, onOpenDiscordSettings = () => {}, shouldHide = () => false, initialServer } = {}) {
  let server = initialServer ? normalizeServer(initialServer) : null;
  let serverConfigured=Boolean(initialServer);
  let api, menu;
  let context;
  try { context=require('./client-context.cjs').clientContext(app.getPath('userData')); }
  catch { context=Object.freeze({installationId:''}); } // Optional identity must never stop an existing background client.
  let launcher = !serverConfigured;
  const windowOptions = {
    width: 1360, height: 900, minWidth: 600, minHeight: 480,
    title: 'Metis', icon: path.join(ROOT, 'assets', 'icon.png'),
    backgroundColor: '#000000',
    webPreferences: { preload: path.join(__dirname, 'web-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false }
  };
  let win = new BrowserWindow({...windowOptions, frame:!launcher, autoHideMenuBar:launcher});
  win.setMenuBarVisibility(!launcher);
  let view;
  let dropCleanup=()=>{};
  let dropState={available:false,error:''};
  let dropRegistered=false;
  const refreshDropTarget=()=>{if(dropRegistered)return;try { dropCleanup=require('./windows-file-drop.cjs').registerWindowsFileDrop(win,{
    onReady:()=>{dropState={available:true,error:''};},
    getPresentation:()=>{const state=onDeviceState();return {appearance:state.appearance,hideFromCapture:state.hideOverlayFromCapture};},
    getEnabled:()=>state.mode==='ready'&&Boolean(view)&&sameOrigin(view.webContents.getURL(),server),
    getBounds:()=>{const b=win.getContentBounds(),v=view?.getBounds();return v?{x:b.x+v.x,y:b.y+v.y,width:v.width,height:v.height}:b;},
    onFiles: payload => {
      const contents=view?.webContents;
      if(!contents||state.mode!=='ready'||!sameOrigin(contents.getURL(),server))return;
      const zoom=contents.getZoomFactor();
      const point={x:payload.point.x/zoom,y:payload.point.y/zoom};
      contents.send('desktop:files-dropped',{files:payload.files,point});
    },
    onError: error => { dropState={available:false,error:String(error.message||'File drops are unavailable. Use Attach files.').slice(0,512)}; }
  });dropRegistered=true; } catch(error) { dropState={available:false,error:'File drops are unavailable. Use Attach files.'};if(process.env.METIS_DROP_TEST_ROOT)console.error('DROP_HELPER_SETUP_ERROR',error); }};
  let generation = 0, probe;
  let state = { mode: serverConfigured ? 'loading' : 'welcome', server, message: '', firstRun:!serverConfigured };
  const update = (mode, message = '') => {
    state = { mode, server, message, firstRun:!serverConfigured };
    if (!win.isDestroyed()) { win.setTitle(serverConfigured ? 'Metis — '+new URL(server).host : 'Metis'); win.webContents.send('desktop:state-changed', state); }
  };
  const disposeView = () => {
    onShortcutCapture(false);
    generation++;
    probe?.abort();
    probe = undefined;
    if (!view) return;
    if (api) onPresence(api, null); // The page that reported this status is going away.
    if (!win.isDestroyed()) win.contentView.removeChildView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close();
    view = undefined;
  };
  const resize = () => {
    if (view) { const [width, height] = win.getContentSize(); view.setBounds({ x: 0, y: 0, width, height }); }
  };
  const openExternal = (url) => {
    if (externalUrl(url)) shell.openExternal(url).catch(() => {});
  };
  const settings = () => { disposeView(); update('settings'); };
  async function load() {
    if (!server) return;
    disposeView();
    update('loading');
    const currentGeneration = generation;
    const controller = new AbortController();
    probe = controller;
    const failure = (message) => {
      if (generation !== currentGeneration || win.isDestroyed()) return;
      view?.setVisible(false); update('error', message);
    };
    try {
      await verifyMetisServer(server, { fetch: (url, options) => net.fetch(url, options), signal: controller.signal });
    } catch {
      failure('Could not verify this address as a Metis server. Check the address and your connection.');
      return;
    } finally {
      if (probe === controller) probe = undefined;
    }
    if (generation !== currentGeneration || win.isDestroyed()) return;
    const remote = new WebContentsView({
      webPreferences: {
        partition: 'persist:metis-web',
        preload: path.join(__dirname, 'web-app-preload.cjs'),
        sandbox: true, contextIsolation: true, nodeIntegration: false,
        webSecurity: true
      }
    });
    view = remote;
    win.contentView.addChildView(remote);
    remote.setVisible(false);
    resize();
    const contents = remote.webContents;
    registerWebPermissions(contents, server, win);
    contents.setWindowOpenHandler(({ url }) => {
      if (sameOrigin(url, server)) { if(onOpenUrl)onOpenUrl(url,server);else contents.loadURL(url).catch(() => {}); }
      else openExternal(url);
      return { action: 'deny' };
    });
    const navigation = (event, url) => {
      if (!sameOrigin(url, server)) { event.preventDefault(); openExternal(url); }
    };
    contents.on('will-navigate', navigation);
    contents.on('will-redirect', navigation);
    contents.on('page-title-updated', (event) => { event.preventDefault(); win.setTitle('Metis — '+new URL(server).host); });
    let responseOk = false, recorded = false;
    contents.on('did-navigate', (_event, url, statusCode) => {
      responseOk = sameOrigin(url, server) && statusCode >= 200 && statusCode < 300;
    });
    contents.on('did-finish-load', () => {
      void (async () => {
        if (generation !== currentGeneration) return;
        if (!responseOk) { failure('The Metis workspace did not load successfully. Try again or change the server address.'); return; }
        if (launcher) {
          // Frame style is immutable. Transfer the existing authorized WebContents
          // into the ordinary app host, without reloading login or touching data.
          const previous = win;
          const wasVisible=previous.isVisible(), wasFocused=previous.isFocused();
          const next = new BrowserWindow({...windowOptions, ...previous.getBounds(), show:false});
          next.setMenuBarVisibility(true);
          previous.contentView.removeChildView(remote);
          next.contentView.addChildView(remote);
          win = next; launcher = false; bindWindow(next); resize(); onChanged();
          try { await next.loadFile(shellPath); }
          catch(error) {
            if (!previous.isDestroyed() && !next.isDestroyed()) {
              next.contentView.removeChildView(remote); previous.contentView.addChildView(remote);
              win = previous; launcher = true; next.destroy(); resize();
            }
            throw error;
          }
          previous.destroy();
          if (generation !== currentGeneration || next.isDestroyed()) return;
          if(wasVisible){if(wasFocused){next.show();next.focus();}else next.showInactive();}
        }
        if (!recorded) {
          recorded = true;
          try { recentServers.rememberVerified(server); onChanged(); }
          catch (error) { console.warn('Could not save verified Metis server:', error.code || 'storage error'); }
        }
        remote.setVisible(true); update('ready'); refreshDropTarget(); if(win.isFocused())contents.focus();
      })().catch(() => failure('The workspace window could not be opened. Try again.'));
    });
    contents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
      if (mainFrame && code !== -3) failure('The server is unreachable. Check your connection or change the server address.');
    });
    contents.on('render-process-gone', () => failure('The page stopped working. You can reload it.'));
    let timer = setTimeout(() => {
      if (generation === currentGeneration && state.mode === 'loading') {
        contents.stop(); failure('The server is not responding. Try again or change the server address.');
      }
    }, 30000);
    contents.once('destroyed', () => clearTimeout(timer));
    try { await contents.loadURL(navigationUrl && sameOrigin(navigationUrl,server) ? navigationUrl : server); navigationUrl=undefined; } catch {
      failure('The server could not be loaded. Check your connection or change the server address.');
    } finally { clearTimeout(timer); }
  }
  function assertLocal(event) {
    if (event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame ||
        event.senderFrame.url !== shellUrl) throw new Error('Access denied.');
  }
  function assertRemote(event) {
    const contents = view?.webContents;
    if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame ||
        !sameOrigin(event.senderFrame.url, server)) throw new Error('Access denied.');
  }
  const handlers = {
    'desktop:onboarding-context': event => {assertRemote(event);return {...context,server};},
    'desktop:open-server-settings': event => {assertRemote(event);setTimeout(settings,0);},
    'desktop:request-desktop-permissions': event => {assertRemote(event);if(!onDesktopPermissions)throw new Error('Permission checks are unavailable.');return onDesktopPermissions();},
    'desktop:welcome': event => {assertLocal(event);disposeView();update('welcome');},
    'desktop:set-capture-hidden': (event,value) => {
      assertRemote(event);
      if (typeof value !== 'boolean' || !onCaptureHidden) throw new Error('Invalid capture preference.');
      return onCaptureHidden(value);
    },
    'desktop:set-autostart': (event,value) => {
      assertRemote(event);
      if (typeof value !== 'boolean' || !onAutostart) throw new Error('Invalid startup preference.');
      return onAutostart(value);
    },
    'desktop:check-updates': event => { assertRemote(event); return onCheckUpdates?.(); },
    'desktop:open-device-settings': (event) => {
      const contents = view?.webContents;
      if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame ||
          !sameOrigin(event.senderFrame.url, server)) throw new Error('Access denied.');
      onDevices(api);
    },
    'desktop:device-state': event => {
      const contents = view?.webContents;
      if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame ||
          !sameOrigin(event.senderFrame.url, server)) throw new Error('Access denied.');
      return onDeviceState(server);
    },
    'desktop:device-logs': event => {
      assertRemote(event);
      return onDeviceLogs(server);
    },
    'desktop:shortcut-capture': (event,value) => {
      const contents = view?.webContents;
      if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame ||
          !sameOrigin(event.senderFrame.url, server) || typeof value !== 'boolean') throw new Error('Access denied.');
      return onShortcutCapture(value);
    },
    'desktop:shortcuts': (event,value) => {
      const contents = view?.webContents;
      if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame ||
          !sameOrigin(event.senderFrame.url, server)) throw new Error('Access denied.');
      return onShortcutsChange(value);
    },
    'desktop:assistant': event => {
      const contents = view?.webContents;
      if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame ||
          !sameOrigin(event.senderFrame.url, server)) throw new Error('Access denied.');
      return onAssistant();
    },
    'desktop:presence': (event,value) => {
      assertRemote(event);
      if (!value || typeof value !== 'object') throw new Error('Invalid presence report.');
      onPresence(api, value);
    },
    'desktop:discord-settings': event => { assertRemote(event); return onDiscordSettings(); },
    'desktop:open-discord-settings': event => { assertRemote(event); onOpenDiscordSettings(); },
    'desktop:set-discord-settings': (event,value) => {
      assertRemote(event);
      if (!value || typeof value !== 'object') throw new Error('Invalid Discord settings.');
      return onDiscordSettings(value);
    },
    'desktop:state': (event) => { assertLocal(event); return state; },
    'desktop:connect': (event, value) => { assertLocal(event); return connect(value); },
    'desktop:retry': (event) => { assertLocal(event); void load(); },
    'desktop:settings': (event) => { assertLocal(event); settings(); }
  };
  const unregister = registerHandlers(handlers, event => event.sender === win.webContents || event.sender === view?.webContents);
  function connect(value) {
    try {
      server = normalizeServer(value); serverConfigured = true;
      onChanged(); void load();
      return { ok: true };
    } catch (error) { return { ok: false, error: error.message }; }
  }
  function switchServer(id) {
    const value = recentServers.resolve(id);
    if (!value) return false; // Launch arguments can only select locally remembered servers.
    if (value === server && state.mode === 'ready') return true;
    const result = connect(value);
    if (!result.ok) {
      onChanged(); // Restore the active radio item when persisting the selection failed.
      void dialog.showMessageBox(win, { type: 'error', title: 'Could not switch server', message: result.error });
    }
    return result.ok;
  }
  function recentMenu() {
    const entries = recentServers.list();
    return entries.length ? entries.map(entry => ({
      id: 'metis-server-' + entry.id, label: entry.label.replace(/&/g, '&&'), type: 'radio', checked: entry.url === server,
      click: () => { if (win.isMinimized()) win.restore(); win.show(); win.focus(); switchServer(entry.id); }
    })) : [{ label: 'No recent servers', enabled: false }];
  }
  function toggleDeveloperTools() {
    if (win.isDestroyed()) return;
    const remote = view?.webContents;
    const target = state.mode === 'ready' && remote && !remote.isDestroyed() && sameOrigin(remote.getURL(), server)
      ? remote : win.webContents;
    if (target.isDestroyed()) return;
    if (target.isDevToolsOpened()) target.closeDevTools();
    else target.openDevTools({ mode: 'detach' });
  }
  function refreshMenu() {
  menu = Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { label: 'Metis', submenu: [
      { id: 'metis-new-window', label: 'New Window', accelerator: 'CmdOrCtrl+N', click: onNewWindow },
      { label: 'Home', accelerator: 'CmdOrCtrl+Home', click: () => { void load(); } },
      { id: 'metis-device-settings', label: 'Open Remote Client Device Settings', accelerator: onDeviceState().assistant?.shortcuts?.deviceSettings || 'CmdOrCtrl+Shift+D', registerAccelerator: !onDeviceState().assistant?.hotkeyAvailable, click: () => onDevices(api) },
      { id: 'metis-recent-servers', label: 'Recent Servers', submenu: recentMenu() },
      { label: 'Change server…', accelerator: 'CmdOrCtrl+,', click: settings },
      { label: 'Open in browser', click: () => openExternal(server) },
      { type: 'separator' },
      { label: 'About Metis', click: () => dialog.showMessageBox(win, { title: 'Metis', message: 'Metis ' + app.getVersion(), detail: 'Desktop app · ' + server }) },
      { role: 'quit', label: 'Quit' }
    ] },
    { role: 'editMenu', label: 'Edit' },
    { label: 'View', submenu: [
      { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => { if (view && state.mode === 'ready') view.webContents.reload(); else void load(); } },
      { role: 'togglefullscreen', label: 'Full screen' },
      { role: 'resetZoom', label: 'Actual size' },
      { role: 'zoomIn', label: 'Zoom in' },
      { role: 'zoomOut', label: 'Zoom out' },
      { type: 'separator' },
      { id: 'metis-developer-tools', label: 'Developer Tools', accelerator: 'CmdOrCtrl+Shift+I', registerAccelerator: !launcher, click: toggleDeveloperTools }
    ] }
  ]);
  }
  const applyMenu = () => { if(process.platform!=='darwin')win.setMenu(launcher ? null : menu); };
  refreshMenu();
  if (launcher) win.setMenu(null); // Alt must not reveal a hidden native menu on the splash.
  function bindWindow(host) {
    host.webContents.on('will-navigate', event => event.preventDefault());
    host.webContents.setWindowOpenHandler(() => ({action:'deny'}));
    // The setup and connection-error shell can be frameless, with no menu.
    host.webContents.on('before-input-event', (event, input) => {
      if (host !== win || !launcher || input.type !== 'keyDown' || input.isAutoRepeat) return;
      const shortcut = process.platform === 'darwin' ? input.meta && !input.control : input.control && !input.meta;
      if (!shortcut || !input.shift || input.alt || String(input.key).toLowerCase() !== 'i') return;
      event.preventDefault();
      toggleDeveloperTools();
    });
    host.on('resize', resize);
    host.on('focus', () => { if(api){onFocus(api);onPresenceFocus(api);} });
    host.on('close', event => {
      if (!shouldHide()) return;
      event.preventDefault();
      if (host === win) {
        for (const contents of [host.webContents, view?.webContents]) {
          if (contents && !contents.isDestroyed() && contents.isDevToolsOpened()) contents.closeDevTools();
        }
      }
      host.hide();
    });
    host.on('closed', () => {
      if (host !== win) return; // Retiring the splash must not close the app view.
      dropCleanup(); disposeView();
      unregister(); if(api)onClosed(api);
    });
  }
  bindWindow(win);
  api = { get win(){return win;}, getView: () => view, getState: () => state, getFileDropState:()=>({...dropState}), switchServer, settings, load, refreshMenu, getMenu:()=>menu, applyMenu };
  try { await win.loadFile(shellPath); }
  catch(error) { unregister();win.destroy();throw error; }
  api.initialLoad = serverConfigured ? load() : Promise.resolve(update('welcome'));
  return api;
}
function createDesktop(options) { return require('./desktop-windows.cjs').createDesktop(options); }
function bootstrap() {
  app.commandLine.appendSwitch('lang', 'en-US');
  app.setName('Metis');
  app.setAppUserModelId(APP_ID);
  if (!app.requestSingleInstanceLock()) return app.quit();
  let desktop;
  app.on('second-instance', () => {
    if (desktop && !desktop.win.isDestroyed()) { if (desktop.win.isMinimized()) desktop.win.restore(); desktop.win.show(); desktop.win.focus(); }
  });
  const open = async () => { desktop = await createDesktop(); };
  app.whenReady().then(open).catch((error) => { dialog.showErrorBox('Metis could not start', error.message); app.quit(); });
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) void open(); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
module.exports = { createDesktop, createDesktopWindow, bootstrap };
if (require.main === module) bootstrap();
