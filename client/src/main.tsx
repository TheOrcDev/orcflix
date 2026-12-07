import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { startDiagnostics } from './platform/diagnostics';
import { fitStage } from './platform/stage';
import './fonts.css';
import './styles.css';

// Before the first render, so the stage never shows at the wrong size.
fitStage();
startDiagnostics();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
