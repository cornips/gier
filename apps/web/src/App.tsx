import { lazy, Suspense, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation, type Location } from 'react-router';
import { AppShell } from './components/AppShell';
import { ErrorBoundary } from './components/ErrorBoundary';
import { PageSpinner } from './components/States';
import { OverviewPage } from './pages/Overview';
import { ProductDialog, ProductPage } from './pages/ProductDetail';
import { useMediaQuery, WIDE } from './lib/media';
import { pluginPath, replacement, usePlugins } from './lib/plugins';

const WizardPage = lazy(() => import('./pages/Wizard'));
const StoresPage = lazy(() => import('./pages/Stores'));
const NotificationsPage = lazy(() => import('./pages/Notifications'));
const CostsPage = lazy(() => import('./pages/Costs'));
const SettingsPage = lazy(() => import('./pages/Settings'));
const WelcomePage = lazy(() => import('./pages/Welcome'));
const PluginPage = lazy(() => import('./pages/Plugin'));

/**
 * Product detail opens as a dialog over the page you came from (background location) and as a
 * full page on a direct visit, e.g. from a notification. Same URL either way: /p/:id. On small
 * screens it is always a page: a dialog over the overview adds nothing there.
 */
export function App() {
  const location = useLocation();
  const wide = useMediaQuery(WIDE);
  const background = wide
    ? (location.state as { background?: Location } | null)?.background
    : undefined;
  return (
    <ErrorBoundary>
      <Suspense fallback={<PageSpinner />}>
        <Routes location={background ?? location}>
          <Route path="welcome" element={<WelcomePage />} />
          <Route element={<AppShell />}>
            <Route index element={<OverviewPage />} />
            <Route path="p/:id" element={<ProductPage />} />
            <Route path="track" element={<WizardPage />} />
            <Route path="stores" element={<BuiltIn screen="stores" page={<StoresPage />} />} />
            <Route path="notifications" element={<NotificationsPage />} />
            <Route path="costs" element={<BuiltIn screen="costs" page={<CostsPage />} />} />
            <Route path="settings" element={<SettingsPage />} />
            <Route path="x/:plugin/*" element={<PluginPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </Suspense>
      {background && (
        <Routes>
          <Route path="p/:id" element={<ProductDialog />} />
        </Routes>
      )}
    </ErrorBoundary>
  );
}

/** A built-in screen, or the plugin screen that takes its place (docs/plugins.md). */
function BuiltIn({ screen, page }: { screen: string; page: ReactNode }) {
  const plugins = usePlugins();
  if (!plugins.loaded) return <PageSpinner />;
  const r = replacement(plugins, screen);
  return r ? <Navigate to={pluginPath(r.plugin.name, r.item.path)} replace /> : page;
}
