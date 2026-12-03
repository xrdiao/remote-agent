export function desktopSignals(app, _context, notify, flags = {}) {
  // The renderer supplies transitions. Poll only tracked task receipts to
  // settle an early terminal, a cold transcript or a missed renderer signal.
  const timer = setInterval(() => notify({ app, changed: true, ...flags }), 6000).unref();
  return () => clearInterval(timer);
}
