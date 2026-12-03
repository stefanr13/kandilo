import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { initializeNativeApp } from './app/native';
import { COMING_SOON_ENABLED } from './config/features';
import AppLoadingScreen from './components/app/AppLoadingScreen';
import ComingSoonScreen from './components/app/ComingSoonScreen';
import ErrorBoundary from './components/ErrorBoundary';
import './index.css';

const App = lazy(() => import('./App'));
void initializeNativeApp();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {COMING_SOON_ENABLED ? <ComingSoonScreen /> : (
      <ErrorBoundary>
        <Suspense fallback={<AppLoadingScreen variant="page" />}>
          <App />
        </Suspense>
      </ErrorBoundary>
    )}
  </StrictMode>,
);
