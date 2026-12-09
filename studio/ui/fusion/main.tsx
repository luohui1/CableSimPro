// The Agent page as a page of its own, built separately from the old platform's front end and shown in a frame inside it: its styles
// cannot reach the old pages and theirs cannot reach it. It takes the platform's colours, fonts and radii from the same design/tokens.css.
import 'virtual:design-tokens.css';
import '@fontsource-variable/noto-sans-sc';
import '@fontsource/ibm-plex-mono/400.css';
import '../styles/app.css';
import { QueryClientProvider } from '@tanstack/react-query';
import { createHashHistory, createRootRoute, createRoute, createRouter, RouterProvider, useRouterState } from '@tanstack/react-router';
import { createRoot } from 'react-dom/client';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { queryClient } from '@/state/queries';
import { useTheme } from '@/state/theme';
import { HostConnection } from './connection';
import { useView } from '@/canvas/view';
import { AgentPage } from './agent-page';
import { applyHostMessage, MESSAGE_SOURCE } from './open';

type Theme = 'light' | 'dark';
const asTheme = (value: unknown): Theme => (value === 'dark' ? 'dark' : 'light');

/** The platform around the frame decides light or dark; the frame follows it, from the address it was opened with and then from messages. */
function setTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  useTheme.setState({ theme });
}
useView.getState().setLens('cluster');
setTheme(asTheme(new URLSearchParams(window.location.search).get('theme')));

function handleHostMessage(event: MessageEvent) {
  if (event.origin !== window.location.origin || event.source !== window.parent) return;
  const message = event.data as { source?: string; type?: string; theme?: unknown };
  if (message?.source !== MESSAGE_SOURCE) return;
  if (message.type === 'theme') setTheme(asTheme(message.theme));
  else if (message.type === 'active-run') applyHostMessage(message);
}
window.addEventListener('message', handleHostMessage);

function Root() {
  const sessionId = useRouterState({ select: state => (state.matches.at(-1)?.params as {sessionId?: string})?.sessionId });
  return <><HostConnection /><AgentPage sessionId={sessionId} /><Toaster position="top-right" /></>;
}

const rootRoute = createRootRoute({ component: Root });
const landingRoute = createRoute({ getParentRoute: () => rootRoute, path: '/' });
const chatRoute = createRoute({ getParentRoute: () => rootRoute, path: '/chat/$sessionId' });
// A hash history: the page is a static file the platform serves, so the address of a conversation lives after the #. The routes are the
// ones Cable Studio's router registers, so its page code (which navigates by those addresses) is typed against them as it is.
const router = createRouter({ routeTree: rootRoute.addChildren([landingRoute, chatRoute]), history: createHashHistory() });

createRoot(document.getElementById('root') as HTMLElement).render(
  <QueryClientProvider client={queryClient}>
    <TooltipProvider delay={350} closeDelay={60}>
      <RouterProvider router={router} />
    </TooltipProvider>
  </QueryClientProvider>,
);
