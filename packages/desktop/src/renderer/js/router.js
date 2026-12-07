const ROUTES = new Set(['project', 'traces', 'agents', 'setup', 'settings']);

export function currentRoute() {
  const value = String(location.hash || '').replace(/^#\/?/, '');
  return ROUTES.has(value) ? value : 'project';
}

export function navigate(route) {
  const target = ROUTES.has(route) ? route : 'project';
  const next = `#/${target}`;
  if (location.hash === next) {
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  } else {
    location.hash = next;
  }
}
