import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { api } from './data/api';
import { startDiagnostics } from './platform/diagnostics';
import { TV_CHECK_HASH, TvCheck } from './platform/TvCheck';
import { fitStage } from './platform/stage';
import './fonts.css';
import './styles.css';

// Before the first render, so the stage never shows at the wrong size.
fitStage();
startDiagnostics();

// /#tv-check: which kinds of stream show a picture on this TV (see TvCheck).
const tvCheck = window.location.hash === TV_CHECK_HASH;

createRoot(document.getElementById('root')!).render(
  <StrictMode>{tvCheck ? <TvCheck api={api} /> : <App />}</StrictMode>,
);
