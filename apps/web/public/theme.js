// Runs before the first paint, so that a chosen theme does not flash. A file of its own, because the
// content security policy allows no inline script. The rest is in src/app/theme.ts.
try {
  const theme = localStorage.getItem('trickstarr.theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
} catch {
  // Storage is blocked. The theme of the system applies.
}
