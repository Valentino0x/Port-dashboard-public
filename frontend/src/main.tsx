import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import ErrorBoundary from './components/ErrorBoundary';
import './index.css';

// React 19's development build records a performance.measure() entry for
// every component render (its DevTools "Components ⚛" track). Chromium keeps
// those entries until something clears them, and this page re-renders on
// every 2-second snapshot, so a dev build left open all day accumulates
// hundreds of thousands of entries and eventually the renderer is killed
// for memory. Production builds never emit them; in dev, drop the buffer
// every 30s (DevTools' Performance panel still sees entries as they occur).
if (import.meta.env.DEV && typeof performance?.clearMeasures === 'function') {
  window.setInterval(() => {
    performance.clearMeasures();
    performance.clearMarks();
  }, 30_000);
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary label="Portfolio Command Center">
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
