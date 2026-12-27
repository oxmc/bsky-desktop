const { ipcRenderer } = require("electron");
const { Titlebar, TitlebarColor } = require("../app/module/titlebar");
const path = require("path");

// On Linux the view is transparent and rounds its own top corners: <body> is clipped,
// because a clip on <html> wouldn't cut the canvas background, and <html> keeps a
// practically invisible background so <body>'s doesn't move to the canvas (see
// syncCornerCss in main.js).
const cornerStyle = document.createElement('style');
function setCornerRadius(radius) {
  cornerStyle.textContent = `
    html { background: rgba(0, 0, 0, 0.004); }
    body { margin: 0; min-height: 100vh; clip-path: inset(0 round ${radius}px ${radius}px 0 0); }
  `;
  if (!cornerStyle.isConnected) document.head.appendChild(cornerStyle);
}

// Under a remote page the view extends below the 30px bar, hidden under PageView (see
// updateViewBounds in main.js). Only PageView's rounded top corners show that strip, so
// main.js paints it with the page's own background colors to keep the seam looking square.
function setSeamColors(left, right) {
  document.body.style.background = `linear-gradient(to right, ${left} 50%, ${right} 50%)`;
}

window.addEventListener('DOMContentLoaded', () => {
  const options = {
    icon: path.join(__dirname, 'img', 'logo.ico'),
    iconSize: 20,
    backgroundColor: TitlebarColor.fromHex('#283646'),
    titleHorizontalAlignment: 'center',
    tooltips: {
      minimize: 'Minimize',
      maximize: 'Maximize',
      restoreDown: 'Restore',
      close: 'Close'
    },
    removeMenuBar: true,
    unfocusEffect: false
  };
  const titlebar = new Titlebar(options);
  window.titlebar = titlebar;

  ipcRenderer.on('titlebar:setTitle', (event, title) => {
    if (window.titlebar) window.titlebar.updateTitle(title);
  });

  ipcRenderer.on('titlebar:setSeamColors', (event, left, right) => setSeamColors(left, right));
  ipcRenderer.on('titlebar:setCornerRadius', (event, radius) => setCornerRadius(radius));

  ipcRenderer.on('titlebar:setColor', (event, color) => {
    if (window.titlebar) window.titlebar.updateBackground(TitlebarColor.fromHex(color));
  });
});
