import './zod-setup.js';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { initI18n } from './i18n/index.js';
import './styles/global.css';
import { isRemotePath } from './remote/remote-model.js';
import { initUiZoom } from './state/ui-zoom.js';
import { initTheme } from './workspace/theme.js';

initI18n();
initTheme();
initUiZoom();

const container = document.getElementById('root');
if (!container) throw new Error('Missing #root element');
const root = createRoot(container);

// `/remote` is the phone/tablet remote: a separate chunk, so the workspace bundle stays as it
// was. Everything else is the workspace.
if (isRemotePath(window.location.pathname)) {
  void import('./remote/remote-app.js').then(({ RemoteApp }) => {
    root.render(
      <StrictMode>
        <RemoteApp />
      </StrictMode>,
    );
  });
} else {
  void import('./app.js').then(({ App }) => {
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  });
}
